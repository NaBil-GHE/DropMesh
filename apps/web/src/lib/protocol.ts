import { AES_GCM_IV_LENGTH } from './crypto';
import type { DeviceInfo } from './format';

export const CHUNK_SIZE = 64 * 1024; // 64 KB
export const HIGH_WATER_MARK = 1024 * 1024; // 1 MB backpressure pause threshold
export const LOW_WATER_MARK = 256 * 1024; // 256 KB bufferedAmountLowThreshold

export const FILE_ID_LENGTH = 16;
const FILE_ID_REGEX = /^[a-z0-9]{16}$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const HEADER_SIZE = FILE_ID_LENGTH + 4 + 1; // 16B fileId + 4B uint32 chunkIndex + 1B flags
export const FLAG_ENCRYPTED = 0x01;
const MAX_CONTROL_MESSAGE_BYTES = 128 * 1024;
const MAX_REASON_LENGTH = 256;
const MAX_FILENAME_LENGTH = 512;
const MAX_TEXT_SNIPPET_LENGTH = 64 * 1024;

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
  | { type: 'file-resume-offset'; fileId: string; offsetBytes: number; nextChunkIndex: number }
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

function parseOptionalReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.slice(0, MAX_REASON_LENGTH);
}

export function parseControlMessage(raw: string): ControlMessage | null {
  if (raw.length > MAX_CONTROL_MESSAGE_BYTES) return null;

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
      const d = msg.device as Record<string, unknown>;
      if (
        typeof d.os !== 'string' ||
        typeof d.browser !== 'string' ||
        (d.deviceType !== 'mobile' && d.deviceType !== 'tablet' && d.deviceType !== 'desktop')
      ) {
        return null;
      }
      return {
        type: 'peer-info',
        device: {
          os: d.os.slice(0, 64),
          browser: d.browser.slice(0, 64),
          deviceType: d.deviceType,
          supportsFileSystemAccess: Boolean(d.supportsFileSystemAccess),
        },
        passphraseEnabled: Boolean(msg.passphraseEnabled),
      };
    }

    case 'file-offer': {
      if (
        typeof msg.fileId !== 'string' ||
        !FILE_ID_REGEX.test(msg.fileId) ||
        typeof msg.name !== 'string' ||
        msg.name.length === 0 ||
        msg.name.length > MAX_FILENAME_LENGTH ||
        typeof msg.size !== 'number' ||
        !Number.isSafeInteger(msg.size) ||
        msg.size < 0 ||
        typeof msg.totalChunks !== 'number' ||
        !Number.isSafeInteger(msg.totalChunks) ||
        msg.totalChunks < 0 ||
        typeof msg.chunkSize !== 'number' ||
        !Number.isSafeInteger(msg.chunkSize) ||
        msg.chunkSize <= 0 ||
        msg.chunkSize > CHUNK_SIZE * 4 ||
        typeof msg.encrypted !== 'boolean'
      ) {
        return null;
      }
      const mimeType =
        typeof msg.mimeType === 'string' && msg.mimeType.length <= 128
          ? msg.mimeType
          : 'application/octet-stream';
      const saltB64 =
        typeof msg.saltB64 === 'string' && msg.saltB64.length <= 64 ? msg.saltB64 : undefined;

      return {
        type: 'file-offer',
        fileId: msg.fileId,
        name: msg.name,
        size: msg.size,
        mimeType,
        totalChunks: msg.totalChunks,
        chunkSize: msg.chunkSize,
        encrypted: msg.encrypted,
        saltB64,
      };
    }

    case 'file-accept':
    case 'file-pause':
    case 'file-resume': {
      if (typeof msg.fileId !== 'string' || !FILE_ID_REGEX.test(msg.fileId)) return null;
      return { type: msg.type, fileId: msg.fileId };
    }

    case 'file-resume-offset': {
      if (
        typeof msg.fileId !== 'string' ||
        !FILE_ID_REGEX.test(msg.fileId) ||
        typeof msg.offsetBytes !== 'number' ||
        !Number.isSafeInteger(msg.offsetBytes) ||
        msg.offsetBytes < 0 ||
        typeof msg.nextChunkIndex !== 'number' ||
        !Number.isSafeInteger(msg.nextChunkIndex) ||
        msg.nextChunkIndex < 0
      ) {
        return null;
      }
      return {
        type: 'file-resume-offset',
        fileId: msg.fileId,
        offsetBytes: msg.offsetBytes,
        nextChunkIndex: msg.nextChunkIndex,
      };
    }

    case 'file-cancel': {
      if (typeof msg.fileId !== 'string' || !FILE_ID_REGEX.test(msg.fileId)) return null;
      return {
        type: 'file-cancel',
        fileId: msg.fileId,
        reason: parseOptionalReason(msg.reason),
      };
    }

    case 'file-complete': {
      if (
        typeof msg.fileId !== 'string' ||
        !FILE_ID_REGEX.test(msg.fileId) ||
        typeof msg.sha256 !== 'string' ||
        !SHA256_HEX_REGEX.test(msg.sha256)
      ) {
        return null;
      }
      return {
        type: 'file-complete',
        fileId: msg.fileId,
        sha256: msg.sha256,
      };
    }

    case 'file-verified': {
      if (
        typeof msg.fileId !== 'string' ||
        !FILE_ID_REGEX.test(msg.fileId) ||
        typeof msg.verified !== 'boolean'
      ) {
        return null;
      }
      return {
        type: 'file-verified',
        fileId: msg.fileId,
        verified: msg.verified,
        reason: parseOptionalReason(msg.reason),
      };
    }

    case 'text-message': {
      if (
        typeof msg.id !== 'string' ||
        msg.id.length === 0 ||
        msg.id.length > 64 ||
        typeof msg.text !== 'string' ||
        msg.text.length > MAX_TEXT_SNIPPET_LENGTH * 2 ||
        typeof msg.encrypted !== 'boolean' ||
        typeof msg.timestamp !== 'number' ||
        !Number.isFinite(msg.timestamp)
      ) {
        return null;
      }
      const ivB64 = typeof msg.ivB64 === 'string' && msg.ivB64.length <= 64 ? msg.ivB64 : undefined;
      const saltB64 =
        typeof msg.saltB64 === 'string' && msg.saltB64.length <= 64 ? msg.saltB64 : undefined;
      return {
        type: 'text-message',
        id: msg.id,
        text: msg.text,
        encrypted: msg.encrypted,
        ivB64,
        saltB64,
        timestamp: msg.timestamp,
      };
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
  if (!FILE_ID_REGEX.test(fileId)) {
    throw new Error(`fileId must be exactly ${FILE_ID_LENGTH} lowercase ASCII alphanumeric chars`);
  }
  const idBytes = textEncoder.encode(fileId);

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
  if (!FILE_ID_REGEX.test(fileId)) {
    throw new Error('Invalid fileId in chunk frame');
  }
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
