'use client';

import {
  Bell,
  BellOff,
  Laptop,
  Lock,
  Moon,
  Radio,
  ShieldCheck,
  Smartphone,
  Sun,
  Tablet,
  Wifi,
} from 'lucide-react';
import type { DeviceInfo } from '@/lib/format';
import type { EmojiSas } from '@/lib/sas';
import type { ConnectionStage, TransportMode } from '@/lib/webrtc';

interface HeaderProps {
  stage: ConnectionStage;
  transportMode: TransportMode;
  peerDevice: DeviceInfo | null;
  sas: EmojiSas | null;
  passphraseActive: boolean;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  alertsEnabled: boolean;
  onToggleAlerts: () => void;
}

export function Header({
  stage,
  transportMode,
  peerDevice,
  sas,
  passphraseActive,
  theme,
  onToggleTheme,
  alertsEnabled,
  onToggleAlerts,
}: HeaderProps) {
  const statusConfig = (() => {
    switch (stage) {
      case 'waiting':
        return {
          label: 'Waiting for peer',
          dotClass: 'bg-[var(--warn)] motion-safe:animate-pulse',
          pillClass: 'border-[var(--warn)]/35 bg-[var(--warn-soft)] text-[var(--warn)]',
        };
      case 'connecting':
        return {
          label: 'Connecting (ICE/DTLS)',
          dotClass: 'bg-[var(--warn)] motion-safe:animate-pulse',
          pillClass: 'border-[var(--warn)]/35 bg-[var(--warn-soft)] text-[var(--warn)]',
        };
      case 'connected': {
        const modeText =
          transportMode === 'relay'
            ? 'Relay'
            : transportMode === 'direct'
              ? 'Direct P2P'
              : 'P2P';
        return {
          label: `Connected (${modeText})`,
          dotClass: 'bg-[var(--ok)]',
          pillClass: 'border-[var(--ok)]/35 bg-[var(--ok-soft)] text-[var(--ok)]',
        };
      }
      case 'disconnected':
        return {
          label: 'Disconnected',
          dotClass: 'bg-[var(--danger)]',
          pillClass: 'border-[var(--danger)]/35 bg-[var(--danger-soft)] text-[var(--danger)]',
        };
      case 'error':
        return {
          label: 'Connection error',
          dotClass: 'bg-[var(--danger)]',
          pillClass: 'border-[var(--danger)]/35 bg-[var(--danger-soft)] text-[var(--danger)]',
        };
      default:
        return {
          label: 'Ready',
          dotClass: 'bg-[var(--ink-muted)]',
          pillClass: 'border-[var(--border-subtle)] bg-[var(--bg-well)] text-[var(--ink-secondary)]',
        };
    }
  })();

  const PeerIcon =
    peerDevice?.deviceType === 'mobile'
      ? Smartphone
      : peerDevice?.deviceType === 'tablet'
        ? Tablet
        : Laptop;

  return (
    <header className="w-full border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 backdrop-blur-md sticky top-0 z-30">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-[var(--accent-soft)] border border-[var(--accent)]/30 flex items-center justify-center shrink-0">
            <Radio className="w-4 h-4 text-[var(--accent)]" />
          </div>
          <div className="flex items-baseline gap-2.5 min-w-0">
            <span className="text-lg font-semibold tracking-tight text-[var(--ink-primary)]">
              DropMesh
            </span>
            <span className="hidden sm:inline text-xs text-[var(--ink-muted)] truncate">
              Direct WebRTC file conduit
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 sm:gap-2.5">
          {stage === 'connected' && peerDevice && (
            <div
              className="hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-well)] text-xs text-[var(--ink-secondary)]"
              title={`Connected peer: ${peerDevice.os} · ${peerDevice.browser}`}
            >
              <PeerIcon className="w-3.5 h-3.5 text-[var(--accent)]" />
              <span>
                {peerDevice.os} · {peerDevice.browser}
              </span>
            </div>
          )}

          {stage === 'connected' && sas && (
            <div
              data-testid="emoji-sas-badge"
              className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-well)] text-xs text-[var(--ink-primary)]"
              title={`DTLS fingerprint verification (${sas.shortHex}) — confirm both devices show the exact same 4 emojis`}
            >
              <span className="tracking-widest" aria-label="Verification emojis">
                {sas.emojis.join('')}
              </span>
            </div>
          )}

          {stage === 'connected' && (
            <div
              className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-well)] text-xs text-[var(--ink-secondary)]"
              title={
                passphraseActive
                  ? 'DTLS transport + AES-256-GCM passphrase encryption active'
                  : 'WebRTC DTLS-SCTP end-to-end encryption active'
              }
            >
              {passphraseActive ? (
                <>
                  <Lock className="w-3.5 h-3.5 text-[var(--accent)]" />
                  <span>AES-256-GCM</span>
                </>
              ) : (
                <>
                  <ShieldCheck className="w-3.5 h-3.5 text-[var(--ok)]" />
                  <span>DTLS E2EE</span>
                </>
              )}
            </div>
          )}

          <div
            className={`flex items-center gap-2 px-2.5 py-1 rounded-md border text-xs font-medium ${statusConfig.pillClass}`}
            data-testid="connection-status"
          >
            <span className={`w-2 h-2 rounded-full shrink-0 ${statusConfig.dotClass}`} />
            <span className="truncate max-w-[160px] sm:max-w-none">{statusConfig.label}</span>
            {stage === 'connected' && transportMode === 'direct' && (
              <Wifi className="w-3 h-3 hidden sm:inline" />
            )}
          </div>

          <button
            type="button"
            onClick={onToggleAlerts}
            aria-label={alertsEnabled ? 'Mute sound and notifications' : 'Enable sound and notifications'}
            title={alertsEnabled ? 'Alerts on (sound + background notifications)' : 'Alerts muted'}
            className={`w-9 h-9 rounded-md border flex items-center justify-center transition-colors cursor-pointer ${
              alertsEnabled
                ? 'border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-well)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
            }`}
          >
            {alertsEnabled ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            className="w-9 h-9 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-well)] hover:border-[var(--border-strong)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] flex items-center justify-center transition-colors cursor-pointer"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </div>
    </header>
  );
}
