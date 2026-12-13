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
  | 'JOIN_FAILED'
  | 'ROOM_EXPIRED'
  | 'ALREADY_IN_ROOM'
  | 'NOT_IN_ROOM'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

// 8 unambiguous chars (32^8 = 40 bits of entropy), formatted as DRP-XXXX-XXXX
const ROOM_CODE_REGEX = /^DRP-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const MAX_SDP_LENGTH = 64 * 1024;
const MAX_CANDIDATE_LENGTH = 2048;
const MAX_SDP_MID_LENGTH = 128;
const MAX_UFRAG_LENGTH = 256;

/**
 * Normalize user-entered room codes into canonical `DRP-XXXX-XXXX` format.
 * Accepts formats like `DRP-74K9-M2P8`, `drp74k9m2p8`, `74k9-m2p8`, `74K9 M2P8`.
 */
export function normalizeRoomCode(input: string): string | null {
  const cleaned = input.trim().toUpperCase().replace(/[\s_-]+/g, '');
  let suffix: string;
  if (cleaned.startsWith('DRP') && cleaned.length === 11) {
    suffix = cleaned.slice(3);
  } else if (cleaned.length === 8) {
    suffix = cleaned;
  } else {
    return null;
  }
  const canonical = `DRP-${suffix.slice(0, 4)}-${suffix.slice(4, 8)}`;
  return ROOM_CODE_REGEX.test(canonical) ? canonical : null;
}

/**
 * Validate and reconstruct a clean allowlisted SignalPayload (stripping any extra properties).
 */
export function sanitizeSignalPayload(value: unknown): SignalPayload | null {
  if (!value || typeof value !== 'object') return null;
  const payload = value as Record<string, unknown>;

  if (payload.kind === 'offer' || payload.kind === 'answer') {
    if (
      typeof payload.sdp !== 'string' ||
      payload.sdp.length === 0 ||
      payload.sdp.length > MAX_SDP_LENGTH
    ) {
      return null;
    }
    return { kind: payload.kind, sdp: payload.sdp };
  }

  if (payload.kind === 'ice-candidate') {
    const cand = payload.candidate;
    if (!cand || typeof cand !== 'object') return null;
    const c = cand as Record<string, unknown>;
    if (typeof c.candidate !== 'string' || c.candidate.length > MAX_CANDIDATE_LENGTH) {
      return null;
    }
    if (
      c.sdpMid !== undefined &&
      c.sdpMid !== null &&
      (typeof c.sdpMid !== 'string' || c.sdpMid.length > MAX_SDP_MID_LENGTH)
    ) {
      return null;
    }
    if (
      c.sdpMLineIndex !== undefined &&
      c.sdpMLineIndex !== null &&
      (typeof c.sdpMLineIndex !== 'number' || !Number.isInteger(c.sdpMLineIndex) || c.sdpMLineIndex < 0)
    ) {
      return null;
    }
    if (
      c.usernameFragment !== undefined &&
      c.usernameFragment !== null &&
      (typeof c.usernameFragment !== 'string' || c.usernameFragment.length > MAX_UFRAG_LENGTH)
    ) {
      return null;
    }
    return {
      kind: 'ice-candidate',
      candidate: {
        candidate: c.candidate,
        sdpMid: c.sdpMid ?? null,
        sdpMLineIndex: c.sdpMLineIndex ?? null,
        usernameFragment: c.usernameFragment ?? null,
      },
    };
  }

  return null;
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
      const sanitized = sanitizeSignalPayload(msg.payload);
      if (!sanitized) return null;
      return { type: 'signal', payload: sanitized };
    }
    default:
      return null;
  }
}
