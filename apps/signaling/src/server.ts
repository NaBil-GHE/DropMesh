import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { RoomManager } from './roomManager.js';
import { SlidingWindowRateLimiter } from './rateLimiter.js';
import { parseClientMessage, type ServerMessage } from './types.js';

export interface SignalingServerConfig {
  port: number;
  allowedOrigins: string[];
  roomTtlMs: number;
  rateLimitWindowMs: number;
  rateLimitMaxConnections: number;
  rateLimitMaxMessages: number;
  cleanupIntervalMs?: number;
}

const MAX_WS_PAYLOAD_BYTES = 64 * 1024;

export function isOriginAllowed(origin: string | undefined, allowedOrigins: string[]): boolean {
  if (allowedOrigins.length === 0 || allowedOrigins.includes('*')) {
    return true;
  }
  if (!origin) {
    return false;
  }
  return allowedOrigins.includes(origin);
}

function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function sendJson(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

export function createSignalingServer(config: SignalingServerConfig) {
  const roomManager = new RoomManager<WebSocket>({ ttlMs: config.roomTtlMs });
  const connectionLimiter = new SlidingWindowRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxConnections,
  });
  const messageLimiter = new SlidingWindowRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxMessages,
  });

  const startedAt = Date.now();

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, config.allowedOrigins)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }

    if (req.method === 'GET' && req.url === '/health') {
      const body = JSON.stringify({
        status: 'ok',
        service: 'dropmesh-signaling',
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        activeRooms: roomManager.activeRoomCount,
        activePeers: roomManager.activePeerCount,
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
    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, config.allowedOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const ip = getClientIp(req);
    if (!connectionLimiter.consume(ip)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket) => {
    const peerId = crypto.randomUUID();
    let isAlive = true;

    ws.on('pong', () => {
      isAlive = true;
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        sendJson(ws, {
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: 'Binary frames are not accepted on the signaling channel.',
        });
        return;
      }

      if (!messageLimiter.consume(peerId)) {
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
            sendJson(ws, { type: 'error', code: result.code, message: result.message });
            return;
          }
          // Notify joiner (non-initiator) and creator (initiator)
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
      messageLimiter.delete(peerId);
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

    // Attach heartbeat flag for interval sweep
    (ws as WebSocket & { _isAlive?: () => boolean; _markDead?: () => void })._isAlive = () => isAlive;
    (ws as WebSocket & { _markDead?: () => void })._markDead = () => {
      isAlive = false;
    };
  });

  // Periodic room TTL sweep + rate limiter prune + WebSocket keepalive ping
  const cleanupTimer = setInterval(() => {
    const expiredRooms = roomManager.cleanupExpired();
    for (const room of expiredRooms) {
      for (const peer of room.peers) {
        sendJson(peer.socket, { type: 'peer-left', reason: 'expired' });
        sendJson(peer.socket, {
          type: 'error',
          code: 'ROOM_EXPIRED',
          message: 'Room expired due to inactivity.',
        });
      }
    }
    connectionLimiter.prune();
    messageLimiter.prune();

    for (const client of wss.clients) {
      const tracked = client as WebSocket & { _isAlive?: () => boolean; _markDead?: () => void };
      if (tracked._isAlive && !tracked._isAlive()) {
        client.terminate();
        continue;
      }
      tracked._markDead?.();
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
