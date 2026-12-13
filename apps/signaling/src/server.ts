import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { RoomManager } from './roomManager.js';
import { SlidingWindowRateLimiter } from './rateLimiter.js';
import { parseClientMessage, type ServerMessage } from './types.js';

export interface SignalingServerConfig {
  port: number;
  allowedOrigins: string[];
  trustProxy?: boolean;
  roomTtlMs: number;
  rateLimitWindowMs: number;
  rateLimitMaxConnections: number;
  rateLimitMaxMessages: number;
  rateLimitMaxFailedJoins?: number;
  maxTotalConnections?: number;
  maxConnectionsPerIp?: number;
  idleSocketTimeoutMs?: number;
  cleanupIntervalMs?: number;
}

const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
const MAX_IP_LENGTH = 64;

export function isOriginAllowed(origin: string | undefined, allowedOrigins: string[]): boolean {
  if (allowedOrigins.length === 0 || allowedOrigins.includes('*')) {
    return true;
  }
  if (!origin) {
    return false;
  }
  return allowedOrigins.includes(origin);
}

/**
 * Extract client IP safely:
 * - By default (`trustProxy = false`), uses `req.socket.remoteAddress` so clients cannot spoof XFF.
 * - When `trustProxy = true` (behind a single trusted edge proxy like Render/Railway),
 *   uses the rightmost X-Forwarded-For entry appended by the trusted proxy.
 */
export function getClientIp(req: IncomingMessage, trustProxy: boolean = false): string {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
      const parts = forwarded.split(',');
      const rightmost = parts[parts.length - 1]?.trim();
      if (rightmost && rightmost.length <= MAX_IP_LENGTH) {
        return rightmost;
      }
    }
  }
  const remote = req.socket.remoteAddress ?? 'unknown';
  return remote.length > MAX_IP_LENGTH ? remote.slice(0, MAX_IP_LENGTH) : remote;
}

function sendJson(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

interface TrackedWebSocket extends WebSocket {
  _isAlive?: () => boolean;
  _markDead?: () => void;
  _lastMessageAt?: number;
  _clientIp?: string;
}

export function createSignalingServer(config: SignalingServerConfig) {
  const trustProxy = config.trustProxy ?? false;
  const maxTotalConnections = config.maxTotalConnections ?? 2_000;
  const maxConnectionsPerIp = config.maxConnectionsPerIp ?? 10;
  const idleSocketTimeoutMs = config.idleSocketTimeoutMs ?? config.roomTtlMs;

  const roomManager = new RoomManager<WebSocket>({ ttlMs: config.roomTtlMs });
  const connectionLimiter = new SlidingWindowRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxConnections,
  });
  const ipMessageLimiter = new SlidingWindowRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxMessages,
  });
  const failedJoinLimiter = new SlidingWindowRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxFailedJoins ?? 10,
  });

  const activeConnsByIp = new Map<string, number>();

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');

    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, config.allowedOrigins)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }

    const pathname = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && (pathname === '/health' || pathname === '/signaling/health')) {
      const body = JSON.stringify({
        status: 'ok',
        service: 'dropmesh-signaling',
        timestamp: new Date().toISOString(),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});

    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, config.allowedOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    if (wss.clients.size >= maxTotalConnections) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }

    const ip = getClientIp(req, trustProxy);
    const currentIpConns = activeConnsByIp.get(ip) ?? 0;
    if (currentIpConns >= maxConnectionsPerIp) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!connectionLimiter.consume(ip)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      (ws as TrackedWebSocket)._clientIp = ip;
      activeConnsByIp.set(ip, (activeConnsByIp.get(ip) ?? 0) + 1);
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (rawWs: WebSocket) => {
    const ws = rawWs as TrackedWebSocket;
    const peerId = crypto.randomUUID();
    const clientIp = ws._clientIp ?? 'unknown';
    let isAlive = true;
    ws._lastMessageAt = Date.now();

    ws.on('pong', () => {
      isAlive = true;
    });

    ws.on('message', (data, isBinary) => {
      ws._lastMessageAt = Date.now();

      if (isBinary) {
        sendJson(ws, {
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: 'Binary frames are not accepted on the signaling channel.',
        });
        return;
      }

      if (!ipMessageLimiter.consume(clientIp)) {
        sendJson(ws, {
          type: 'error',
          code: 'RATE_LIMITED',
          message: 'Too many signaling messages. Please slow down.',
        });
        return;
      }

      const raw = data.toString('utf8');
      const msg = parseClientMessage(raw);
      if (!msg) {
        sendJson(ws, {
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: 'Malformed signaling payload.',
        });
        return;
      }

      switch (msg.type) {
        case 'ping': {
          sendJson(ws, { type: 'pong' });
          break;
        }

        case 'create-room': {
          const result = roomManager.createRoom(peerId, ws);
          if (!result.ok) {
            sendJson(ws, { type: 'error', code: result.code, message: result.message });
            return;
          }
          sendJson(ws, {
            type: 'room-created',
            roomCode: result.room.code,
            peerId,
            expiresInMs: roomManager.roomTtlMs,
          });
          break;
        }

        case 'join-room': {
          const result = roomManager.joinRoom(msg.roomCode, peerId, ws);
          if (!result.ok) {
            if (result.expiredPeers) {
              for (const expiredPeer of result.expiredPeers) {
                sendJson(expiredPeer.socket, { type: 'peer-left', reason: 'expired' });
                sendJson(expiredPeer.socket, {
                  type: 'error',
                  code: 'ROOM_EXPIRED',
                  message: 'Room expired due to inactivity.',
                });
                expiredPeer.socket.close(1000, 'Room expired');
              }
            }
            if (result.code === 'JOIN_FAILED' && !failedJoinLimiter.consume(clientIp)) {
              sendJson(ws, {
                type: 'error',
                code: 'RATE_LIMITED',
                message: 'Too many failed room join attempts. Please wait a minute and try again.',
              });
              return;
            }
            sendJson(ws, { type: 'error', code: result.code, message: result.message });
            return;
          }

          sendJson(ws, {
            type: 'room-joined',
            roomCode: result.room.code,
            peerId,
            initiator: false,
          });
          sendJson(result.existingPeer.socket, {
            type: 'peer-joined',
            roomCode: result.room.code,
          });
          break;
        }

        case 'signal': {
          const counterpart = roomManager.getCounterpart(peerId);
          if (!counterpart) {
            sendJson(ws, {
              type: 'error',
              code: 'NOT_IN_ROOM',
              message: 'No paired peer in room to forward signal to.',
            });
            return;
          }
          sendJson(counterpart.socket, {
            type: 'signal',
            payload: msg.payload,
          });
          break;
        }

        case 'leave': {
          const removed = roomManager.removePeer(peerId);
          if (removed) {
            for (const peer of removed.remainingPeers) {
              sendJson(peer.socket, { type: 'peer-left', reason: 'left' });
            }
          }
          break;
        }
      }
    });

    ws.on('close', () => {
      const remaining = (activeConnsByIp.get(clientIp) ?? 1) - 1;
      if (remaining <= 0) {
        activeConnsByIp.delete(clientIp);
      } else {
        activeConnsByIp.set(clientIp, remaining);
      }

      const removed = roomManager.removePeer(peerId);
      if (removed) {
        for (const peer of removed.remainingPeers) {
          sendJson(peer.socket, { type: 'peer-left', reason: 'disconnected' });
        }
      }
    });

    ws.on('error', () => {
      // Handled by close event
    });

    ws._isAlive = () => isAlive;
    ws._markDead = () => {
      isAlive = false;
    };
  });

  // Periodic room TTL sweep + rate limiter prune + idle/keepalive termination
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    const expiredRooms = roomManager.cleanupExpired(now);
    for (const room of expiredRooms) {
      for (const peer of room.peers) {
        sendJson(peer.socket, { type: 'peer-left', reason: 'expired' });
        sendJson(peer.socket, {
          type: 'error',
          code: 'ROOM_EXPIRED',
          message: 'Room expired due to inactivity.',
        });
        peer.socket.close(1000, 'Room expired');
      }
    }
    connectionLimiter.prune(now);
    ipMessageLimiter.prune(now);
    failedJoinLimiter.prune(now);

    for (const rawClient of wss.clients) {
      const client = rawClient as TrackedWebSocket;
      if (client._isAlive && !client._isAlive()) {
        client.terminate();
        continue;
      }
      if (client._lastMessageAt && now - client._lastMessageAt > idleSocketTimeoutMs) {
        client.close(1000, 'Idle timeout');
        continue;
      }
      client._markDead?.();
      client.ping();
    }
  }, config.cleanupIntervalMs ?? 30_000);

  cleanupTimer.unref();

  return {
    server,
    wss,
    roomManager,
    close: () =>
      new Promise<void>((resolve, reject) => {
        clearInterval(cleanupTimer);
        for (const client of wss.clients) {
          client.close(1001, 'Server shutting down');
        }
        wss.close(() => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }),
  };
}
