import {
  LOW_WATER_MARK,
  parseControlMessage,
  serializeControlMessage,
  type ControlMessage,
} from './protocol';
import { deriveEmojiSas, extractSdpFingerprint, type EmojiSas } from './sas';

export type ConnectionStage =
  | 'idle'
  | 'waiting'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error';

export type TransportMode = 'unknown' | 'direct' | 'relay';

export interface ConnectionError {
  code: string;
  title: string;
  message: string;
  hint?: string;
}

interface SignalingServerMessage {
  type: 'room-created' | 'room-joined' | 'peer-joined' | 'peer-left' | 'signal' | 'pong' | 'error';
  roomCode?: string;
  peerId?: string;
  initiator?: boolean;
  expiresInMs?: number;
  reason?: 'disconnected' | 'left' | 'expired';
  code?: string;
  message?: string;
  payload?:
    | { kind: 'offer'; sdp: string }
    | { kind: 'answer'; sdp: string }
    | { kind: 'ice-candidate'; candidate: RTCIceCandidateInit };
}

export interface PeerConnectionCallbacks {
  onStageChange: (stage: ConnectionStage) => void;
  onRoomCode: (roomCode: string | null) => void;
  onTransportMode: (mode: TransportMode) => void;
  onSasChange?: (sas: EmojiSas | null) => void;
  onError: (error: ConnectionError | null) => void;
  onControlMessage: (msg: ControlMessage) => void;
  onBinaryMessage: (data: ArrayBuffer) => void;
  onDataChannelOpen: () => void;
  onDataChannelClose: () => void;
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const MAX_PENDING_CANDIDATES = 128;
const PARALLEL_LANE_LABELS = ['dropmesh-lane-1', 'dropmesh-lane-2'] as const;

export function resolveIceServers(): RTCIceServer[] {
  const raw = process.env.NEXT_PUBLIC_ICE_SERVERS?.trim();
  if (!raw) return DEFAULT_ICE_SERVERS;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed as RTCIceServer[];
    }
  } catch {
    // Fall back to default public STUN servers
  }
  return DEFAULT_ICE_SERVERS;
}

export function resolveSignalingUrl(): string {
  const configured = process.env.NEXT_PUBLIC_SIGNALING_URL?.trim();
  if (configured) {
    if (configured.startsWith('/') && typeof window !== 'undefined') {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${window.location.host}${configured}`;
    }
    return configured;
  }
  if (typeof window !== 'undefined') {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const isLocalStandalone =
      (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
      window.location.port === '3000';
    if (isLocalStandalone) {
      return `${proto}//${window.location.hostname}:8080`;
    }
    // Same-origin mounted signaling path (e.g., Vercel Services `/signaling` rewrite)
    return `${proto}//${window.location.host}/signaling`;
  }
  return 'ws://localhost:8080';
}

export class DropMeshPeer {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private parallelLanes: RTCDataChannel[] = [];
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private isInitiator = false;
  private roomCode: string | null = null;
  private connectTimeout: ReturnType<typeof setTimeout> | null = null;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private stage: ConnectionStage = 'idle';

  constructor(private readonly callbacks: PeerConnectionCallbacks) {}

  getDataChannel(): RTCDataChannel | null {
    return this.dc;
  }

  /**
   * Returns all currently open binary-capable DataChannels (primary + parallel lanes).
   */
  getOpenBinaryChannels(): RTCDataChannel[] {
    const open: RTCDataChannel[] = [];
    if (this.dc && this.dc.readyState === 'open') {
      open.push(this.dc);
    }
    for (const lane of this.parallelLanes) {
      if (lane.readyState === 'open') {
        open.push(lane);
      }
    }
    return open;
  }

  getRoomCode(): string | null {
    return this.roomCode;
  }

  async createRoom(): Promise<void> {
    this.cleanup(false);
    this.callbacks.onError(null);
    this.setStage('waiting');

    try {
      await this.connectSignaling();
      this.sendSignalJson({ type: 'create-room' });
    } catch {
      this.fail({
        code: 'SIGNALING_UNREACHABLE',
        title: 'Signaling server unreachable',
        message: 'Could not connect to the DropMesh signaling server.',
        hint: 'Check that the signaling server is running and NEXT_PUBLIC_SIGNALING_URL is configured correctly.',
      });
    }
  }

  async joinRoom(roomCode: string): Promise<void> {
    this.cleanup(false);
    this.callbacks.onError(null);
    this.setStage('connecting');

    try {
      await this.connectSignaling();
      this.sendSignalJson({ type: 'join-room', roomCode });
    } catch {
      this.fail({
        code: 'SIGNALING_UNREACHABLE',
        title: 'Signaling server unreachable',
        message: 'Could not connect to the DropMesh signaling server.',
        hint: 'Check that the signaling server is running and NEXT_PUBLIC_SIGNALING_URL is configured correctly.',
      });
    }
  }

  disconnect(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendSignalJson({ type: 'leave' });
    }
    this.cleanup(true);
    this.callbacks.onError(null);
    this.setStage('idle');
  }

  sendControl(msg: ControlMessage): boolean {
    if (!this.dc || this.dc.readyState !== 'open') return false;
    this.dc.send(serializeControlMessage(msg));
    return true;
  }

  sendBinary(buffer: ArrayBuffer): boolean {
    if (!this.dc || this.dc.readyState !== 'open') return false;
    this.dc.send(buffer);
    return true;
  }

  private setStage(stage: ConnectionStage): void {
    this.stage = stage;
    this.callbacks.onStageChange(stage);
  }

  private fail(error: ConnectionError): void {
    this.clearTimers();
    this.callbacks.onError(error);
    this.setStage('error');
  }

  private connectSignaling(): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = resolveSignalingUrl();
      const ws = new WebSocket(url);
      this.ws = ws;

      let settled = false;
      const openTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.close();
          reject(new Error('Signaling connection timeout'));
        }
      }, 8_000);

      ws.onopen = () => {
        if (!settled) {
          settled = true;
          clearTimeout(openTimeout);
          this.startHeartbeat();
          resolve();
        }
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(openTimeout);
          reject(new Error('Signaling WebSocket error'));
        }
      };

      ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return;
        try {
          const msg = JSON.parse(event.data) as SignalingServerMessage;
          void this.handleSignalingMessage(msg);
        } catch {
          // Ignore malformed server payload
        }
      };

      ws.onclose = () => {
        this.stopHeartbeat();
        if (this.stage === 'waiting' || this.stage === 'connecting') {
          this.fail({
            code: 'SIGNALING_CLOSED',
            title: 'Signaling connection lost',
            message: 'The signaling connection closed before the P2P tunnel was established.',
            hint: 'Try creating or joining the room again.',
          });
        }
      };
    });
  }

  private async handleSignalingMessage(msg: SignalingServerMessage): Promise<void> {
    switch (msg.type) {
      case 'room-created': {
        this.roomCode = msg.roomCode ?? null;
        this.isInitiator = true;
        this.callbacks.onRoomCode(this.roomCode);
        this.setStage('waiting');
        break;
      }

      case 'room-joined': {
        this.roomCode = msg.roomCode ?? null;
        this.isInitiator = Boolean(msg.initiator);
        this.callbacks.onRoomCode(this.roomCode);
        this.setStage('connecting');
        this.setupPeerConnection();
        this.startConnectTimeout();
        break;
      }

      case 'peer-joined': {
        // Only accept peer-joined while actively waiting for the initial peer
        if (this.stage !== 'waiting') return;
        this.setStage('connecting');
        this.setupPeerConnection();
        this.startConnectTimeout();
        if (this.isInitiator && this.pc) {
          const dc = this.pc.createDataChannel('dropmesh-data', { ordered: true });
          this.attachDataChannel(dc);
          for (const label of PARALLEL_LANE_LABELS) {
            const lane = this.pc.createDataChannel(label, { ordered: true });
            this.attachParallelLane(lane);
          }
          const offer = await this.pc.createOffer();
          await this.pc.setLocalDescription(offer);
          if (offer.sdp) {
            this.sendSignalJson({
              type: 'signal',
              payload: { kind: 'offer', sdp: offer.sdp },
            });
          }
        }
        break;
      }

      case 'signal': {
        // Ignore unsolicited signals once disconnected or idle
        if (this.stage !== 'connecting' && this.stage !== 'connected') return;
        if (!msg.payload) return;
        if (!this.pc) {
          this.setupPeerConnection();
        }
        const pc = this.pc!;
        if (msg.payload.kind === 'offer') {
          await pc.setRemoteDescription({ type: 'offer', sdp: msg.payload.sdp });
          await this.flushPendingCandidates();
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          if (answer.sdp) {
            this.sendSignalJson({
              type: 'signal',
              payload: { kind: 'answer', sdp: answer.sdp },
            });
          }
        } else if (msg.payload.kind === 'answer') {
          await pc.setRemoteDescription({ type: 'answer', sdp: msg.payload.sdp });
          await this.flushPendingCandidates();
        } else if (msg.payload.kind === 'ice-candidate') {
          if (pc.remoteDescription) {
            await pc.addIceCandidate(msg.payload.candidate).catch(() => {});
          } else if (this.pendingCandidates.length < MAX_PENDING_CANDIDATES) {
            this.pendingCandidates.push(msg.payload.candidate);
          }
        }
        break;
      }

      case 'peer-left': {
        if (this.stage === 'connected' || this.stage === 'connecting') {
          this.callbacks.onError({
            code: 'PEER_DISCONNECTED',
            title: 'Peer disconnected',
            message:
              msg.reason === 'expired'
                ? 'The room expired due to inactivity.'
                : 'The other device left the room or closed the tab.',
            hint: 'Create a new room to resume transferring files.',
          });
          this.setStage('disconnected');
          this.callbacks.onDataChannelClose();
          // Close signaling WS as well so no third party can silently re-pair
          this.cleanup(true);
        } else if (msg.reason === 'expired') {
          this.fail({
            code: 'ROOM_EXPIRED',
            title: 'Room expired',
            message: 'This room timed out after 10 minutes of inactivity.',
            hint: 'Create a fresh room to generate a new pairing code.',
          });
          this.cleanup(true);
        }
        break;
      }

      case 'error': {
        const code = msg.code ?? 'SIGNALING_ERROR';
        const titleMap: Record<string, string> = {
          JOIN_FAILED: 'Unable to join room',
          ROOM_EXPIRED: 'Room expired',
          RATE_LIMITED: 'Too many requests',
        };
        const hintMap: Record<string, string> = {
          JOIN_FAILED:
            'Double-check the room code (e.g. DRP-74K9-M2P8) or ask the sender to create a fresh room.',
          ROOM_EXPIRED:
            'Rooms automatically expire after 10 minutes of inactivity. Ask the sender to create a new room.',
        };
        this.fail({
          code,
          title: titleMap[code] ?? 'Connection error',
          message: msg.message ?? 'An unexpected signaling error occurred.',
          hint: hintMap[code],
        });
        break;
      }

      case 'pong':
        break;
    }
  }

  private setupPeerConnection(): void {
    if (this.pc) return;
    const pc = new RTCPeerConnection({
      iceServers: resolveIceServers(),
    });
    this.pc = pc;

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignalJson({
          type: 'signal',
          payload: {
            kind: 'ice-candidate',
            candidate: {
              candidate: event.candidate.candidate,
              sdpMid: event.candidate.sdpMid,
              sdpMLineIndex: event.candidate.sdpMLineIndex,
              usernameFragment: event.candidate.usernameFragment,
            },
          },
        });
      }
    };

    pc.ondatachannel = (event) => {
      if (event.channel.label === 'dropmesh-data') {
        this.attachDataChannel(event.channel);
      } else if (
        (PARALLEL_LANE_LABELS as readonly string[]).includes(event.channel.label)
      ) {
        this.attachParallelLane(event.channel);
      }
    };

    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      if (state === 'connected' || state === 'completed') {
        void this.detectTransportMode();
      } else if (state === 'failed') {
        this.fail({
          code: 'ICE_FAILED',
          title: 'Direct P2P connection blocked',
          message: 'WebRTC could not establish a peer-to-peer route between these devices.',
          hint: 'A strict corporate firewall or symmetric NAT may be blocking UDP. Connect both devices to the same Wi-Fi/LAN, disable VPN, or configure a TURN server via NEXT_PUBLIC_ICE_SERVERS.',
        });
      } else if (state === 'disconnected' && this.stage === 'connected') {
        this.callbacks.onError({
          code: 'PEER_DISCONNECTED',
          title: 'Peer connection interrupted',
          message: 'The peer-to-peer link dropped unexpectedly.',
          hint: 'Verify both devices are still online and reconnect with a new room.',
        });
        this.setStage('disconnected');
        this.callbacks.onDataChannelClose();
      }
    };
  }

  private attachDataChannel(dc: RTCDataChannel): void {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER_MARK;

    dc.onopen = () => {
      this.clearConnectTimeout();
      this.callbacks.onError(null);
      this.setStage('connected');
      this.emitSas();
      void this.detectTransportMode();
      this.callbacks.onDataChannelOpen();
    };

    dc.onclose = () => {
      if (this.stage === 'connected') {
        this.callbacks.onError({
          code: 'PEER_DISCONNECTED',
          title: 'Peer disconnected',
          message: 'The encrypted data channel was closed by the remote peer.',
          hint: 'Any in-progress transfers were stopped. Create a new room to send again.',
        });
        this.setStage('disconnected');
        this.callbacks.onDataChannelClose();
      }
    };

    dc.onerror = () => {
      if (this.stage === 'connecting') {
        this.fail({
          code: 'DATACHANNEL_ERROR',
          title: 'Data channel error',
          message: 'Failed to open the encrypted WebRTC DataChannel.',
          hint: 'Ensure both browsers support WebRTC and try again.',
        });
      }
    };

    dc.onmessage = (event) => {
      if (typeof event.data === 'string') {
        const parsed = parseControlMessage(event.data);
        if (parsed) {
          this.callbacks.onControlMessage(parsed);
        }
      } else if (event.data instanceof ArrayBuffer) {
        this.callbacks.onBinaryMessage(event.data);
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => this.callbacks.onBinaryMessage(buf));
      }
    };
  }

  private attachParallelLane(lane: RTCDataChannel): void {
    lane.binaryType = 'arraybuffer';
    lane.bufferedAmountLowThreshold = LOW_WATER_MARK;
    lane.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.callbacks.onBinaryMessage(event.data);
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => this.callbacks.onBinaryMessage(buf));
      }
    };
    this.parallelLanes.push(lane);
  }

  private emitSas(): void {
    if (!this.pc) return;
    const localFp = extractSdpFingerprint(this.pc.localDescription?.sdp);
    const remoteFp = extractSdpFingerprint(this.pc.remoteDescription?.sdp);
    const sas = deriveEmojiSas(localFp, remoteFp);
    this.callbacks.onSasChange?.(sas);
  }

  private async detectTransportMode(): Promise<void> {
    if (!this.pc) return;
    try {
      const stats = await this.pc.getStats();
      let selectedPair: { localCandidateId?: string; remoteCandidateId?: string } | null = null;
      const candidates = new Map<string, { candidateType?: string }>();

      stats.forEach((report) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
          selectedPair = report;
        } else if (report.type === 'transport' && report.selectedCandidatePairId) {
          const pair = stats.get(report.selectedCandidatePairId);
          if (pair) selectedPair = pair;
        } else if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
          candidates.set(report.id, report);
        }
      });

      if (selectedPair) {
        const pair = selectedPair as { localCandidateId?: string; remoteCandidateId?: string };
        const local = pair.localCandidateId ? candidates.get(pair.localCandidateId) : undefined;
        const remote = pair.remoteCandidateId ? candidates.get(pair.remoteCandidateId) : undefined;
        if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') {
          this.callbacks.onTransportMode('relay');
        } else {
          this.callbacks.onTransportMode('direct');
        }
      }
    } catch {
      this.callbacks.onTransportMode('unknown');
    }
  }

  private async flushPendingCandidates(): Promise<void> {
    if (!this.pc) return;
    const queue = this.pendingCandidates.splice(0);
    for (const candidate of queue) {
      await this.pc.addIceCandidate(candidate).catch(() => {});
    }
  }

  private sendSignalJson(data: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  private startConnectTimeout(): void {
    this.clearConnectTimeout();
    this.connectTimeout = setTimeout(() => {
      if (this.stage === 'connecting') {
        this.fail({
          code: 'ICE_TIMEOUT',
          title: 'Connection timed out',
          message: 'Timed out waiting for ICE/DTLS handshake to complete.',
          hint: 'A strict corporate firewall or symmetric NAT may be blocking direct WebRTC. Try connecting on the same network or configure a TURN relay server.',
        });
        this.closePeerOnly();
      }
    }, 20_000);
  }

  private clearConnectTimeout(): void {
    if (this.connectTimeout) {
      clearTimeout(this.connectTimeout);
      this.connectTimeout = null;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatInterval = setInterval(() => {
      this.sendSignalJson({ type: 'ping' });
    }, 25_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  private clearTimers(): void {
    this.clearConnectTimeout();
    this.stopHeartbeat();
  }

  private closePeerOnly(): void {
    for (const lane of this.parallelLanes) {
      lane.onmessage = null;
      lane.close();
    }
    this.parallelLanes = [];
    if (this.dc) {
      this.dc.onopen = null;
      this.dc.onclose = null;
      this.dc.onmessage = null;
      this.dc.onerror = null;
      this.dc.close();
      this.dc = null;
    }
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ondatachannel = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
    this.pendingCandidates = [];
  }

  private cleanup(resetRoom: boolean): void {
    this.clearTimers();
    this.closePeerOnly();
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this.callbacks.onTransportMode('unknown');
    this.callbacks.onSasChange?.(null);
    if (resetRoom) {
      this.roomCode = null;
      this.callbacks.onRoomCode(null);
    }
  }
}
