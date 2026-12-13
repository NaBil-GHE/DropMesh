import {
  decryptBytes,
  decryptTextSnippet,
  deriveAesKey,
  encryptBytes,
  encryptTextSnippet,
  fromBase64,
  generateSalt,
  toBase64,
} from './crypto';
import {
  CHUNK_SIZE,
  HIGH_WATER_MARK,
  LOW_WATER_MARK,
  decodeChunkFrame,
  encodeChunkFrame,
  generateFileId,
  type ControlMessage,
} from './protocol';
import { Sha256Hasher } from './sha256';
import type { DropMeshPeer } from './webrtc';

export type TransferStatus =
  | 'queued'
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
  savedToDisk: boolean;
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
  paused: boolean;
  cancelled: boolean;
  resumeResolvers: Array<() => void>;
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
}

export class TransferEngine {
  private transfers = new Map<string, TransferItem>();
  private outgoingJobs = new Map<string, OutgoingJob>();
  private outgoingQueue: string[] = [];
  private isProcessingOutgoing = false;
  private incomingStates = new Map<string, IncomingState>();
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
        name: file.name,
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
        savedToDisk: false,
        createdAt: Date.now(),
      };
      this.transfers.set(fileId, item);
      this.outgoingJobs.set(fileId, {
        fileId,
        file,
        paused: false,
        cancelled: false,
        resumeResolvers: [],
      });
      this.outgoingQueue.push(fileId);
    }

    this.emitTransfers();
    void this.processOutgoingQueue();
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
  }

  cancelTransfer(fileId: string): void {
    const item = this.transfers.get(fileId);
    if (!item || item.status === 'completed' || item.status === 'cancelled') return;

    if (item.direction === 'outgoing') {
      const job = this.outgoingJobs.get(fileId);
      if (job) {
        job.cancelled = true;
        job.paused = false;
        const resolvers = job.resumeResolvers.splice(0);
        for (const resolve of resolvers) resolve();
      }
    } else {
      const inc = this.incomingStates.get(fileId);
      if (inc) {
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
   */
  async attachDiskStream(fileId: string): Promise<boolean> {
    const inc = this.incomingStates.get(fileId);
    if (!inc || inc.writableStream) return false;
    const picker = (window as FilePickerWindow).showSaveFilePicker;
    if (!picker) return false;

    try {
      const handle = await picker({ suggestedName: inc.name });
      const writable = await handle.createWritable();
      // Flush any chunks already buffered before stream was attached
      for (const chunk of inc.chunks) {
        await writable.write(chunk as unknown as BufferSource);
      }
      inc.chunks = [];
      inc.writableStream = writable;
      return true;
    } catch {
      return false;
    }
  }

  async sendText(text: string): Promise<void> {
    const trimmed = text.trim();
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
      { id, direction: 'outgoing', text: trimmed, encrypted, timestamp },
      ...this.clipboardItems,
    ];
    this.callbacks.onClipboardChange(this.clipboardItems);
  }

  handleControlMessage(msg: ControlMessage): void {
    switch (msg.type) {
      case 'file-offer': {
        const encrypted = msg.encrypted;
        let aesKeyPromise: Promise<CryptoKey> | null = null;
        if (encrypted) {
          if (!this.passphrase || !msg.saltB64) {
            this.transfers.set(msg.fileId, {
              id: msg.fileId,
              direction: 'incoming',
              name: msg.name,
              size: msg.size,
              mimeType: msg.mimeType,
              status: 'error',
              bytesTransferred: 0,
              progress: 0,
              speedBytesPerSec: 0,
              etaSeconds: null,
              encrypted: true,
              sha256: null,
              verified: false,
              error: 'Sender enabled Passphrase Lock. Enter the matching passphrase to decrypt.',
              downloadUrl: null,
              savedToDisk: false,
              createdAt: Date.now(),
            });
            this.emitTransfers();
            this.peer.sendControl({
              type: 'file-cancel',
              fileId: msg.fileId,
              reason: 'Missing passphrase on receiver',
            });
            return;
          }
          aesKeyPromise = deriveAesKey(this.passphrase, fromBase64(msg.saltB64));
        }

        const item: TransferItem = {
          id: msg.fileId,
          direction: 'incoming',
          name: msg.name,
          size: msg.size,
          mimeType: msg.mimeType || 'application/octet-stream',
          status: 'transferring',
          bytesTransferred: 0,
          progress: 0,
          speedBytesPerSec: 0,
          etaSeconds: null,
          encrypted,
          sha256: null,
          verified: null,
          error: null,
          downloadUrl: null,
          savedToDisk: false,
          createdAt: Date.now(),
        };
        this.transfers.set(msg.fileId, item);
        this.incomingStates.set(msg.fileId, {
          fileId: msg.fileId,
          name: msg.name,
          size: msg.size,
          mimeType: item.mimeType,
          totalChunks: msg.totalChunks,
          encrypted,
          aesKeyPromise,
          hasher: new Sha256Hasher(),
          chunks: [],
          writableStream: null,
          bytesReceived: 0,
          chunksReceived: 0,
          lastTickTime: performance.now(),
          lastTickBytes: 0,
          emaSpeed: 0,
          cancelled: false,
          processingChain: Promise.resolve(),
        });
        this.emitTransfers();
        this.peer.sendControl({ type: 'file-accept', fileId: msg.fileId });
        break;
      }

      case 'file-pause': {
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
        const job = this.outgoingJobs.get(msg.fileId);
        if (job) {
          job.cancelled = true;
          job.paused = false;
          const resolvers = job.resumeResolvers.splice(0);
          for (const resolve of resolvers) resolve();
        }
        const inc = this.incomingStates.get(msg.fileId);
        if (inc) {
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
        this.updateTransfer(msg.fileId, {
          status: msg.verified ? 'completed' : 'error',
          verified: msg.verified,
          progress: msg.verified ? 100 : this.transfers.get(msg.fileId)?.progress ?? 0,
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

      case 'file-accept':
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
        let plainBytes = decoded.payload;
        if (decoded.encrypted) {
          if (!inc.aesKeyPromise || !decoded.iv) {
            throw new Error('Encrypted chunk received without key or IV.');
          }
          const key = await inc.aesKeyPromise;
          plainBytes = await decryptBytes(key, decoded.iv, decoded.payload);
        }

        inc.hasher.update(plainBytes);
        if (inc.writableStream) {
          await inc.writableStream.write(plainBytes as unknown as BufferSource);
        } else {
          inc.chunks.push(plainBytes);
        }

        inc.bytesReceived += plainBytes.byteLength;
        inc.chunksReceived += 1;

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
      const resolvers = job.resumeResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    }
    this.outgoingQueue = [];

    for (const [id, inc] of this.incomingStates.entries()) {
      inc.cancelled = true;
      void inc.writableStream?.abort().catch(() => {});
      this.incomingStates.delete(id);
    }

    for (const [id, item] of this.transfers.entries()) {
      if (
        item.status === 'queued' ||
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

  reset(): void {
    this.abortAllInProgress('Session reset');
    for (const item of this.transfers.values()) {
      if (item.downloadUrl) {
        URL.revokeObjectURL(item.downloadUrl);
      }
    }
    this.transfers.clear();
    this.outgoingJobs.clear();
    this.incomingStates.clear();
    this.clipboardItems = [];
    this.emitTransfers();
    this.callbacks.onClipboardChange([]);
  }

  private async finalizeIncomingFile(inc: IncomingState, expectedSha256: string): Promise<void> {
    if (inc.cancelled) return;
    this.updateTransfer(inc.fileId, { status: 'verifying', progress: 100 });

    const actualSha256 = inc.hasher.digestHex();
    const verified = actualSha256 === expectedSha256;

    if (!verified) {
      void inc.writableStream?.abort().catch(() => {});
      this.incomingStates.delete(inc.fileId);
      this.updateTransfer(inc.fileId, {
        status: 'error',
        sha256: actualSha256,
        verified: false,
        speedBytesPerSec: 0,
        etaSeconds: null,
        error: 'SHA-256 checksum mismatch. The file may have been corrupted in transit.',
      });
      this.peer.sendControl({
        type: 'file-verified',
        fileId: inc.fileId,
        verified: false,
        reason: 'SHA-256 mismatch',
      });
      return;
    }

    let downloadUrl: string | null = null;
    let savedToDisk = false;

    if (inc.writableStream) {
      await inc.writableStream.close();
      savedToDisk = true;
    } else {
      const blob = new Blob(inc.chunks as unknown as BlobPart[], { type: inc.mimeType });
      downloadUrl = URL.createObjectURL(blob);
      this.triggerDownload(downloadUrl, inc.name);
    }

    this.incomingStates.delete(inc.fileId);
    this.updateTransfer(inc.fileId, {
      status: 'completed',
      bytesTransferred: inc.size,
      progress: 100,
      speedBytesPerSec: 0,
      etaSeconds: 0,
      sha256: actualSha256,
      verified: true,
      downloadUrl,
      savedToDisk,
    });

    this.peer.sendControl({
      type: 'file-verified',
      fileId: inc.fileId,
      verified: true,
    });
  }

  private triggerDownload(url: string, filename: string): void {
    if (typeof document === 'undefined') return;
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    setTimeout(() => anchor.remove(), 200);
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
    this.updateTransfer(fileId, { status: 'transferring', encrypted });

    this.peer.sendControl({
      type: 'file-offer',
      fileId,
      name: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      totalChunks,
      chunkSize: CHUNK_SIZE,
      encrypted,
      saltB64,
    });

    const hasher = new Sha256Hasher();
    let offset = 0;
    let chunkIndex = 0;
    let lastTickTime = performance.now();
    let lastTickBytes = 0;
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

      if (dc.readyState !== 'open') {
        this.updateTransfer(fileId, {
          status: 'error',
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: 'Peer disconnected mid-transfer.',
        });
        return;
      }

      if (dc.bufferedAmount > HIGH_WATER_MARK) {
        await this.waitForBufferDrain(dc, job);
        if (job.cancelled) return;
      }

      const end = Math.min(offset + CHUNK_SIZE, file.size);
      const sliceBuffer = await file.slice(offset, end).arrayBuffer();
      const plainBytes = new Uint8Array(sliceBuffer);
      hasher.update(plainBytes);

      let frame: ArrayBuffer;
      if (aesKey) {
        const { iv, ciphertext } = await encryptBytes(aesKey, plainBytes);
        frame = encodeChunkFrame({ fileId, chunkIndex, payload: ciphertext, iv });
      } else {
        frame = encodeChunkFrame({ fileId, chunkIndex, payload: plainBytes });
      }

      if (dc.readyState !== 'open') {
        this.updateTransfer(fileId, {
          status: 'error',
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: 'Peer disconnected mid-transfer.',
        });
        return;
      }

      dc.send(frame);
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

      // Fallback guard in case a browser misses bufferedamountlow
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
    let text = msg.text;
    let error: string | undefined;

    if (msg.encrypted) {
      if (!this.passphrase || !msg.ivB64 || !msg.saltB64) {
        text = '';
        error = 'Encrypted snippet — enter the matching passphrase to decrypt.';
      } else {
        try {
          text = await decryptTextSnippet(this.passphrase, msg.text, msg.ivB64, msg.saltB64);
        } catch {
          text = '';
          error = 'Could not decrypt snippet — passphrase mismatch.';
        }
      }
    }

    this.clipboardItems = [
      {
        id: msg.id,
        direction: 'incoming',
        text,
        encrypted: msg.encrypted,
        timestamp: msg.timestamp,
        error,
      },
      ...this.clipboardItems,
    ];
    this.callbacks.onClipboardChange(this.clipboardItems);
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
