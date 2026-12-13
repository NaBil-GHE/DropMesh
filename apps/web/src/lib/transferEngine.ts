import {
  SALT_LENGTH,
  decryptBytes,
  decryptTextSnippet,
  deriveAesKey,
  encryptBytes,
  encryptTextSnippet,
  fromBase64,
  generateSalt,
  toBase64,
} from './crypto';
import { sanitizeFilename } from './format';
import {
  CHUNK_SIZE,
  HIGH_WATER_MARK,
  LOW_WATER_MARK,
  decodeChunkFrame,
  encodeChunkFrame,
  generateFileId,
  type ControlMessage,
  type DecodedChunkFrame,
} from './protocol';
import { Sha256Hasher } from './sha256';
import type { DropMeshPeer } from './webrtc';

const MAX_IN_MEMORY_BYTES = 100 * 1024 * 1024; // 100 MB aggregate RAM cap when not streaming to disk
const MAX_CLIPBOARD_ITEMS = 100;
const MAX_CLIPBOARD_TEXT_LEN = 64 * 1024;
const MAX_CONCURRENT_INCOMING = 8;
const MAX_RETAINED_BLOB_URLS = 20;
const MAX_REORDER_WINDOW = 64;
const PARALLEL_THRESHOLD_BYTES = 1024 * 1024; // Use parallel lanes for files >= 1 MB
const MAX_IMAGE_PREVIEW_BYTES = 15 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;

const SAFE_IMAGE_EXTS: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
};

const SAFE_TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'json', 'csv', 'log', 'ts', 'tsx', 'js', 'jsx',
  'py', 'rs', 'go', 'yml', 'yaml', 'toml', 'css', 'sh', 'sql', 'env',
]);

function detectSafePreviewKind(filename: string, size: number): { kind: 'image'; mime: string } | { kind: 'text' } | null {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  if (ext in SAFE_IMAGE_EXTS && size > 0 && size <= MAX_IMAGE_PREVIEW_BYTES) {
    return { kind: 'image', mime: SAFE_IMAGE_EXTS[ext] };
  }
  if (SAFE_TEXT_EXTS.has(ext) && size > 0 && size <= MAX_TEXT_PREVIEW_BYTES) {
    return { kind: 'text' };
  }
  return null;
}

const aadEncoder = new TextEncoder();

function buildChunkAad(fileId: string, chunkIndex: number): Uint8Array {
  return aadEncoder.encode(`${fileId}:${chunkIndex}`);
}

export type TransferStatus =
  | 'queued'
  | 'pending'
  | 'transferring'
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface TransferItem {
  id: string;
  direction: 'outgoing' | 'incoming';
  name: string;
  size: number;
  mimeType: string;
  status: TransferStatus;
  bytesTransferred: number;
  progress: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  encrypted: boolean;
  sha256: string | null;
  verified: boolean | null;
  error: string | null;
  downloadUrl: string | null;
  previewKind: 'image' | 'text' | null;
  previewUrl: string | null;
  previewText: string | null;
  savedToDisk: boolean;
  lanesUsed: number;
  createdAt: number;
}

export interface ClipboardItem {
  id: string;
  direction: 'outgoing' | 'incoming';
  text: string;
  encrypted: boolean;
  timestamp: number;
  error?: string;
}

interface OutgoingJob {
  fileId: string;
  file: File;
  accepted: boolean;
  resumeOffsetBytes: number;
  resumeChunkIndex: number;
  acceptResolver: (() => void) | null;
  paused: boolean;
  cancelled: boolean;
  resumeResolvers: Array<() => void>;
}

interface PendingIncomingOffer {
  fileId: string;
  name: string;
  size: number;
  mimeType: string;
  totalChunks: number;
  encrypted: boolean;
  saltBytes: Uint8Array | null;
}

interface IncomingState {
  fileId: string;
  name: string;
  size: number;
  mimeType: string;
  totalChunks: number;
  encrypted: boolean;
  aesKeyPromise: Promise<CryptoKey> | null;
  hasher: Sha256Hasher;
  chunks: Array<Uint8Array>;
  pendingChunks: Map<number, DecodedChunkFrame>;
  bufferedBytes: number;
  writableStream: FileSystemWritableFileStream | null;
  bytesReceived: number;
  chunksReceived: number;
  lastTickTime: number;
  lastTickBytes: number;
  emaSpeed: number;
  cancelled: boolean;
  processingChain: Promise<void>;
}

interface FilePickerWindow extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: Array<{ description?: string; accept: Record<string, string[]> }>;
  }) => Promise<FileSystemFileHandle>;
}

export interface TransferEngineCallbacks {
  onTransfersChange: (items: TransferItem[]) => void;
  onClipboardChange: (items: ClipboardItem[]) => void;
  onEvent?: (kind: 'offer' | 'complete' | 'clipboard', detail: string) => void;
}

export class TransferEngine {
  private transfers = new Map<string, TransferItem>();
  private outgoingJobs = new Map<string, OutgoingJob>();
  private outgoingQueue: string[] = [];
  private isProcessingOutgoing = false;
  private pendingOffers = new Map<string, PendingIncomingOffer>();
  private incomingStates = new Map<string, IncomingState>();
  private retainedBlobIds: string[] = [];
  private totalBufferedBytes = 0;
  private clipboardItems: ClipboardItem[] = [];
  private passphrase = '';

  constructor(
    private readonly peer: DropMeshPeer,
    private readonly callbacks: TransferEngineCallbacks,
  ) {}

  setPassphrase(passphrase: string): void {
    this.passphrase = passphrase.trim();
  }

  getPassphrase(): string {
    return this.passphrase;
  }

  enqueueFiles(files: File[]): void {
    for (const file of files) {
      const fileId = generateFileId();
      const item: TransferItem = {
        id: fileId,
        direction: 'outgoing',
        name: sanitizeFilename(file.name),
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
        status: 'queued',
        bytesTransferred: 0,
        progress: 0,
        speedBytesPerSec: 0,
        etaSeconds: null,
        encrypted: this.passphrase.length > 0,
        sha256: null,
        verified: null,
        error: null,
        downloadUrl: null,
        previewKind: null,
        previewUrl: null,
        previewText: null,
        savedToDisk: false,
        lanesUsed: 1,
        createdAt: Date.now(),
      };
      this.transfers.set(fileId, item);
      this.outgoingJobs.set(fileId, {
        fileId,
        file,
        accepted: false,
        resumeOffsetBytes: 0,
        resumeChunkIndex: 0,
        acceptResolver: null,
        paused: false,
        cancelled: false,
        resumeResolvers: [],
      });
      this.outgoingQueue.push(fileId);
    }

    this.emitTransfers();
    void this.processOutgoingQueue();
  }

  /**
   * Explicitly accept a pending incoming file offer (user-initiated).
   */
  acceptIncoming(fileId: string): boolean {
    const offer = this.pendingOffers.get(fileId);
    if (!offer) return false;
    this.pendingOffers.delete(fileId);

    // Re-check Passphrase Lock policy at acceptance time
    if (this.passphrase.length > 0 && !offer.encrypted) {
      this.updateTransfer(fileId, {
        status: 'error',
        error: 'Rejected: Passphrase Lock is enabled and this transfer is not encrypted.',
      });
      this.peer.sendControl({
        type: 'file-cancel',
        fileId,
        reason: 'Receiver requires Passphrase Lock encryption.',
      });
      return false;
    }

    let aesKeyPromise: Promise<CryptoKey> | null = null;
    if (offer.encrypted) {
      if (!this.passphrase || !offer.saltBytes) {
        this.updateTransfer(fileId, {
          status: 'error',
          error: 'Sender enabled Passphrase Lock. Enter the matching passphrase before accepting.',
        });
        this.peer.sendControl({
          type: 'file-cancel',
          fileId,
          reason: 'Missing passphrase on receiver',
        });
        return false;
      }
      aesKeyPromise = deriveAesKey(this.passphrase, offer.saltBytes);
      // Prevent unhandled rejection if transfer is cancelled before first chunk
      aesKeyPromise.catch(() => {});
    }

    this.incomingStates.set(fileId, {
      fileId,
      name: offer.name,
      size: offer.size,
      mimeType: offer.mimeType,
      totalChunks: offer.totalChunks,
      encrypted: offer.encrypted,
      aesKeyPromise,
      hasher: new Sha256Hasher(),
      chunks: [],
      pendingChunks: new Map(),
      bufferedBytes: 0,
      writableStream: null,
      bytesReceived: 0,
      chunksReceived: 0,
      lastTickTime: performance.now(),
      lastTickBytes: 0,
      emaSpeed: 0,
      cancelled: false,
      processingChain: Promise.resolve(),
    });

    this.updateTransfer(fileId, { status: 'transferring' });
    this.peer.sendControl({ type: 'file-accept', fileId });
    return true;
  }

  /**
   * Explicitly decline a pending incoming file offer.
   */
  declineIncoming(fileId: string): void {
    const offer = this.pendingOffers.get(fileId);
    if (!offer) return;
    this.pendingOffers.delete(fileId);
    this.updateTransfer(fileId, {
      status: 'cancelled',
      error: 'Declined by receiver',
    });
    this.peer.sendControl({ type: 'file-cancel', fileId, reason: 'Declined by receiver' });
  }

  pauseTransfer(fileId: string): void {
    const item = this.transfers.get(fileId);
    if (!item || item.status !== 'transferring') return;

    if (item.direction === 'outgoing') {
      const job = this.outgoingJobs.get(fileId);
      if (job) job.paused = true;
    }

    this.updateTransfer(fileId, { status: 'paused', speedBytesPerSec: 0, etaSeconds: null });
    this.peer.sendControl({ type: 'file-pause', fileId });
  }

  resumeTransfer(fileId: string): void {
    const item = this.transfers.get(fileId);
    if (!item || item.status !== 'paused') return;

    if (item.direction === 'outgoing') {
      const job = this.outgoingJobs.get(fileId);
      if (job) {
        job.paused = false;
        const resolvers = job.resumeResolvers.splice(0);
        for (const resolve of resolvers) resolve();
      }
    }

    this.updateTransfer(fileId, { status: 'transferring' });
    this.peer.sendControl({ type: 'file-resume', fileId });
    const inc = this.incomingStates.get(fileId);
    if (inc && inc.bytesReceived > 0) {
      this.peer.sendControl({
        type: 'file-resume-offset',
        fileId,
        offsetBytes: inc.bytesReceived,
        nextChunkIndex: inc.chunksReceived,
      });
    }
  }

  cancelTransfer(fileId: string): void {
    const item = this.transfers.get(fileId);
    if (!item || item.status === 'completed' || item.status === 'cancelled') return;

    if (this.pendingOffers.has(fileId)) {
      this.declineIncoming(fileId);
      return;
    }

    if (item.direction === 'outgoing') {
      const job = this.outgoingJobs.get(fileId);
      if (job) {
        job.cancelled = true;
        job.paused = false;
        job.acceptResolver?.();
        job.acceptResolver = null;
        const resolvers = job.resumeResolvers.splice(0);
        for (const resolve of resolvers) resolve();
      }
    } else {
      const inc = this.incomingStates.get(fileId);
      if (inc) {
        this.releaseIncomingBuffers(inc);
        inc.cancelled = true;
        void inc.writableStream?.abort().catch(() => {});
        this.incomingStates.delete(fileId);
      }
    }

    this.updateTransfer(fileId, {
      status: 'cancelled',
      speedBytesPerSec: 0,
      etaSeconds: null,
    });
    this.peer.sendControl({ type: 'file-cancel', fileId, reason: 'Cancelled by user' });
  }

  /**
   * Optional File System Access API streaming: lets the receiver pick a destination
   * on disk so large files stream directly without buffering in RAM.
   * Serializes the chunk flush on `inc.processingChain` to prevent concurrent chunk loss.
   */
  async attachDiskStream(fileId: string): Promise<boolean> {
    const inc = this.incomingStates.get(fileId);
    if (!inc || inc.writableStream || inc.cancelled) return false;
    const picker = (window as FilePickerWindow).showSaveFilePicker;
    if (!picker) return false;

    try {
      const handle = await picker({ suggestedName: inc.name });
      const writable = await handle.createWritable();

      await (inc.processingChain = inc.processingChain.then(async () => {
        if (inc.cancelled) {
          await writable.abort().catch(() => {});
          return;
        }
        for (const chunk of inc.chunks) {
          await writable.write(chunk as unknown as BufferSource);
        }
        this.releaseIncomingBuffers(inc);
        inc.writableStream = writable;
      }));
      return true;
    } catch {
      return false;
    }
  }

  async sendText(text: string): Promise<void> {
    const trimmed = text.trim().slice(0, MAX_CLIPBOARD_TEXT_LEN);
    if (!trimmed) return;

    const id = generateFileId();
    const timestamp = Date.now();
    const encrypted = this.passphrase.length > 0;

    if (encrypted) {
      const { ciphertextB64, ivB64, saltB64 } = await encryptTextSnippet(this.passphrase, trimmed);
      this.peer.sendControl({
        type: 'text-message',
        id,
        text: ciphertextB64,
        encrypted: true,
        ivB64,
        saltB64,
        timestamp,
      });
    } else {
      this.peer.sendControl({
        type: 'text-message',
        id,
        text: trimmed,
        encrypted: false,
        timestamp,
      });
    }

    this.clipboardItems = [
      { id, direction: 'outgoing' as const, text: trimmed, encrypted, timestamp },
      ...this.clipboardItems,
    ].slice(0, MAX_CLIPBOARD_ITEMS);
    this.callbacks.onClipboardChange(this.clipboardItems);
  }

  handleControlMessage(msg: ControlMessage): void {
    switch (msg.type) {
      case 'file-offer': {
        // Prevent fileId overwrite/collision with any existing transfer
        if (
          this.transfers.has(msg.fileId) ||
          this.incomingStates.has(msg.fileId) ||
          this.pendingOffers.has(msg.fileId)
        ) {
          this.peer.sendControl({
            type: 'file-cancel',
            fileId: msg.fileId,
            reason: 'Duplicate fileId rejected',
          });
          return;
        }

        // Enforce concurrent incoming transfer cap
        if (this.incomingStates.size + this.pendingOffers.size >= MAX_CONCURRENT_INCOMING) {
          this.peer.sendControl({
            type: 'file-cancel',
            fileId: msg.fileId,
            reason: 'Receiver incoming queue is full',
          });
          return;
        }

        const safeName = sanitizeFilename(msg.name);

        // Enforce Passphrase Lock policy: never allow downgrade to plaintext when passphrase is set
        if (this.passphrase.length > 0 && !msg.encrypted) {
          this.transfers.set(msg.fileId, {
            id: msg.fileId,
            direction: 'incoming',
            name: safeName,
            size: msg.size,
            mimeType: 'application/octet-stream',
            status: 'error',
            bytesTransferred: 0,
            progress: 0,
            speedBytesPerSec: 0,
            etaSeconds: null,
            encrypted: false,
            sha256: null,
            verified: false,
            error: 'Blocked unencrypted transfer because Passphrase Lock is enabled.',
            downloadUrl: null,
            previewKind: null,
            previewUrl: null,
            previewText: null,
            savedToDisk: false,
            lanesUsed: 1,
            createdAt: Date.now(),
          });
          this.emitTransfers();
          this.peer.sendControl({
            type: 'file-cancel',
            fileId: msg.fileId,
            reason: 'Receiver requires Passphrase Lock encryption.',
          });
          return;
        }

        let saltBytes: Uint8Array | null = null;
        if (msg.encrypted) {
          if (!msg.saltB64) {
            this.peer.sendControl({
              type: 'file-cancel',
              fileId: msg.fileId,
              reason: 'Missing encryption salt',
            });
            return;
          }
          try {
            saltBytes = fromBase64(msg.saltB64);
            if (saltBytes.byteLength !== SALT_LENGTH) {
              throw new Error('Invalid salt length');
            }
          } catch {
            this.peer.sendControl({
              type: 'file-cancel',
              fileId: msg.fileId,
              reason: 'Malformed encryption salt',
            });
            return;
          }
        }

        // Enter pending approval state — do NOT auto-accept or auto-download
        const item: TransferItem = {
          id: msg.fileId,
          direction: 'incoming',
          name: safeName,
          size: msg.size,
          mimeType: 'application/octet-stream',
          status: 'pending',
          bytesTransferred: 0,
          progress: 0,
          speedBytesPerSec: 0,
          etaSeconds: null,
          encrypted: msg.encrypted,
          sha256: null,
          verified: null,
          error: null,
          downloadUrl: null,
          previewKind: null,
          previewUrl: null,
          previewText: null,
          savedToDisk: false,
          lanesUsed: 1,
          createdAt: Date.now(),
        };
        this.transfers.set(msg.fileId, item);
        this.pendingOffers.set(msg.fileId, {
          fileId: msg.fileId,
          name: safeName,
          size: msg.size,
          mimeType: 'application/octet-stream',
          totalChunks: msg.totalChunks,
          encrypted: msg.encrypted,
          saltBytes,
        });
        this.emitTransfers();
        this.callbacks.onEvent?.('offer', safeName);
        break;
      }

      case 'file-accept': {
        const job = this.outgoingJobs.get(msg.fileId);
        if (!job || job.cancelled || job.accepted) return;
        job.accepted = true;
        job.acceptResolver?.();
        job.acceptResolver = null;
        break;
      }

      case 'file-resume-offset': {
        const job = this.outgoingJobs.get(msg.fileId);
        if (!job || job.cancelled) return;
        if (msg.offsetBytes <= job.file.size) {
          job.resumeOffsetBytes = msg.offsetBytes;
          job.resumeChunkIndex = msg.nextChunkIndex;
        }
        if (!job.accepted) {
          job.accepted = true;
          job.acceptResolver?.();
          job.acceptResolver = null;
        }
        break;
      }

      case 'file-pause': {
        const item = this.transfers.get(msg.fileId);
        if (!item || item.status !== 'transferring') return;
        const job = this.outgoingJobs.get(msg.fileId);
        if (job) job.paused = true;
        this.updateTransfer(msg.fileId, {
          status: 'paused',
          speedBytesPerSec: 0,
          etaSeconds: null,
        });
        break;
      }

      case 'file-resume': {
        const item = this.transfers.get(msg.fileId);
        if (!item || item.status !== 'paused') return;
        const job = this.outgoingJobs.get(msg.fileId);
        if (job) {
          job.paused = false;
          const resolvers = job.resumeResolvers.splice(0);
          for (const resolve of resolvers) resolve();
        }
        this.updateTransfer(msg.fileId, { status: 'transferring' });
        break;
      }

      case 'file-cancel': {
        const item = this.transfers.get(msg.fileId);
        if (!item || item.status === 'completed' || item.status === 'cancelled') return;

        this.pendingOffers.delete(msg.fileId);
        const job = this.outgoingJobs.get(msg.fileId);
        if (job) {
          job.cancelled = true;
          job.paused = false;
          job.acceptResolver?.();
          job.acceptResolver = null;
          const resolvers = job.resumeResolvers.splice(0);
          for (const resolve of resolvers) resolve();
        }
        const inc = this.incomingStates.get(msg.fileId);
        if (inc) {
          this.releaseIncomingBuffers(inc);
          inc.cancelled = true;
          void inc.writableStream?.abort().catch(() => {});
          this.incomingStates.delete(msg.fileId);
        }
        this.updateTransfer(msg.fileId, {
          status: 'cancelled',
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: msg.reason ?? null,
        });
        break;
      }

      case 'file-complete': {
        const inc = this.incomingStates.get(msg.fileId);
        if (!inc) return;
        inc.processingChain = inc.processingChain.then(() =>
          this.finalizeIncomingFile(inc, msg.sha256),
        );
        break;
      }

      case 'file-verified': {
        const target = this.transfers.get(msg.fileId);
        // Only outgoing transfers currently in 'verifying' state may accept file-verified
        if (!target || target.direction !== 'outgoing' || target.status !== 'verifying') return;
        this.updateTransfer(msg.fileId, {
          status: msg.verified ? 'completed' : 'error',
          verified: msg.verified,
          progress: msg.verified ? 100 : target.progress,
          speedBytesPerSec: 0,
          etaSeconds: 0,
          error: msg.verified ? null : msg.reason ?? 'SHA-256 verification failed on receiver.',
        });
        break;
      }

      case 'text-message': {
        void this.handleIncomingText(msg);
        break;
      }

      case 'peer-info':
        break;
    }
  }

  handleBinaryMessage(buffer: ArrayBuffer): void {
    let decoded;
    try {
      decoded = decodeChunkFrame(buffer);
    } catch {
      return;
    }

    const inc = this.incomingStates.get(decoded.fileId);
    if (!inc || inc.cancelled) return;

    inc.processingChain = inc.processingChain.then(async () => {
      if (inc.cancelled) return;
      try {
        // Bounded reorder window supporting parallel DataChannel lanes while preserving
        // strict duplicate and out-of-window rejection
        if (
          decoded.chunkIndex < inc.chunksReceived ||
          decoded.chunkIndex >= inc.chunksReceived + MAX_REORDER_WINDOW ||
          inc.pendingChunks.has(decoded.chunkIndex)
        ) {
          throw new Error('Unexpected chunk index (out-of-order or duplicate chunk).');
        }

        inc.pendingChunks.set(decoded.chunkIndex, decoded);

        while (inc.pendingChunks.has(inc.chunksReceived)) {
          const nextFrame = inc.pendingChunks.get(inc.chunksReceived)!;
          inc.pendingChunks.delete(inc.chunksReceived);

          // Enforce offer-level encryption invariant (never trust per-chunk plaintext downgrade)
          let plainBytes = nextFrame.payload;
          if (inc.encrypted) {
            if (!nextFrame.encrypted || !inc.aesKeyPromise || !nextFrame.iv) {
              throw new Error('Expected AES-256-GCM encrypted chunk for Passphrase-Locked transfer.');
            }
            const key = await inc.aesKeyPromise;
            plainBytes = await decryptBytes(
              key,
              nextFrame.iv,
              nextFrame.payload,
              buildChunkAad(inc.fileId, nextFrame.chunkIndex),
            );
          } else if (nextFrame.encrypted) {
            throw new Error('Unexpected encrypted chunk for unencrypted transfer.');
          }

          // Enforce declared file size bound
          if (inc.bytesReceived + plainBytes.byteLength > inc.size) {
            throw new Error('Incoming transfer exceeded declared file size.');
          }

          inc.hasher.update(plainBytes);
          if (inc.writableStream) {
            await inc.writableStream.write(plainBytes as unknown as BufferSource);
          } else {
            if (this.totalBufferedBytes + plainBytes.byteLength > MAX_IN_MEMORY_BYTES) {
              throw new Error(
                'In-memory buffer limit (100 MB) exceeded. Use "Stream to disk" for large files.',
              );
            }
            inc.chunks.push(plainBytes);
            inc.bufferedBytes += plainBytes.byteLength;
            this.totalBufferedBytes += plainBytes.byteLength;
          }

          inc.bytesReceived += plainBytes.byteLength;
          inc.chunksReceived += 1;
        }

        const now = performance.now();
        const elapsedSec = (now - inc.lastTickTime) / 1000;
        if (elapsedSec >= 0.15 || inc.bytesReceived >= inc.size) {
          const deltaBytes = inc.bytesReceived - inc.lastTickBytes;
          const instantSpeed = elapsedSec > 0 ? deltaBytes / elapsedSec : 0;
          inc.emaSpeed = inc.emaSpeed === 0 ? instantSpeed : inc.emaSpeed * 0.65 + instantSpeed * 0.35;
          inc.lastTickTime = now;
          inc.lastTickBytes = inc.bytesReceived;

          const remaining = Math.max(0, inc.size - inc.bytesReceived);
          const etaSeconds = inc.emaSpeed > 0 ? remaining / inc.emaSpeed : null;
          const progress = inc.size === 0 ? 100 : Math.min(100, (inc.bytesReceived / inc.size) * 100);

          this.updateTransfer(inc.fileId, {
            bytesTransferred: inc.bytesReceived,
            progress,
            speedBytesPerSec: inc.emaSpeed,
            etaSeconds,
          });
        }
      } catch (err) {
        this.releaseIncomingBuffers(inc);
        inc.cancelled = true;
        void inc.writableStream?.abort().catch(() => {});
        this.incomingStates.delete(inc.fileId);
        const message = err instanceof Error ? err.message : 'Failed to process incoming chunk.';
        this.updateTransfer(inc.fileId, {
          status: 'error',
          error: message,
          verified: false,
          speedBytesPerSec: 0,
          etaSeconds: null,
        });
        this.peer.sendControl({ type: 'file-cancel', fileId: inc.fileId, reason: message });
      }
    });
  }

  abortAllInProgress(reason: string): void {
    for (const job of this.outgoingJobs.values()) {
      job.cancelled = true;
      job.paused = false;
      job.acceptResolver?.();
      job.acceptResolver = null;
      const resolvers = job.resumeResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    }
    this.outgoingQueue = [];
    this.pendingOffers.clear();

    for (const [id, inc] of this.incomingStates.entries()) {
      this.releaseIncomingBuffers(inc);
      inc.cancelled = true;
      void inc.writableStream?.abort().catch(() => {});
      this.incomingStates.delete(id);
    }

    for (const [id, item] of this.transfers.entries()) {
      if (
        item.status === 'queued' ||
        item.status === 'pending' ||
        item.status === 'transferring' ||
        item.status === 'paused' ||
        item.status === 'verifying'
      ) {
        this.transfers.set(id, {
          ...item,
          status: 'error',
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: reason,
        });
      }
    }
    this.emitTransfers();
  }

  clearCompleted(): void {
    for (const [id, item] of this.transfers.entries()) {
      if (item.status === 'completed' || item.status === 'cancelled' || item.status === 'error') {
        if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        this.transfers.delete(id);
        this.outgoingJobs.delete(id);
        this.retainedBlobIds = this.retainedBlobIds.filter((rid) => rid !== id);
      }
    }
    this.emitTransfers();
  }

  reset(): void {
    this.abortAllInProgress('Session reset');
    for (const item of this.transfers.values()) {
      if (item.downloadUrl) {
        URL.revokeObjectURL(item.downloadUrl);
      }
      if (item.previewUrl) {
        URL.revokeObjectURL(item.previewUrl);
      }
    }
    this.transfers.clear();
    this.outgoingJobs.clear();
    this.pendingOffers.clear();
    this.incomingStates.clear();
    this.retainedBlobIds = [];
    this.totalBufferedBytes = 0;
    this.clipboardItems = [];
    this.emitTransfers();
    this.callbacks.onClipboardChange([]);
  }

  private releaseIncomingBuffers(inc: IncomingState): void {
    if (inc.bufferedBytes > 0) {
      this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - inc.bufferedBytes);
      inc.bufferedBytes = 0;
    }
    inc.chunks = [];
    inc.pendingChunks.clear();
  }

  private failIncomingFinalization(inc: IncomingState, error: string, reason: string): void {
    this.releaseIncomingBuffers(inc);
    void inc.writableStream?.abort().catch(() => {});
    this.incomingStates.delete(inc.fileId);
    this.updateTransfer(inc.fileId, {
      status: 'error',
      verified: false,
      speedBytesPerSec: 0,
      etaSeconds: null,
      error,
    });
    this.peer.sendControl({
      type: 'file-verified',
      fileId: inc.fileId,
      verified: false,
      reason,
    });
  }

  private async finalizeIncomingFile(inc: IncomingState, expectedSha256: string): Promise<void> {
    if (inc.cancelled) return;
    this.updateTransfer(inc.fileId, { status: 'verifying', progress: 100 });

    if (inc.bytesReceived !== inc.size) {
      this.failIncomingFinalization(
        inc,
        'Received byte count does not match declared file size.',
        'Size mismatch',
      );
      return;
    }

    const actualSha256 = inc.hasher.digestHex();
    if (actualSha256 !== expectedSha256) {
      this.updateTransfer(inc.fileId, { sha256: actualSha256 });
      this.failIncomingFinalization(
        inc,
        'SHA-256 checksum mismatch. The file may have been corrupted in transit.',
        'SHA-256 mismatch',
      );
      return;
    }

    let downloadUrl: string | null = null;
    let previewKind: 'image' | 'text' | null = null;
    let previewUrl: string | null = null;
    let previewText: string | null = null;
    let savedToDisk = false;

    if (inc.writableStream) {
      await inc.writableStream.close();
      savedToDisk = true;
    } else {
      // Force non-executable MIME type so same-origin Blob URLs cannot render as active HTML/SVG
      const blob = new Blob(inc.chunks as unknown as BlobPart[], {
        type: 'application/octet-stream',
      });
      downloadUrl = URL.createObjectURL(blob);

      // Build safe preview ONLY for allowlisted non-executable image/text formats
      const previewSpec = detectSafePreviewKind(inc.name, inc.bytesReceived);
      if (previewSpec?.kind === 'image') {
        previewKind = 'image';
        const imgBlob = new Blob(inc.chunks as unknown as BlobPart[], { type: previewSpec.mime });
        previewUrl = URL.createObjectURL(imgBlob);
      } else if (previewSpec?.kind === 'text') {
        previewKind = 'text';
        const decoder = new TextDecoder('utf-8', { fatal: false });
        previewText = inc.chunks.map((c) => decoder.decode(c, { stream: true })).join('') + decoder.decode();
      }

      this.releaseIncomingBuffers(inc);

      this.retainedBlobIds.push(inc.fileId);
      while (this.retainedBlobIds.length > MAX_RETAINED_BLOB_URLS) {
        const oldestId = this.retainedBlobIds.shift();
        if (!oldestId) break;
        const oldItem = this.transfers.get(oldestId);
        if (oldItem?.downloadUrl) {
          URL.revokeObjectURL(oldItem.downloadUrl);
        }
        if (oldItem?.previewUrl) {
          URL.revokeObjectURL(oldItem.previewUrl);
        }
        if (oldItem) {
          this.transfers.set(oldestId, { ...oldItem, downloadUrl: null, previewUrl: null });
        }
      }
    }

    this.incomingStates.delete(inc.fileId);
    this.updateTransfer(inc.fileId, {
      status: 'completed',
      bytesTransferred: inc.bytesReceived,
      progress: 100,
      speedBytesPerSec: 0,
      etaSeconds: 0,
      sha256: actualSha256,
      verified: true,
      downloadUrl,
      previewKind,
      previewUrl,
      previewText,
      savedToDisk,
    });

    this.peer.sendControl({
      type: 'file-verified',
      fileId: inc.fileId,
      verified: true,
    });
    this.callbacks.onEvent?.('complete', inc.name);
  }

  private async processOutgoingQueue(): Promise<void> {
    if (this.isProcessingOutgoing) return;
    this.isProcessingOutgoing = true;

    try {
      while (this.outgoingQueue.length > 0) {
        const fileId = this.outgoingQueue.shift()!;
        const job = this.outgoingJobs.get(fileId);
        if (!job || job.cancelled) continue;
        await this.sendFile(job);
      }
    } finally {
      this.isProcessingOutgoing = false;
    }
  }

  private async sendFile(job: OutgoingJob): Promise<void> {
    const { fileId, file } = job;
    const dc = this.peer.getDataChannel();
    if (!dc || dc.readyState !== 'open') {
      this.updateTransfer(fileId, {
        status: 'error',
        error: 'Peer data channel is not open.',
      });
      return;
    }

    dc.bufferedAmountLowThreshold = LOW_WATER_MARK;

    const encrypted = this.passphrase.length > 0;
    let aesKey: CryptoKey | null = null;
    let saltB64: string | undefined;

    if (encrypted) {
      try {
        const salt = generateSalt();
        saltB64 = toBase64(salt);
        aesKey = await deriveAesKey(this.passphrase, salt);
      } catch (err) {
        this.updateTransfer(fileId, {
          status: 'error',
          error: err instanceof Error ? err.message : 'Failed to initialize encryption.',
        });
        return;
      }
    }

    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    this.updateTransfer(fileId, { status: 'pending', encrypted });

    this.peer.sendControl({
      type: 'file-offer',
      fileId,
      name: sanitizeFilename(file.name),
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      totalChunks,
      chunkSize: CHUNK_SIZE,
      encrypted,
      saltB64,
    });

    // Wait for explicit receiver acceptance before streaming bytes
    if (!job.accepted && !job.cancelled) {
      await new Promise<void>((resolve) => {
        job.acceptResolver = resolve;
      });
    }
    if (job.cancelled) return;

    const openChannels =
      file.size >= PARALLEL_THRESHOLD_BYTES && typeof this.peer.getOpenBinaryChannels === 'function'
        ? this.peer.getOpenBinaryChannels()
        : [dc];
    const channels = openChannels.length > 0 ? openChannels : [dc];
    this.updateTransfer(fileId, { status: 'transferring', lanesUsed: channels.length });

    const hasher = new Sha256Hasher();
    // If resuming from a receiver checkpoint, hash skipped bytes locally so final SHA-256 matches
    if (job.resumeOffsetBytes > 0) {
      let skipOffset = 0;
      while (skipOffset < job.resumeOffsetBytes) {
        const skipEnd = Math.min(skipOffset + CHUNK_SIZE, job.resumeOffsetBytes);
        const skipBuf = await file.slice(skipOffset, skipEnd).arrayBuffer();
        hasher.update(new Uint8Array(skipBuf));
        skipOffset = skipEnd;
      }
    }

    let offset = job.resumeOffsetBytes;
    let chunkIndex = job.resumeChunkIndex;
    let lastTickTime = performance.now();
    let lastTickBytes = offset;
    let emaSpeed = 0;

    while (offset < file.size) {
      if (job.cancelled) return;

      if (job.paused) {
        await new Promise<void>((resolve) => {
          job.resumeResolvers.push(resolve);
        });
        lastTickTime = performance.now();
        lastTickBytes = offset;
        if (job.cancelled) return;
      }

      // Select open channel with the lowest bufferedAmount across parallel lanes
      let activeChannel = channels[0];
      for (const ch of channels) {
        if (ch.readyState === 'open' && ch.bufferedAmount < activeChannel.bufferedAmount) {
          activeChannel = ch;
        }
      }

      if (activeChannel.readyState !== 'open') {
        this.updateTransfer(fileId, {
          status: 'error',
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: 'Peer disconnected mid-transfer.',
        });
        return;
      }

      if (activeChannel.bufferedAmount > HIGH_WATER_MARK) {
        await this.waitForBufferDrain(activeChannel, job);
        if (job.cancelled) return;
      }

      const end = Math.min(offset + CHUNK_SIZE, file.size);
      const sliceBuffer = await file.slice(offset, end).arrayBuffer();
      const plainBytes = new Uint8Array(sliceBuffer);
      hasher.update(plainBytes);

      let frame: ArrayBuffer;
      if (aesKey) {
        const { iv, ciphertext } = await encryptBytes(
          aesKey,
          plainBytes,
          buildChunkAad(fileId, chunkIndex),
        );
        frame = encodeChunkFrame({ fileId, chunkIndex, payload: ciphertext, iv });
      } else {
        frame = encodeChunkFrame({ fileId, chunkIndex, payload: plainBytes });
      }

      if (activeChannel.readyState !== 'open') {
        this.updateTransfer(fileId, {
          status: 'error',
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: 'Peer disconnected mid-transfer.',
        });
        return;
      }

      activeChannel.send(frame);
      offset = end;
      chunkIndex += 1;

      const now = performance.now();
      const elapsedSec = (now - lastTickTime) / 1000;
      if (elapsedSec >= 0.15 || offset >= file.size) {
        const deltaBytes = offset - lastTickBytes;
        const instantSpeed = elapsedSec > 0 ? deltaBytes / elapsedSec : 0;
        emaSpeed = emaSpeed === 0 ? instantSpeed : emaSpeed * 0.65 + instantSpeed * 0.35;
        lastTickTime = now;
        lastTickBytes = offset;

        const remaining = Math.max(0, file.size - offset);
        const etaSeconds = emaSpeed > 0 ? remaining / emaSpeed : null;
        const progress = file.size === 0 ? 100 : Math.min(100, (offset / file.size) * 100);

        this.updateTransfer(fileId, {
          bytesTransferred: offset,
          progress,
          speedBytesPerSec: emaSpeed,
          etaSeconds,
        });
      }
    }

    if (job.cancelled) return;

    const sha256 = hasher.digestHex();
    this.updateTransfer(fileId, {
      status: 'verifying',
      bytesTransferred: file.size,
      progress: 100,
      sha256,
      speedBytesPerSec: 0,
      etaSeconds: 0,
    });

    this.peer.sendControl({
      type: 'file-complete',
      fileId,
      sha256,
    });
  }

  private waitForBufferDrain(dc: RTCDataChannel, job: OutgoingJob): Promise<void> {
    return new Promise((resolve) => {
      if (dc.bufferedAmount <= LOW_WATER_MARK || dc.readyState !== 'open' || job.cancelled) {
        resolve();
        return;
      }

      const done = () => {
        dc.removeEventListener('bufferedamountlow', done);
        dc.removeEventListener('close', done);
        clearInterval(poll);
        resolve();
      };

      dc.addEventListener('bufferedamountlow', done, { once: true });
      dc.addEventListener('close', done, { once: true });

      const poll = setInterval(() => {
        if (dc.bufferedAmount <= LOW_WATER_MARK || dc.readyState !== 'open' || job.cancelled) {
          done();
        }
      }, 40);
    });
  }

  private async handleIncomingText(
    msg: Extract<ControlMessage, { type: 'text-message' }>,
  ): Promise<void> {
    // Reject unencrypted snippets when receiver has Passphrase Lock enabled
    if (this.passphrase.length > 0 && !msg.encrypted) {
      this.clipboardItems = [
        {
          id: msg.id,
          direction: 'incoming' as const,
          text: '',
          encrypted: false,
          timestamp: msg.timestamp,
          error: 'Blocked unencrypted snippet because Passphrase Lock is enabled.',
        },
        ...this.clipboardItems,
      ].slice(0, MAX_CLIPBOARD_ITEMS);
      this.callbacks.onClipboardChange(this.clipboardItems);
      return;
    }

    let text = msg.text.slice(0, MAX_CLIPBOARD_TEXT_LEN);
    let error: string | undefined;

    if (msg.encrypted) {
      if (!this.passphrase || !msg.ivB64 || !msg.saltB64) {
        text = '';
        error = 'Encrypted snippet — enter the matching passphrase to decrypt.';
      } else {
        try {
          text = (
            await decryptTextSnippet(this.passphrase, msg.text, msg.ivB64, msg.saltB64)
          ).slice(0, MAX_CLIPBOARD_TEXT_LEN);
        } catch {
          text = '';
          error = 'Could not decrypt snippet — passphrase mismatch.';
        }
      }
    }

    this.clipboardItems = [
      {
        id: msg.id,
        direction: 'incoming' as const,
        text,
        encrypted: msg.encrypted,
        timestamp: msg.timestamp,
        error,
      },
      ...this.clipboardItems,
    ].slice(0, MAX_CLIPBOARD_ITEMS);
    this.callbacks.onClipboardChange(this.clipboardItems);
    if (!error) {
      this.callbacks.onEvent?.('clipboard', 'New clipboard snippet');
    }
  }

  private updateTransfer(fileId: string, patch: Partial<TransferItem>): void {
    const existing = this.transfers.get(fileId);
    if (!existing) return;
    this.transfers.set(fileId, { ...existing, ...patch });
    this.emitTransfers();
  }

  private emitTransfers(): void {
    const ordered = Array.from(this.transfers.values()).sort((a, b) => b.createdAt - a.createdAt);
    this.callbacks.onTransfersChange(ordered);
  }
}
