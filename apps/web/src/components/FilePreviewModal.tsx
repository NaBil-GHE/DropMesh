'use client';

import { Download, X } from 'lucide-react';
import { formatBytes } from '@/lib/format';
import type { TransferItem } from '@/lib/transferEngine';

interface FilePreviewModalProps {
  item: TransferItem;
  onClose: () => void;
}

export function FilePreviewModal({ item, onClose }: FilePreviewModalProps) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${item.name}`}
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[85vh] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-[var(--ink-primary)] truncate">{item.name}</p>
            <p className="text-xs font-mono-num text-[var(--ink-muted)]">
              {formatBytes(item.size)} · SHA-256 verified
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {item.downloadUrl && (
              <a
                href={item.downloadUrl}
                download={item.name}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] text-xs font-semibold"
              >
                <Download className="w-3.5 h-3.5" />
                Save
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className="p-1.5 rounded-md border border-[var(--border-subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-auto p-4 bg-[var(--bg-canvas)] flex items-center justify-center">
          {item.previewKind === 'image' && item.previewUrl && (
            <img
              src={item.previewUrl}
              alt={item.name}
              className="max-w-full max-h-[68vh] object-contain rounded-lg border border-[var(--border-subtle)]"
            />
          )}
          {item.previewKind === 'text' && item.previewText !== null && (
            <pre className="w-full max-h-[68vh] overflow-auto p-4 rounded-lg bg-[var(--bg-well)] border border-[var(--border-subtle)] text-xs font-mono-num text-[var(--ink-primary)] whitespace-pre-wrap break-words">
              {item.previewText}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
