import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CHUNK_SIZE,
  decodeChunkFrame,
  encodeChunkFrame,
  generateFileId,
  parseControlMessage,
  serializeControlMessage,
} from './protocol';
import { Sha256Hasher } from './sha256';
import {
  decryptBytes,
  decryptTextSnippet,
  deriveAesKey,
  encryptBytes,
  encryptTextSnippet,
  generateSalt,
} from './crypto';
import { formatBytes, formatEta, formatSpeed, normalizeRoomCode } from './format';

describe('Binary chunk framing & 64KB chunking', () => {
  it('round-trips a plain 64KB chunk frame', () => {
    const fileId = generateFileId();
    const payload = crypto.randomBytes(CHUNK_SIZE);

    const frame = encodeChunkFrame({ fileId, chunkIndex: 42, payload });
    const decoded = decodeChunkFrame(frame);

    expect(decoded.fileId).toBe(fileId);
    expect(decoded.chunkIndex).toBe(42);
    expect(decoded.encrypted).toBe(false);
    expect(decoded.iv).toBeUndefined();
    expect(Buffer.from(decoded.payload)).toEqual(payload);
  });

  it('round-trips an AES-256-GCM encrypted chunk frame', async () => {
    const fileId = generateFileId();
    const salt = generateSalt();
    const key = await deriveAesKey('correct-horse-battery', salt);
    const plaintext = crypto.randomBytes(20_000);

    const { iv, ciphertext } = await encryptBytes(key, plaintext);
    const frame = encodeChunkFrame({ fileId, chunkIndex: 7, payload: ciphertext, iv });
    const decoded = decodeChunkFrame(frame);

    expect(decoded.fileId).toBe(fileId);
    expect(decoded.chunkIndex).toBe(7);
    expect(decoded.encrypted).toBe(true);
    expect(decoded.iv).toBeDefined();

    const decrypted = await decryptBytes(key, decoded.iv!, decoded.payload);
    expect(Buffer.from(decrypted)).toEqual(plaintext);
  });

  it('rejects decryption with a wrong passphrase', async () => {
    const salt = generateSalt();
    const keyA = await deriveAesKey('passphrase-A', salt);
    const keyB = await deriveAesKey('passphrase-B', salt);
    const { iv, ciphertext } = await encryptBytes(keyA, new TextEncoder().encode('secret'));

    await expect(decryptBytes(keyB, iv, ciphertext)).rejects.toThrow(/Decryption failed/);
  });

  it('throws on truncated frames or invalid fileId lengths', () => {
    expect(() => decodeChunkFrame(new ArrayBuffer(8))).toThrow(/too short/);
    expect(() =>
      encodeChunkFrame({ fileId: 'short', chunkIndex: 0, payload: new Uint8Array([1, 2]) }),
    ).toThrow(/exactly 16/);
  });
});

describe('Control message serialization & parsing', () => {
  it('round-trips valid control messages', () => {
    const fileId = generateFileId();
    const offer = {
      type: 'file-offer' as const,
      fileId,
      name: 'archive.tar.gz',
      size: 104_857_600,
      mimeType: 'application/gzip',
      totalChunks: 1600,
      chunkSize: CHUNK_SIZE,
      encrypted: false,
    };

    const parsed = parseControlMessage(serializeControlMessage(offer));
    expect(parsed).toEqual(offer);
  });

  it('rejects malformed control messages', () => {
    expect(parseControlMessage('not-json')).toBeNull();
    expect(parseControlMessage(JSON.stringify({ type: 'unknown' }))).toBeNull();
    expect(parseControlMessage(JSON.stringify({ type: 'file-pause', fileId: 'bad' }))).toBeNull();
    expect(
      parseControlMessage(
        JSON.stringify({ type: 'file-complete', fileId: generateFileId(), sha256: 'too-short' }),
      ),
    ).toBeNull();
  });
});

describe('Streaming Sha256Hasher', () => {
  it('matches Node crypto SHA-256 for empty, small, and multi-chunk payloads', () => {
    // Empty
    expect(new Sha256Hasher().digestHex()).toBe(crypto.createHash('sha256').update('').digest('hex'));

    // Multi-chunk unaligned binary payload (~200KB)
    const full = crypto.randomBytes(200_123);
    const expected = crypto.createHash('sha256').update(full).digest('hex');

    const hasher = new Sha256Hasher();
    for (let offset = 0; offset < full.length; offset += CHUNK_SIZE) {
      hasher.update(full.subarray(offset, Math.min(offset + CHUNK_SIZE, full.length)));
    }
    expect(hasher.digestHex()).toBe(expected);
  });
});

describe('Clipboard snippet encryption', () => {
  it('encrypts and decrypts UTF-8 text snippets with PBKDF2 + AES-256-GCM', async () => {
    const original = 'https://dropmesh.app/?room=DRP-74K9 — سلام 🚀';
    const enc = await encryptTextSnippet('shared-secret', original);
    const dec = await decryptTextSnippet('shared-secret', enc.ciphertextB64, enc.ivB64, enc.saltB64);
    expect(dec).toBe(original);
  });
});

describe('Formatting & room code utilities', () => {
  it('formats bytes, speeds, and ETAs accurately', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024 * 1024 * 12.5)).toBe('12.5 MB');
    expect(formatSpeed(1024 * 1024 * 24.3)).toBe('24.3 MB/s');
    expect(formatEta(1024 * 1024 * 10, 1024 * 1024 * 2)).toBe('5s');
    expect(formatEta(1024 * 1024 * 130, 1024 * 1024)).toBe('2m 10s');
  });

  it('normalizes room codes', () => {
    expect(normalizeRoomCode('74k9')).toBe('DRP-74K9');
    expect(normalizeRoomCode('drp-74k9')).toBe('DRP-74K9');
    expect(normalizeRoomCode('bad')).toBeNull();
  });
});
