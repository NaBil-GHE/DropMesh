'use client';

import { useEffect, useRef, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clipboard,
  Copy,
  Download,
  Eye,
  FileUp,
  FolderUp,
  HardDriveDownload,
  Loader2,
  Lock,
  Pause,
  Play,
  Send,
  ShieldAlert,
  Trash2,
  Unplug,
  X,
  Zap,
} from 'lucide-react';
import { FilePreviewModal } from './FilePreviewModal';
import { formatBytes, formatEta, formatSpeed, type DeviceInfo } from '@/lib/format';
import type { ClipboardItem, TransferItem } from '@/lib/transferEngine';
import { buildFolderZip, extractDroppedFilesAndFolders } from '@/lib/zipBuilder';

interface TransferWorkspaceProps {
  roomCode: string | null;
  peerDevice: DeviceInfo | null;
  localSupportsFS: boolean;
  passphrase: string;
  onPassphraseChange: (value: string) => void;
  transfers: TransferItem[];
  clipboardItems: ClipboardItem[];
  onSendFiles: (files: File[]) => void;
  onAcceptIncoming: (fileId: string) => void;
  onDeclineIncoming: (fileId: string) => void;
  onClearCompleted: () => void;
  onPause: (fileId: string) => void;
  onResume: (fileId: string) => void;
  onCancel: (fileId: string) => void;
  onStreamToDisk: (fileId: string) => void;
  onSendText: (text: string) => void;
  onDisconnect: () => void;
}

export function TransferWorkspace({
  roomCode,
  peerDevice,
  localSupportsFS,
  passphrase,
  onPassphraseChange,
  transfers,
  clipboardItems,
  onSendFiles,
  onAcceptIncoming,
  onDeclineIncoming,
  onClearCompleted,
  onPause,
  onResume,
  onCancel,
  onStreamToDisk,
  onSendText,
  onDisconnect,
}: TransferWorkspaceProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [windowDragActive, setWindowDragActive] = useState(false);
  const [packingFolder, setPackingFolder] = useState(false);
  const [previewItem, setPreviewItem] = useState<TransferItem | null>(null);
  const [mobileSection, setMobileSection] = useState<'files' | 'clipboard'>('files');
  const [snippetInput, setSnippetInput] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editingPassphrase, setEditingPassphrase] = useState(false);

  // Full-window drag-and-drop overlay so users can drop files/folders anywhere on screen
  useEffect(() => {
    let dragDepth = 0;
    const onDragEnter = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) {
        dragDepth++;
        setWindowDragActive(true);
      }
    };
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
      }
    };
    const onDragLeave = () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setWindowDragActive(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragDepth = 0;
      setWindowDragActive(false);
      if (!e.dataTransfer) return;
      setPackingFolder(true);
      void extractDroppedFilesAndFolders(e.dataTransfer)
        .then((files) => {
          if (files.length > 0) onSendFiles(files);
        })
        .finally(() => setPackingFolder(false));
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [onSendFiles]);

  const completedBytes = transfers
    .filter((t) => t.status === 'completed')
    .reduce((sum, t) => sum + t.size, 0);
  const hasClearable = transfers.some(
    (t) => t.status === 'completed' || t.status === 'cancelled' || t.status === 'error',
  );

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    setPackingFolder(true);
    try {
      const files = await extractDroppedFilesAndFolders(e.dataTransfer);
      if (files.length > 0) {
        onSendFiles(files);
      }
    } finally {
      setPackingFolder(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    if (files.length > 0) {
      onSendFiles(files);
    }
    e.target.value = '';
  };

  const handleFolderChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;
    setPackingFolder(true);
    try {
      const firstRel = (files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || '';
      const folderName = firstRel.split('/')[0] || 'folder';
      const entries = files.map((file) => ({
        path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
        file,
      }));
      const zipFile = await buildFolderZip(folderName, entries);
      onSendFiles([zipFile]);
    } finally {
      setPackingFolder(false);
    }
  };

  const handleSnippetSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!snippetInput.trim()) return;
    onSendText(snippetInput);
    setSnippetInput('');
  };

  const handleCopySnippet = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1600);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="space-y-5">
      {/* Active Session Bar */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 sm:px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          {roomCode && (
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-[var(--ink-muted)]">Room</span>
              <span className="font-mono-num font-semibold text-[var(--ink-primary)]">
                {roomCode}
              </span>
            </div>
          )}
          {peerDevice && (
            <span className="text-xs px-2 py-0.5 rounded bg-[var(--bg-well)] border border-[var(--border-subtle)] text-[var(--ink-secondary)]">
              Peer: {peerDevice.os} · {peerDevice.browser}
            </span>
          )}
          <button
            type="button"
            onClick={() => setEditingPassphrase((v) => !v)}
            className={`text-xs px-2.5 py-1 rounded border flex items-center gap-1.5 transition-colors cursor-pointer ${
              passphrase.trim()
                ? 'border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-well)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
            }`}
          >
            <Lock className="w-3 h-3" />
            {passphrase.trim() ? 'Passphrase Lock On' : 'Add Passphrase Lock'}
          </button>
        </div>

        <button
          type="button"
          onClick={onDisconnect}
          className="px-3 py-1.5 rounded-md border border-[var(--border-subtle)] hover:border-[var(--danger)]/50 hover:text-[var(--danger)] text-xs font-medium text-[var(--ink-secondary)] flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          <Unplug className="w-3.5 h-3.5" />
          Disconnect
        </button>
      </div>

      {editingPassphrase && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
          <label htmlFor="session-passphrase-input" className="sr-only">
            Shared AES-256-GCM passphrase
          </label>
          <input
            id="session-passphrase-input"
            type="password"
            value={passphrase}
            onChange={(e) => onPassphraseChange(e.target.value)}
            placeholder="Shared AES-256-GCM passphrase (must match peer)"
            className="flex-1 px-3 py-2 rounded-lg bg-[var(--bg-well)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-base sm:text-sm text-[var(--ink-primary)]"
          />
          <button
            type="button"
            onClick={() => setEditingPassphrase(false)}
            className="px-3.5 py-2 rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] text-xs font-semibold cursor-pointer"
          >
            Done
          </button>
        </div>
      )}

      {/* Mobile Files / Clipboard Switcher */}
      <div className="grid grid-cols-2 p-1 rounded-lg bg-[var(--bg-well)] border border-[var(--border-subtle)] lg:hidden">
        <button
          type="button"
          onClick={() => setMobileSection('files')}
          className={`py-2 px-3 rounded-md text-sm font-medium flex items-center justify-center gap-2 cursor-pointer ${
            mobileSection === 'files'
              ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] border border-[var(--border-subtle)]'
              : 'text-[var(--ink-secondary)]'
          }`}
        >
          <FileUp className="w-4 h-4" />
          Files ({transfers.length})
        </button>
        <button
          type="button"
          onClick={() => setMobileSection('clipboard')}
          className={`py-2 px-3 rounded-md text-sm font-medium flex items-center justify-center gap-2 cursor-pointer ${
            mobileSection === 'clipboard'
              ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] border border-[var(--border-subtle)]'
              : 'text-[var(--ink-secondary)]'
          }`}
        >
          <Clipboard className="w-4 h-4" />
          Clipboard ({clipboardItems.length})
        </button>
      </div>

      {/* Main Split Workspace: Files (left 2/3) + Instant Clipboard (right 1/3) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* FILES COLUMN */}
        <div
          className={`lg:col-span-8 space-y-4 ${
            mobileSection !== 'files' ? 'hidden lg:block' : 'block'
          }`}
        >
          {/* Dropzone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => void handleDrop(e)}
            className={`rounded-xl border-2 border-dashed p-7 sm:p-8 text-center transition-colors ${
              isDragging
                ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                : 'border-[var(--border-strong)] bg-[var(--bg-surface)] hover:border-[var(--accent)]/70'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              onChange={handleFileChange}
              data-testid="file-input"
              className="hidden"
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              webkitdirectory=""
              onChange={(e) => void handleFolderChange(e)}
              data-testid="folder-input"
              className="hidden"
            />
            <div className="w-11 h-11 rounded-lg bg-[var(--accent-soft)] text-[var(--accent)] flex items-center justify-center mx-auto">
              {packingFolder ? (
                <Loader2 className="w-5 h-5 animate-spin motion-reduce:animate-none" />
              ) : (
                <FileUp className="w-5 h-5" />
              )}
            </div>
            <p className="mt-3 text-base font-medium text-[var(--ink-primary)]">
              {packingFolder ? 'Packing folder into ZIP archive...' : 'Drop files or folders here'}
            </p>
            <p className="mt-1 text-xs text-[var(--ink-secondary)]">
              Large files stream across parallel lanes; folders zip automatically with SHA-256 verification.
            </p>
            <div className="mt-4 flex items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="px-3.5 py-1.5 rounded-md bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] text-xs font-semibold cursor-pointer"
              >
                Select Files
              </button>
              <button
                type="button"
                onClick={() => folderInputRef.current?.click()}
                data-testid="select-folder-btn"
                className="px-3.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-well)] hover:border-[var(--accent)] text-[var(--ink-primary)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <FolderUp className="w-3.5 h-3.5" />
                Select Folder
              </button>
            </div>
          </div>

          {/* Transfer Queue */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <h3 className="text-sm font-semibold text-[var(--ink-primary)]">Transfers</h3>
                <span className="font-mono-num text-xs text-[var(--ink-muted)]">
                  {transfers.length} {transfers.length === 1 ? 'item' : 'items'}
                  {completedBytes > 0 ? ` · ${formatBytes(completedBytes)} verified` : ''}
                </span>
              </div>
              {hasClearable && (
                <button
                  type="button"
                  onClick={onClearCompleted}
                  data-testid="clear-completed-btn"
                  className="text-xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] inline-flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear completed
                </button>
              )}
            </div>

            {transfers.length === 0 ? (
              <div className="px-4 py-10 text-center text-sm text-[var(--ink-muted)]">
                No files queued yet. Drop files above or wait for your peer to send.
              </div>
            ) : (
              <ul className="divide-y divide-[var(--border-subtle)]" data-testid="transfer-list">
                {transfers.map((item) => {
                  const isActive =
                    item.status === 'transferring' ||
                    item.status === 'paused' ||
                    item.status === 'queued';
                  const remainingBytes = Math.max(0, item.size - item.bytesTransferred);

                  return (
                    <li
                      key={item.id}
                      data-testid={`transfer-item-${item.direction}`}
                      className="p-4 space-y-2.5"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-2.5 min-w-0">
                          <div
                            className={`w-7 h-7 rounded-md flex items-center justify-center shrink-0 mt-0.5 ${
                              item.direction === 'outgoing'
                                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                : 'bg-[var(--bg-well)] text-[var(--ink-primary)] border border-[var(--border-subtle)]'
                            }`}
                          >
                            {item.direction === 'outgoing' ? (
                              <ArrowUpRight className="w-4 h-4" />
                            ) : (
                              <ArrowDownLeft className="w-4 h-4" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <p
                              className="text-sm font-medium text-[var(--ink-primary)] truncate"
                              title={item.name}
                            >
                              {item.name}
                            </p>
                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-[var(--ink-secondary)] mt-0.5 font-mono-num">
                              <span>
                                {formatBytes(item.bytesTransferred)} / {formatBytes(item.size)}
                              </span>
                              {item.status === 'transferring' && (
                                <>
                                  <span>{formatSpeed(item.speedBytesPerSec)}</span>
                                  <span>ETA {formatEta(remainingBytes, item.speedBytesPerSec)}</span>
                                </>
                              )}
                              {item.status === 'pending' && item.direction === 'incoming' && (
                                <span className="text-[var(--accent)]">Awaiting your approval</span>
                              )}
                              {item.status === 'pending' && item.direction === 'outgoing' && (
                                <span className="text-[var(--warn)]">Waiting for peer to accept...</span>
                              )}
                              {item.status === 'paused' && (
                                <span className="text-[var(--warn)]">Paused</span>
                              )}
                              {item.status === 'verifying' && (
                                <span className="text-[var(--accent)]">Verifying SHA-256...</span>
                              )}
                              {item.status === 'cancelled' && (
                                <span className="text-[var(--ink-muted)]">Cancelled</span>
                              )}
                              {item.encrypted && (
                                <span className="inline-flex items-center gap-1 text-[var(--accent)]">
                                  <Lock className="w-3 h-3" />
                                  AES-GCM
                                </span>
                              )}
                              {item.lanesUsed > 1 && item.status === 'transferring' && (
                                <span className="inline-flex items-center gap-1 text-[var(--accent)]">
                                  <Zap className="w-3 h-3" />
                                  {item.lanesUsed} lanes
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Controls & Status Badges */}
                        <div className="flex items-center gap-1.5 shrink-0">
                          {item.direction === 'incoming' && item.status === 'pending' && (
                            <>
                              <button
                                type="button"
                                onClick={() => onAcceptIncoming(item.id)}
                                data-testid="accept-transfer-btn"
                                className="px-2.5 py-1 rounded-md bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] text-xs font-semibold cursor-pointer"
                              >
                                Accept
                              </button>
                              <button
                                type="button"
                                onClick={() => onDeclineIncoming(item.id)}
                                data-testid="decline-transfer-btn"
                                className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] hover:border-[var(--danger)]/50 text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--danger)] cursor-pointer"
                              >
                                Decline
                              </button>
                            </>
                          )}

                          {item.direction === 'incoming' &&
                            localSupportsFS &&
                            item.status === 'transferring' &&
                            !item.savedToDisk && (
                              <button
                                type="button"
                                onClick={() => onStreamToDisk(item.id)}
                                title="Stream directly to disk (File System Access API)"
                                className="p-1.5 rounded-md border border-[var(--border-subtle)] hover:border-[var(--accent)] text-[var(--ink-secondary)] hover:text-[var(--accent)] cursor-pointer"
                              >
                                <HardDriveDownload className="w-3.5 h-3.5" />
                              </button>
                            )}

                          {item.status === 'transferring' && (
                            <button
                              type="button"
                              onClick={() => onPause(item.id)}
                              aria-label="Pause transfer"
                              className="p-1.5 rounded-md border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                            >
                              <Pause className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {item.status === 'paused' && (
                            <button
                              type="button"
                              onClick={() => onResume(item.id)}
                              aria-label="Resume transfer"
                              className="p-1.5 rounded-md border border-[var(--accent)]/50 bg-[var(--accent-soft)] text-[var(--accent)] cursor-pointer"
                            >
                              <Play className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {isActive && (
                            <button
                              type="button"
                              onClick={() => onCancel(item.id)}
                              aria-label="Cancel transfer"
                              className="p-1.5 rounded-md border border-[var(--border-subtle)] hover:border-[var(--danger)]/50 text-[var(--ink-secondary)] hover:text-[var(--danger)] cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {item.status === 'completed' && item.verified && (
                            <span
                              data-testid="sha256-verified-badge"
                              title={item.sha256 ? `SHA-256: ${item.sha256}` : 'SHA-256 verified'}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--ok-soft)] text-[var(--ok)] text-xs font-medium"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Verified
                            </span>
                          )}

                          {item.status === 'completed' && item.previewKind && (
                            <button
                              type="button"
                              onClick={() => setPreviewItem(item)}
                              data-testid="preview-file-btn"
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-well)] hover:border-[var(--accent)] text-xs font-medium text-[var(--ink-primary)] cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              Preview
                            </button>
                          )}

                          {item.status === 'completed' && item.downloadUrl && (
                            <a
                              href={item.downloadUrl}
                              download={item.name}
                              data-testid="save-file-btn"
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-well)] hover:border-[var(--accent)] text-xs font-medium text-[var(--ink-primary)]"
                            >
                              <Download className="w-3.5 h-3.5" />
                              Save
                            </a>
                          )}
                        </div>
                      </div>

                      {/* Progress Bar */}
                      {(isActive || item.status === 'verifying' || item.status === 'completed') && (
                        <div className="flex items-center gap-3">
                          <div className="flex-1 h-1.5 rounded-full bg-[var(--bg-well)] overflow-hidden">
                            <div
                              className={`h-full w-full origin-left transition-transform duration-150 motion-reduce:transition-none ${
                                item.status === 'completed'
                                  ? 'bg-[var(--ok)]'
                                  : item.status === 'paused'
                                    ? 'bg-[var(--warn)]'
                                    : 'bg-[var(--accent)]'
                              }`}
                              style={{
                                transform: `scaleX(${Math.min(1, Math.max(0, item.progress / 100))})`,
                              }}
                            />
                          </div>
                          <span className="font-mono-num text-xs text-[var(--ink-secondary)] w-11 text-right">
                            {Math.round(item.progress)}%
                          </span>
                        </div>
                      )}

                      {/* SHA-256 Digest or Error */}
                      {item.status === 'completed' && item.sha256 && (
                        <p className="font-mono-num text-[11px] text-[var(--ink-muted)] truncate">
                          SHA-256 {item.sha256}
                        </p>
                      )}

                      {item.status === 'error' && item.error && (
                        <div className="flex items-center gap-1.5 text-xs text-[var(--danger)]">
                          <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                          <span>{item.error}</span>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        {/* CLIPBOARD / TEXT SNIPPETS COLUMN */}
        <aside
          className={`lg:col-span-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-col overflow-hidden ${
            mobileSection !== 'clipboard' ? 'hidden lg:flex' : 'flex'
          }`}
        >
          <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Clipboard className="w-4 h-4 text-[var(--accent)]" />
              <h3 className="text-sm font-semibold text-[var(--ink-primary)]">Clipboard</h3>
            </div>
            <span className="text-xs text-[var(--ink-muted)]">P2P text & links</span>
          </div>

          <form
            onSubmit={handleSnippetSubmit}
            className="p-3.5 border-b border-[var(--border-subtle)] space-y-2.5"
          >
            <label htmlFor="clipboard-snippet-input" className="sr-only">
              Encrypted clipboard snippet to send to peer
            </label>
            <textarea
              id="clipboard-snippet-input"
              value={snippetInput}
              onChange={(e) => setSnippetInput(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  if (snippetInput.trim()) {
                    onSendText(snippetInput);
                    setSnippetInput('');
                  }
                }
              }}
              placeholder="Paste a link, command, or note to send directly..."
              rows={3}
              data-testid="clipboard-input"
              className="w-full px-3 py-2 rounded-lg bg-[var(--bg-well)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-base sm:text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] resize-none"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-[var(--ink-muted)]">Ctrl+Enter to send</span>
              <button
                type="submit"
                disabled={!snippetInput.trim()}
                data-testid="clipboard-send-btn"
                className="px-3 py-1.5 rounded-md bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-40 text-[var(--accent-ink)] text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                Send
              </button>
            </div>
          </form>

          <div className="divide-y divide-[var(--border-subtle)] max-h-[380px] overflow-y-auto">
            {clipboardItems.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-[var(--ink-muted)]">
                Shared links and text snippets appear here instantly.
              </div>
            ) : (
              clipboardItems.map((clip) => (
                <div
                  key={clip.id}
                  data-testid={`clipboard-item-${clip.direction}`}
                  className="p-3.5 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--ink-muted)] flex items-center gap-1">
                      {clip.direction === 'outgoing' ? 'Sent' : 'Received'}
                      {clip.encrypted && <Lock className="w-3 h-3 text-[var(--accent)]" />}
                    </span>
                    {!clip.error && (
                      <button
                        type="button"
                        onClick={() => void handleCopySnippet(clip.id, clip.text)}
                        className="text-xs text-[var(--ink-secondary)] hover:text-[var(--accent)] flex items-center gap-1 cursor-pointer"
                      >
                        {copiedId === clip.id ? (
                          <>
                            <Check className="w-3 h-3 text-[var(--ok)]" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            Copy
                          </>
                        )}
                      </button>
                    )}
                  </div>
                  {clip.error ? (
                    <p className="text-xs text-[var(--danger)]">{clip.error}</p>
                  ) : (
                    <p className="text-sm text-[var(--ink-primary)] whitespace-pre-wrap break-words font-mono-num text-[13px] bg-[var(--bg-well)] rounded-md p-2.5 border border-[var(--border-subtle)]">
                      {clip.text}
                    </p>
                  )}
                </div>
              ))
            )}
          </div>
        </aside>
      </div>

      {windowDragActive && (
        <div className="fixed inset-0 z-40 bg-[var(--bg-canvas)]/85 backdrop-blur-sm border-4 border-dashed border-[var(--accent)] m-3 rounded-2xl flex flex-col items-center justify-center pointer-events-none">
          <FileUp className="w-12 h-12 text-[var(--accent)]" />
          <p className="mt-3 text-lg font-semibold text-[var(--ink-primary)]">
            Drop files or folders anywhere to send
          </p>
          <p className="mt-1 text-xs text-[var(--ink-secondary)]">
            Folders are automatically zipped on the fly
          </p>
        </div>
      )}

      {previewItem && (
        <FilePreviewModal item={previewItem} onClose={() => setPreviewItem(null)} />
      )}
    </div>
  );
}
