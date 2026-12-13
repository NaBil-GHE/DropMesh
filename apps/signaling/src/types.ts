export type ClientMessage =
  | { type: 'create-room' }
  | { type: 'join-room'; roomCode: string }
  | { type: 'signal'; payload: SignalPayload }
  | { type: 'leave' }
  | { type: 'ping' };

export type SignalPayload =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'ice-candidate'; candidate: IceCandidatePayload };

export interface IceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export type ServerMessage =
  | { type: 'room-created'; roomCode: string; peerId: string; expiresInMs: number }
  | { type: 'room-joined'; roomCode: string; peerId: string; initiator: boolean }
  | { type: 'peer-joined'; roomCode: string }
  | { type: 'peer-left'; reason: 'disconnected' | 'left' | 'expired' }
  | { type: 'signal'; payload: SignalPayload }
  | { type: 'pong' }
  | { type: 'error'; code: ErrorCode; message: string };

export type ErrorCode =
  | 'INVALID_MESSAGE'
  | 'ROOM_NOT_FOUND'
  | 'ROOM_FULL'
  | 'ROOM_EXPIRED'
  | 'ALREADY_IN_ROOM'
  | 'NOT_IN_ROOM'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

const ROOM_CODE_REGEX = /^DRP-[A-HJ-NP-Z2-9]{4}$/;
const MAX_SDP_LENGTH = 64 * 1024;
const MAX_CANDIDATE_LENGTH = 2048;

/**
 * Normalize user-entered room codes into canonical `DRP-XXXX` format.
 * Accepts formats like `DRP-74K9`, `drp74k9`, `74k9`, `DRP 74K9`.
 */
export function normalizeRoomCode(input: string): string | null {
  const cleaned = input.trim().toUpperCase().replace(/[\s_-]+/g, '');
  let suffix: string;
  if (cleaned.startsWith('DRP') && cleaned.length === 7) {
    suffix = cleaned.slice(3);
  } else if (cleaned.length === 4) {
    suffix = cleaned;
  } else {
    return null;
  }
  const canonical = `DRP-${suffix}`;
  return ROOM_CODE_REGEX.test(canonical) ? canonical : null;
}

export function isValidSignalPayload(value: unknown): value is SignalPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Record<string, unknown>;

  if (payload.kind === 'offer' || payload.kind === 'answer') {
    return (
      typeof payload.sdp === 'string' &&
      payload.sdp.length > 0 &&
      payload.sdp.length <= MAX_SDP_LENGTH
    );
  }

  if (payload.kind === 'ice-candidate') {
    const cand = payload.candidate;
    if (!cand || typeof cand !== 'object') return false;
    const c = cand as Record<string, unknown>;
    if (typeof c.candidate !== 'string' || c.candidate.length > MAX_CANDIDATE_LENGTH) {
      return false;
    }
    if (c.sdpMid !== undefined && c.sdpMid !== null && typeof c.sdpMid !== 'string') {
      return false;
    }
    if (
      c.sdpMLineIndex !== undefined &&
      c.sdpMLineIndex !== null &&
      typeof c.sdpMLineIndex !== 'number'
    ) {
      return false;
    }
    if (
      c.usernameFragment !== undefined &&
      c.usernameFragment !== null &&
      typeof c.usernameFragment !== 'string'
    ) {
      return false;
    }
    return true;
  }

  return false;
}

export function parseClientMessage(raw: string): ClientMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') return null;
  const msg = parsed as Record<string, unknown>;

  switch (msg.type) {
    case 'create-room':
      return { type: 'create-room' };
    case 'leave':
      return { type: 'leave' };
    case 'ping':
      return { type: 'ping' };
    case 'join-room': {
      if (typeof msg.roomCode !== 'string' || msg.roomCode.length > 32) return null;
      return { type: 'join-room', roomCode: msg.roomCode };
    }
    case 'signal': {
      if (!isValidSignalPayload(msg.payload)) return null;
      return { type: 'signal', payload: msg.payload };
    }
    default:
      return null;
  }
}
