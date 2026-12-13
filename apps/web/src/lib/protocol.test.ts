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
  toBase64,
} from './crypto';
import { formatBytes, formatEta, formatSpeed, normalizeRoomCode, sanitizeFilename } from './format';
import { TransferEngine, type ClipboardItem, type TransferItem } from './transferEngine';
import type { DropMeshPeer } from './webrtc';
import { buildFolderZip, crc32 } from './zipBuilder';
import { deriveEmojiSas, extractSdpFingerprint, parsePairingPayload } from './sas';

function createMockPeer() {
  const sentControls: unknown[] = [];
  const peer = {
    sendControl: (msg: unknown) => {
      sentControls.push(msg);
      return true;
    },
    sendBinary: () => true,
    getDataChannel: () => null,
  } as unknown as DropMeshPeer;
  return { peer, sentControls };
}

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

  it('round-trips an AES-256-GCM encrypted chunk frame with AAD binding', async () => {
    const fileId = generateFileId();
    const salt = generateSalt();
    const key = await deriveAesKey('correct-horse-battery', salt);
    const plaintext = crypto.randomBytes(20_000);
    const aad = new TextEncoder().encode(`${fileId}:7`);

    const { iv, ciphertext } = await encryptBytes(key, plaintext, aad);
    const frame = encodeChunkFrame({ fileId, chunkIndex: 7, payload: ciphertext, iv });
    const decoded = decodeChunkFrame(frame);

    const decrypted = await decryptBytes(key, decoded.iv!, decoded.payload, aad);
    expect(Buffer.from(decrypted)).toEqual(plaintext);

    // Wrong chunkIndex AAD must fail authentication
    const wrongAad = new TextEncoder().encode(`${fileId}:8`);
    await expect(decryptBytes(key, decoded.iv!, decoded.payload, wrongAad)).rejects.toThrow(
      /Decryption failed/,
    );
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

  it('rejects malformed, non-ASCII fileId, NaN size, and bad peer-info control messages', () => {
    expect(parseControlMessage('not-json')).toBeNull();
    expect(parseControlMessage(JSON.stringify({ type: 'unknown' }))).toBeNull();
    expect(parseControlMessage(JSON.stringify({ type: 'file-pause', fileId: 'bad' }))).toBeNull();
    expect(
      parseControlMessage(
        JSON.stringify({ type: 'file-complete', fileId: generateFileId(), sha256: 'too-short' }),
      ),
    ).toBeNull();
    expect(
      parseControlMessage(
        JSON.stringify({
          type: 'peer-info',
          device: { os: { evil: 1 }, browser: 'Chrome', deviceType: 'desktop' },
        }),
      ),
    ).toBeNull();
  });
});

describe('TransferEngine security regressions', () => {
  it('blocks Passphrase Lock downgrade and per-chunk plaintext bypass', async () => {
    const { peer } = createMockPeer();
    let transfers: TransferItem[] = [];
    let clipboard: ClipboardItem[] = [];
    const engine = new TransferEngine(peer, {
      onTransfersChange: (t) => (transfers = t),
      onClipboardChange: (c) => (clipboard = c),
    });
    engine.setPassphrase('super-secret');

    // 1. Plaintext file-offer must be rejected when passphrase is set
    engine.handleControlMessage({
      type: 'file-offer',
      fileId: 'aaaaaaaaaaaaaaaa',
      name: 'plain.txt',
      size: 5,
      mimeType: 'text/plain',
      totalChunks: 1,
      chunkSize: CHUNK_SIZE,
      encrypted: false,
    });
    expect(transfers[0]?.status).toBe('error');

    // 2. Plaintext text-message must be blocked when passphrase is set
    engine.handleControlMessage({
      type: 'text-message',
      id: 'clip-1',
      text: 'unencrypted-text',
      encrypted: false,
      timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(clipboard[0]?.text).toBe('');
    expect(clipboard[0]?.error).toMatch(/Blocked unencrypted/);

    // 3. Encrypted offer + plaintext chunk (flags=0x00) must fail, NOT verify
    const saltB64 = toBase64(generateSalt());
    engine.handleControlMessage({
      type: 'file-offer',
      fileId: 'bbbbbbbbbbbbbbbb',
      name: 'spoof.txt',
      size: 10,
      mimeType: 'text/plain',
      totalChunks: 1,
      chunkSize: CHUNK_SIZE,
      encrypted: true,
      saltB64,
    });
    expect(engine.acceptIncoming('bbbbbbbbbbbbbbbb')).toBe(true);

    const payload = new TextEncoder().encode('plaintext!');
    const plainFrame = encodeChunkFrame({
      fileId: 'bbbbbbbbbbbbbbbb',
      chunkIndex: 0,
      payload,
    });
    engine.handleBinaryMessage(plainFrame);
    await new Promise((r) => setTimeout(r, 40));

    const spoofItem = transfers.find((t) => t.id === 'bbbbbbbbbbbbbbbb');
    expect(spoofItem?.status).toBe('error');
    expect(spoofItem?.verified).toBe(false);
  });

  it('requires explicit acceptIncoming, rejects duplicate fileId, enforces chunkIndex/size, and ignores forged file-verified', async () => {
    const { peer, sentControls } = createMockPeer();
    let transfers: TransferItem[] = [];
    const engine = new TransferEngine(peer, {
      onTransfersChange: (t) => (transfers = t),
      onClipboardChange: () => {},
    });

    // Unsolicited offer stays 'pending' and does NOT auto-send file-accept
    engine.handleControlMessage({
      type: 'file-offer',
      fileId: 'cccccccccccccccc',
      name: '../../evil.html',
      size: 4,
      mimeType: 'text/html',
      totalChunks: 1,
      chunkSize: CHUNK_SIZE,
      encrypted: false,
    });
    expect(transfers[0]?.status).toBe('pending');
    expect(transfers[0]?.name).toBe('evil.html');
    expect(sentControls).toHaveLength(0);

    // Forged file-verified on incoming transfer is ignored
    engine.handleControlMessage({
      type: 'file-verified',
      fileId: 'cccccccccccccccc',
      verified: true,
    });
    expect(transfers[0]?.status).toBe('pending');

    // Duplicate fileId offer is rejected without overwriting existing transfer
    engine.handleControlMessage({
      type: 'file-offer',
      fileId: 'cccccccccccccccc',
      name: 'overwrite.bin',
      size: 99,
      mimeType: 'application/octet-stream',
      totalChunks: 1,
      chunkSize: CHUNK_SIZE,
      encrypted: false,
    });
    expect(transfers[0]?.name).toBe('evil.html');

    // Accept and test out-of-order chunkIndex rejection
    expect(engine.acceptIncoming('cccccccccccccccc')).toBe(true);
    engine.handleBinaryMessage(
      encodeChunkFrame({
        fileId: 'cccccccccccccccc',
        chunkIndex: 99,
        payload: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(transfers[0]?.status).toBe('error');
    expect(transfers[0]?.error).toMatch(/chunk index/i);
  });
});

describe('Streaming Sha256Hasher', () => {
  it('matches Node crypto SHA-256 for empty and multi-chunk payloads', () => {
    expect(new Sha256Hasher().digestHex()).toBe(crypto.createHash('sha256').update('').digest('hex'));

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
    const original = 'https://dropmesh.app/?room=DRP-74K9-M2P8 — سلام 🚀';
    const enc = await encryptTextSnippet('shared-secret', original);
    const dec = await decryptTextSnippet('shared-secret', enc.ciphertextB64, enc.ivB64, enc.saltB64);
    expect(dec).toBe(original);
  });
});

describe('Formatting, filename sanitization & room code utilities', () => {
  it('formats bytes, speeds, and ETAs accurately', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024 * 1024 * 12.5)).toBe('12.5 MB');
    expect(formatSpeed(1024 * 1024 * 24.3)).toBe('24.3 MB/s');
    expect(formatEta(1024 * 1024 * 10, 1024 * 1024 * 2)).toBe('5s');
    expect(formatEta(1024 * 1024 * 130, 1024 * 1024)).toBe('2m 10s');
  });

  it('normalizes 40-bit room codes and sanitizes remote filenames', () => {
    expect(normalizeRoomCode('74k9m2p8')).toBe('DRP-74K9-M2P8');
    expect(normalizeRoomCode('drp-74k9-m2p8')).toBe('DRP-74K9-M2P8');
    expect(normalizeRoomCode('DRP-74K9')).toBeNull();
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('...hidden\x00.html')).toBe('hidden.html');
  });
});

describe('Folder Drop ZIP builder & parallel lane chunk reordering', () => {
  it('computes standard IEEE 802.3 CRC-32 and builds a valid STORE ZIP archive', async () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);

    const f1 = new File(['hello world'], 'hello.txt', { type: 'text/plain' });
    const f2 = new File(['nested content'], 'sub.md', { type: 'text/markdown' });
    const zip = await buildFolderZip('my-folder', [
      { path: 'my-folder/hello.txt', file: f1 },
      { path: 'my-folder/../nested/sub.md', file: f2 },
    ]);

    expect(zip.name).toBe('my-folder.zip');
    expect(zip.type).toBe('application/zip');
    const buf = new Uint8Array(await zip.arrayBuffer());
    const view = new DataView(buf.buffer);
    // Local file header signature PK\x03\x04
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    // End of central directory signature PK\x05\x06 at tail
    expect(view.getUint32(buf.byteLength - 22, true)).toBe(0x06054b50);
    // Entry count = 2
    expect(view.getUint16(buf.byteLength - 12, true)).toBe(2);
  });

  it('reassembles out-of-order parallel lane chunks within reorder window and builds safe text preview', async () => {
    const { peer } = createMockPeer();
    let transfers: TransferItem[] = [];
    const engine = new TransferEngine(peer, {
      onTransfersChange: (t) => (transfers = t),
      onClipboardChange: () => {},
    });

    const chunk0 = new TextEncoder().encode('Hello ');
    const chunk1 = new TextEncoder().encode('Parallel!');
    const full = new Uint8Array([...chunk0, ...chunk1]);
    const sha256 = crypto.createHash('sha256').update(full).digest('hex');

    engine.handleControlMessage({
      type: 'file-offer',
      fileId: 'dddddddddddddddd',
      name: 'notes.md',
      size: full.byteLength,
      mimeType: 'text/markdown',
      totalChunks: 2,
      chunkSize: CHUNK_SIZE,
      encrypted: false,
    });
    expect(engine.acceptIncoming('dddddddddddddddd')).toBe(true);

    // Deliver chunk 1 BEFORE chunk 0 (simulating parallel WebRTC lanes)
    engine.handleBinaryMessage(
      encodeChunkFrame({ fileId: 'dddddddddddddddd', chunkIndex: 1, payload: chunk1 }),
    );
    engine.handleBinaryMessage(
      encodeChunkFrame({ fileId: 'dddddddddddddddd', chunkIndex: 0, payload: chunk0 }),
    );
    engine.handleControlMessage({
      type: 'file-complete',
      fileId: 'dddddddddddddddd',
      sha256,
    });

    await new Promise((r) => setTimeout(r, 40));
    const item = transfers.find((t) => t.id === 'dddddddddddddddd');
    expect(item?.status).toBe('completed');
    expect(item?.verified).toBe(true);
    expect(item?.previewKind).toBe('text');
    expect(item?.previewText).toBe('Hello Parallel!');

    engine.clearCompleted();
    expect(transfers).toHaveLength(0);
  });
});

describe('Emoji SAS derivation & QR pairing payload parser', () => {
  it('derives identical 4-emoji SAS symmetrically regardless of peer order', () => {
    const sdpA = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD:EE:FF\r\n';
    const sdpB = 'v=0\r\na=fingerprint:sha-256 11:22:33:44:55:66\r\n';

    const fpA = extractSdpFingerprint(sdpA);
    const fpB = extractSdpFingerprint(sdpB);
    expect(fpA).toBe('AA:BB:CC:DD:EE:FF');
    expect(fpB).toBe('11:22:33:44:55:66');

    const sasAB = deriveEmojiSas(fpA, fpB);
    const sasBA = deriveEmojiSas(fpB, fpA);
    expect(sasAB).not.toBeNull();
    expect(sasAB).toEqual(sasBA);
    expect(sasAB?.emojis).toHaveLength(4);
    expect(sasAB?.shortHex).toMatch(/^[0-9A-F]{6}$/);
  });

  it('extracts roomCode and #key fragment from QR pairing URLs', () => {
    expect(parsePairingPayload('https://dropmesh.app/?room=DRP-74K9-M2P8#key=MySecretKey')).toEqual({
      roomCode: 'DRP-74K9-M2P8',
      key: 'MySecretKey',
    });
    expect(parsePairingPayload('DRP-74K9-M2P8')).toEqual({
      roomCode: 'DRP-74K9-M2P8',
      key: null,
    });
  });
});
