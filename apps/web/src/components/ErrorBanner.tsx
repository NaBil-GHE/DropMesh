'use client';

import { AlertTriangle, X } from 'lucide-react';
import type { ConnectionError } from '@/lib/webrtc';

interface ErrorBannerProps {
  error: ConnectionError;
  onDismiss: () => void;
}

export function ErrorBanner({ error, onDismiss }: ErrorBannerProps) {
  return (
    <div
      role="alert"
      className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-soft)] p-4 flex items-start justify-between gap-3"
    >
      <div className="flex items-start gap-3 min-w-0">
        <AlertTriangle className="w-5 h-5 text-[var(--danger)] shrink-0 mt-0.5" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-[var(--ink-primary)]">{error.title}</p>
          <p className="text-sm text-[var(--ink-secondary)] mt-0.5">{error.message}</p>
          {error.hint && (
            <p className="text-xs text-[var(--ink-secondary)] mt-2 pt-2 border-t border-[var(--danger)]/20">
              {error.hint}
            </p>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss error"
        className="text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] p-1 rounded transition-colors cursor-pointer"
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}
