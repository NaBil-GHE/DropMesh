import { Sha256Hasher } from './sha256';

// 64 distinct, visually unmistakable emojis for Short Authentication Strings (SAS)
const SAS_EMOJIS = [
  '🦊', '🐳', '🦉', '🐝', '🐢', '🐙', '🦋', '🐬',
  '🌵', '🌻', '🍄', '🌲', '🍀', '🔥', '❄️', '⚡',
  '🌙', '⭐', '🌈', '🌊', '🌋', '🧭', '⚓', '🚀',
  '🛰️', '🛸', '🎯', '🧩', '🔑', '🛡️', '💎', '🧲',
  '🎸', '🎺', '🥁', '🎨', '📚', '🔬', '🔭', '🧪',
  '🍎', '🍋', '🍉', '🍒', '🥑', '🥨', '🧀', '☕',
  '🏔️', '🏝️', '🏰', '🎡', '🚂', '⛵', '🚲', '🪁',
  '🎲', '♟️', '🏆', '🔔', '🕯️', '🔮', '🎈', '🎁',
] as const;

export interface EmojiSas {
  emojis: [string, string, string, string];
  shortHex: string;
}

/**
 * Extract the DTLS certificate fingerprint from a WebRTC SDP string.
 */
export function extractSdpFingerprint(sdp: string | undefined | null): string | null {
  if (!sdp) return null;
  const match = sdp.match(/^a=fingerprint:\S+\s+([0-9A-Fa-f:]+)/m);
  return match ? match[1].toUpperCase() : null;
}

/**
 * Derive a symmetric 4-emoji Short Authentication String (24 bits) + 6-char hex tag
 * from both peers' WebRTC DTLS fingerprints. Lexicographical sorting guarantees both
 * initiator and joiner compute the exact same SAS without any extra round-trip.
 */
export function deriveEmojiSas(
  localFingerprint: string | null,
  remoteFingerprint: string | null,
): EmojiSas | null {
  if (!localFingerprint || !remoteFingerprint) return null;
  const ordered = [localFingerprint.trim().toUpperCase(), remoteFingerprint.trim().toUpperCase()].sort();
  const material = new TextEncoder().encode(`dropmesh-sas-v1|${ordered[0]}|${ordered[1]}`);
  const hex = new Sha256Hasher().update(material).digestHex();

  const b0 = parseInt(hex.slice(0, 2), 16);
  const b1 = parseInt(hex.slice(2, 4), 16);
  const b2 = parseInt(hex.slice(4, 6), 16);
  const b3 = parseInt(hex.slice(6, 8), 16);

  return {
    emojis: [
      SAS_EMOJIS[b0 % SAS_EMOJIS.length],
      SAS_EMOJIS[b1 % SAS_EMOJIS.length],
      SAS_EMOJIS[b2 % SAS_EMOJIS.length],
      SAS_EMOJIS[b3 % SAS_EMOJIS.length],
    ],
    shortHex: hex.slice(8, 14).toUpperCase(),
  };
}

/**
 * Generate a URL-safe random passphrase (16 chars, ~95 bits) for one-click QR Passphrase Lock.
 */
export function generateStrongPassphrase(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

/**
 * Parse a scanned QR payload or URL into `{ roomCode, passphrase }`.
 * Supports full URLs (`https://host/?room=DRP-XXXX-XXXX#key=secret`) and bare codes.
 */
export function parsePairingPayload(raw: string): { roomCode: string | null; key: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { roomCode: null, key: null };

  try {
    const url = new URL(trimmed);
    const room = url.searchParams.get('room');
    let key: string | null = null;
    if (url.hash && url.hash.length > 1) {
      const hashParams = new URLSearchParams(url.hash.slice(1));
      key = hashParams.get('key');
    }
    return { roomCode: room, key };
  } catch {
    return { roomCode: trimmed, key: null };
  }
}
