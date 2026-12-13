import { AES_GCM_IV_LENGTH } from './crypto';
import type { DeviceInfo } from './format';

export const CHUNK_SIZE = 64 * 1024; // 64 KB
export const HIGH_WATER_MARK = 1024 * 1024; // 1 MB backpressure pause threshold
export const LOW_WATER_MARK = 256 * 1024; // 256 KB bufferedAmountLowThreshold

export const FILE_ID_LENGTH = 16;
const HEADER_SIZE = FILE_ID_LENGTH + 4 + 1; // 16B fileId + 4B uint32 chunkIndex + 1B flags
export const FLAG_ENCRYPTED = 0x01;

export type ControlMessage =
  | { type: 'peer-info'; device: DeviceInfo; passphraseEnabled: boolean }
  | {
      type: 'file-offer';
      fileId: string;
      name: string;
      size: number;
      mimeType: string;
      totalChunks: number;
      chunkSize: number;
      encrypted: boolean;
      saltB64?: string;
    }
  | { type: 'file-accept'; fileId: string }
  | { type: 'file-pause'; fileId: string }
  | { type: 'file-resume'; fileId: string }
  | { type: 'file-cancel'; fileId: string; reason?: string }
  | { type: 'file-complete'; fileId: string; sha256: string }
  | { type: 'file-verified'; fileId: string; verified: boolean; reason?: string }
  | {
      type: 'text-message';
      id: string;
      text: string;
      encrypted: boolean;
      ivB64?: string;
      saltB64?: string;
      timestamp: number;
    };

export interface DecodedChunkFrame {
  fileId: string;
  chunkIndex: number;
  encrypted: boolean;
  iv?: Uint8Array;
  payload: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function generateFileId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(FILE_ID_LENGTH);
  globalThis.crypto.getRandomValues(bytes);
  let id = '';
  for (let i = 0; i < FILE_ID_LENGTH; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}

export function serializeControlMessage(msg: ControlMessage): string {
  return JSON.stringify(msg);
}

export function parseControlMessage(raw: string): ControlMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const msg = parsed as Record<string, unknown>;

  switch (msg.type) {
    case 'peer-info': {
      if (!msg.device || typeof msg.device !== 'object') return null;
      return msg as unknown as ControlMessage;
    }
    case 'file-offer': {
      if (
        typeof msg.fileId !== 'string' ||
        msg.fileId.length !== FILE_ID_LENGTH ||
        typeof msg.name !== 'string' ||
        typeof msg.size !== 'number' ||
        msg.size < 0 ||
        typeof msg.totalChunks !== 'number' ||
        typeof msg.chunkSize !== 'number' ||
        typeof msg.encrypted !== 'boolean'
      ) {
        return null;
      }
      return msg as unknown as ControlMessage;
    }
    case 'file-accept':
    case 'file-pause':
    case 'file-resume':
    case 'file-cancel': {
      if (typeof msg.fileId !== 'string' || msg.fileId.length !== FILE_ID_LENGTH) return null;
      return msg as unknown as ControlMessage;
    }
    case 'file-complete': {
      if (
        typeof msg.fileId !== 'string' ||
        msg.fileId.length !== FILE_ID_LENGTH ||
        typeof msg.sha256 !== 'string' ||
        msg.sha256.length !== 64
      ) {
        return null;
      }
      return msg as unknown as ControlMessage;
    }
    case 'file-verified': {
      if (
        typeof msg.fileId !== 'string' ||
        msg.fileId.length !== FILE_ID_LENGTH ||
        typeof msg.verified !== 'boolean'
      ) {
        return null;
      }
      return msg as unknown as ControlMessage;
    }
    case 'text-message': {
      if (
        typeof msg.id !== 'string' ||
        typeof msg.text !== 'string' ||
        typeof msg.encrypted !== 'boolean' ||
        typeof msg.timestamp !== 'number'
      ) {
        return null;
      }
      return msg as unknown as ControlMessage;
    }
    default:
      return null;
  }
}

/**
 * Binary frame layout:
 * [0..15]  16-byte ASCII fileId
 * [16..19] 4-byte uint32 big-endian chunkIndex
 * [20]     1-byte flags (bit 0 = AES-256-GCM encrypted)
 * [21..32] 12-byte IV (present ONLY when encrypted flag is set)
 * [..]     payload bytes (plaintext or AES-GCM ciphertext+tag)
 */
export function encodeChunkFrame(params: {
  fileId: string;
  chunkIndex: number;
  payload: Uint8Array;
  iv?: Uint8Array;
}): ArrayBuffer {
  const { fileId, chunkIndex, payload, iv } = params;
  const idBytes = textEncoder.encode(fileId);
  if (idBytes.length !== FILE_ID_LENGTH) {
    throw new Error(`fileId must be exactly ${FILE_ID_LENGTH} ASCII bytes`);
  }

  const encrypted = iv !== undefined;
  if (encrypted && iv.length !== AES_GCM_IV_LENGTH) {
    throw new Error(`IV must be exactly ${AES_GCM_IV_LENGTH} bytes`);
  }

  const totalLength = HEADER_SIZE + (encrypted ? AES_GCM_IV_LENGTH : 0) + payload.byteLength;
  const frame = new Uint8Array(totalLength);
  frame.set(idBytes, 0);

  const view = new DataView(frame.buffer);
  view.setUint32(FILE_ID_LENGTH, chunkIndex, false);
  frame[FILE_ID_LENGTH + 4] = encrypted ? FLAG_ENCRYPTED : 0x00;

  let offset = HEADER_SIZE;
  if (encrypted && iv) {
    frame.set(iv, offset);
    offset += AES_GCM_IV_LENGTH;
  }
  frame.set(payload, offset);

  return frame.buffer;
}

export function decodeChunkFrame(buffer: ArrayBuffer): DecodedChunkFrame {
  if (buffer.byteLength < HEADER_SIZE) {
    throw new Error('Chunk frame too short');
  }

  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  const fileId = textDecoder.decode(bytes.subarray(0, FILE_ID_LENGTH));
  const chunkIndex = view.getUint32(FILE_ID_LENGTH, false);
  const flags = bytes[FILE_ID_LENGTH + 4];
  const encrypted = (flags & FLAG_ENCRYPTED) !== 0;

  let offset = HEADER_SIZE;
  let iv: Uint8Array | undefined;
  if (encrypted) {
    if (buffer.byteLength < HEADER_SIZE + AES_GCM_IV_LENGTH) {
      throw new Error('Encrypted chunk frame missing IV');
    }
    iv = bytes.slice(offset, offset + AES_GCM_IV_LENGTH);
    offset += AES_GCM_IV_LENGTH;
  }

  const payload = bytes.slice(offset);
  return { fileId, chunkIndex, encrypted, iv, payload };
}
