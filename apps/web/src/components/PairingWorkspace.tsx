'use client';

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Camera,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  QrCode as QrIcon,
  X,
} from 'lucide-react';
import { QrScannerModal } from './QrScannerModal';
import { formatRoomCodeInput, normalizeRoomCode } from '@/lib/format';
import { generateStrongPassphrase, parsePairingPayload } from '@/lib/sas';
import type { ConnectionStage } from '@/lib/webrtc';

interface PairingWorkspaceProps {
  stage: ConnectionStage;
  roomCode: string | null;
  initialJoinCode: string;
  passphrase: string;
  onPassphraseChange: (value: string) => void;
  onCreateRoom: () => void;
  onJoinRoom: (roomCode: string) => void;
  onCancelRoom: () => void;
}

export function PairingWorkspace({
  stage,
  roomCode,
  initialJoinCode,
  passphrase,
  onPassphraseChange,
  onCreateRoom,
  onJoinRoom,
  onCancelRoom,
}: PairingWorkspaceProps) {
  const [mobileTab, setMobileTab] = useState<'send' | 'receive'>(
    initialJoinCode ? 'receive' : 'send',
  );
  const [joinInput, setJoinInput] = useState(initialJoinCode);
  const [joinValidationError, setJoinValidationError] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [showPassphrasePanel, setShowPassphrasePanel] = useState(false);
  const [showScanner, setShowScanner] = useState(false);

  useEffect(() => {
    if (initialJoinCode) {
      setJoinInput(initialJoinCode);
      setMobileTab('receive');
    }
  }, [initialJoinCode]);

  const trimmedPassphrase = passphrase.trim();
  const shareUrl =
    typeof window !== 'undefined' && roomCode
      ? `${window.location.origin}/?room=${encodeURIComponent(roomCode)}${
          trimmedPassphrase ? `#key=${encodeURIComponent(trimmedPassphrase)}` : ''
        }`
      : '';

  useEffect(() => {
    if (!shareUrl) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(shareUrl, {
      width: 220,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0D1117', light: '#FFFFFF' },
    }).then((url) => {
      if (!cancelled) setQrDataUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [shareUrl]);

  const handleCopy = async (text: string, which: 'code' | 'link') => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'code') {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 1800);
      } else {
        setCopiedLink(true);
        setTimeout(() => setCopiedLink(false), 1800);
      }
    } catch {
      // Clipboard unavailable
    }
  };

  const handleJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const normalized = normalizeRoomCode(joinInput);
    if (!normalized) {
      setJoinValidationError('Enter a valid room code like DRP-74K9-M2P8.');
      return;
    }
    setJoinValidationError(null);
    onJoinRoom(normalized);
  };

  const handleQrScanned = (raw: string) => {
    setShowScanner(false);
    const { roomCode: scannedRoom, key } = parsePairingPayload(raw);
    if (key) {
      onPassphraseChange(key);
    }
    const normalized = scannedRoom ? normalizeRoomCode(scannedRoom) : null;
    if (normalized) {
      setJoinInput(normalized);
      setJoinValidationError(null);
      onJoinRoom(normalized);
    } else {
      setJoinValidationError('Scanned QR code did not contain a valid DropMesh room code.');
    }
  };

  const isWaiting = stage === 'waiting' && Boolean(roomCode);
  const isConnecting = stage === 'connecting';

  return (
    <div className="space-y-6">
      <div className="max-w-2xl">
        <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink-primary)]">
          Transfer files directly between devices.
        </h1>
        <p className="mt-2 text-sm sm:text-base text-[var(--ink-secondary)] leading-relaxed">
          Pair two browsers with a short room code or QR scan. Files stream peer-to-peer over
          encrypted WebRTC DataChannels and never touch a server.
        </p>
      </div>

      {/* Mobile Send / Receive Switcher */}
      <div className="grid grid-cols-2 p-1 rounded-lg bg-[var(--bg-well)] border border-[var(--border-subtle)] md:hidden">
        <button
          type="button"
          onClick={() => setMobileTab('send')}
          className={`py-2 px-3 rounded-md text-sm font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer ${
            mobileTab === 'send'
              ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] border border-[var(--border-subtle)]'
              : 'text-[var(--ink-secondary)]'
          }`}
        >
          <ArrowUpFromLine className="w-4 h-4" />
          Send
        </button>
        <button
          type="button"
          onClick={() => setMobileTab('receive')}
          className={`py-2 px-3 rounded-md text-sm font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer ${
            mobileTab === 'receive'
              ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] border border-[var(--border-subtle)]'
              : 'text-[var(--ink-secondary)]'
          }`}
        >
          <ArrowDownToLine className="w-4 h-4" />
          Receive
        </button>
      </div>

      {/* Main Two-Column Pairing Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        {/* SEND PANEL */}
        <section
          className={`rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 flex flex-col justify-between gap-6 ${
            mobileTab !== 'send' ? 'hidden md:flex' : 'flex'
          }`}
        >
          <div>
            <div className="flex items-center justify-between gap-2 pb-4 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-md bg-[var(--accent-soft)] text-[var(--accent)] flex items-center justify-center">
                  <ArrowUpFromLine className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-[var(--ink-primary)]">Send</h2>
                  <p className="text-xs text-[var(--ink-secondary)]">
                    Create an ephemeral pairing room
                  </p>
                </div>
              </div>
              {isWaiting && (
                <button
                  type="button"
                  onClick={onCancelRoom}
                  className="text-xs text-[var(--ink-secondary)] hover:text-[var(--danger)] flex items-center gap-1 px-2 py-1 rounded border border-[var(--border-subtle)] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                  Close
                </button>
              )}
            </div>

            {!isWaiting ? (
              <div className="mt-6 space-y-5">
                <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
                  Generate a one-time room code and QR code. Once paired, both devices can send and
                  receive files or clipboard snippets bidirectionally.
                </p>
                <button
                  type="button"
                  onClick={onCreateRoom}
                  disabled={isConnecting}
                  data-testid="create-room-btn"
                  className="w-full py-3 px-4 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-50 text-[var(--accent-ink)] font-semibold text-sm flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  {isConnecting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Establishing tunnel...
                    </>
                  ) : (
                    <>
                      <QrIcon className="w-4 h-4" />
                      Create Room
                    </>
                  )}
                </button>
              </div>
            ) : (
              <div className="mt-5 space-y-5">
                <div className="flex flex-col sm:flex-row items-center gap-5">
                  <div className="p-2.5 rounded-lg bg-white border border-[var(--border-subtle)] shrink-0">
                    {qrDataUrl ? (
                      <img
                        src={qrDataUrl}
                        alt={`QR code for room ${roomCode}`}
                        className="w-36 h-36 block"
                      />
                    ) : (
                      <div className="w-36 h-36 flex items-center justify-center text-xs text-slate-500">
                        Generating QR...
                      </div>
                    )}
                  </div>

                  <div className="flex-1 w-full space-y-3 text-center sm:text-left">
                    <div>
                      <span className="text-xs text-[var(--ink-muted)]">Room code</span>
                      <div
                        data-testid="room-code-display"
                        className="font-mono-num text-3xl font-semibold tracking-wider text-[var(--ink-primary)] mt-0.5 select-all"
                      >
                        {roomCode}
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-2 justify-center sm:justify-start">
                      <button
                        type="button"
                        onClick={() => roomCode && void handleCopy(roomCode, 'code')}
                        className="px-3 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-well)] hover:border-[var(--border-strong)] text-xs font-medium text-[var(--ink-primary)] flex items-center gap-1.5 transition-colors cursor-pointer"
                      >
                        {copiedCode ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-[var(--ok)]" />
                            Copied code
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            Copy code
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => shareUrl && void handleCopy(shareUrl, 'link')}
                        className="px-3 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-well)] hover:border-[var(--border-strong)] text-xs font-medium text-[var(--ink-primary)] flex items-center gap-1.5 transition-colors cursor-pointer"
                      >
                        {copiedLink ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-[var(--ok)]" />
                            Copied link
                          </>
                        ) : (
                          <>
                            <Link2 className="w-3.5 h-3.5" />
                            Copy link
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-[var(--bg-well)] border border-[var(--border-subtle)] px-3.5 py-2.5 flex items-center gap-2.5 text-xs text-[var(--ink-secondary)]">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent)] shrink-0" />
                  <span>
                    Scan the QR code on your phone or enter <strong className="font-mono-num text-[var(--ink-primary)]">{roomCode}</strong> on the receiving device.
                  </span>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* RECEIVE PANEL */}
        <section
          className={`rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 flex flex-col justify-between gap-6 ${
            mobileTab !== 'receive' ? 'hidden md:flex' : 'flex'
          }`}
        >
          <div>
            <div className="flex items-center gap-2.5 pb-4 border-b border-[var(--border-subtle)]">
              <div className="w-8 h-8 rounded-md bg-[var(--bg-well)] border border-[var(--border-subtle)] text-[var(--ink-primary)] flex items-center justify-center">
                <ArrowDownToLine className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-[var(--ink-primary)]">Receive</h2>
                <p className="text-xs text-[var(--ink-secondary)]">
                  Join an existing room by code
                </p>
              </div>
            </div>

            <form onSubmit={handleJoinSubmit} className="mt-6 space-y-4">
              <div>
                <label
                  htmlFor="room-code-input"
                  className="block text-xs font-medium text-[var(--ink-secondary)] mb-1.5"
                >
                  Room code
                </label>
                <input
                  id="room-code-input"
                  data-testid="room-code-input"
                  type="text"
                  value={joinInput}
                  onChange={(e) => {
                    setJoinInput(formatRoomCodeInput(e.target.value));
                    if (joinValidationError) setJoinValidationError(null);
                  }}
                  placeholder="DRP-74K9-M2P8"
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full px-3.5 py-3 rounded-lg bg-[var(--bg-well)] border border-[var(--border-subtle)] focus:border-[var(--accent)] font-mono-num text-lg tracking-wider text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors"
                />
                {joinValidationError && (
                  <p className="mt-1.5 text-xs text-[var(--danger)]">{joinValidationError}</p>
                )}
              </div>

              <div className="flex items-center justify-between gap-2">
                <button
                  type="submit"
                  disabled={isConnecting || !joinInput.trim()}
                  data-testid="join-room-btn"
                  className="flex-1 py-3 px-4 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50 text-[var(--ink-primary)] font-semibold text-sm flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  {isConnecting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Connecting...
                    </>
                  ) : (
                    'Connect to Room'
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setShowScanner(true)}
                  disabled={isConnecting}
                  data-testid="scan-qr-btn"
                  title="Scan QR code with camera"
                  className="py-3 px-3.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-well)] hover:border-[var(--accent)] text-[var(--ink-primary)] text-sm font-medium flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
                >
                  <Camera className="w-4 h-4 text-[var(--accent)]" />
                  <span className="hidden sm:inline">Scan QR</span>
                </button>
              </div>
            </form>
          </div>

          <p className="text-xs text-[var(--ink-muted)]">
            Rooms expire automatically after 10 minutes of inactivity and hold at most 2 peers.
          </p>
        </section>
      </div>

      {/* Optional Passphrase Lock Bar */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-3">
            <Lock
              className={`w-4 h-4 shrink-0 mt-0.5 sm:mt-0 ${
                passphrase.trim() ? 'text-[var(--accent)]' : 'text-[var(--ink-muted)]'
              }`}
            />
            <div>
              <p className="text-sm font-medium text-[var(--ink-primary)]">
                Optional Passphrase Lock (AES-256-GCM)
              </p>
              <p className="text-xs text-[var(--ink-secondary)]">
                Encrypts every file chunk and clipboard snippet with a PBKDF2-derived key on top of
                WebRTC DTLS. Both devices must enter the same passphrase.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowPassphrasePanel((v) => !v)}
            className="text-xs font-medium px-3 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-well)] hover:border-[var(--border-strong)] text-[var(--ink-primary)] shrink-0 self-start sm:self-center cursor-pointer"
          >
            {showPassphrasePanel
              ? 'Hide'
              : passphrase.trim()
                ? 'Passphrase set'
                : 'Set passphrase'}
          </button>
        </div>

        {showPassphrasePanel && (
          <div className="mt-4 pt-4 border-t border-[var(--border-subtle)] flex flex-col sm:flex-row gap-2.5">
            <div className="relative flex-1">
              <label htmlFor="pairing-passphrase-input" className="sr-only">
                Optional shared passphrase for AES-256-GCM encryption
              </label>
              <input
                id="pairing-passphrase-input"
                type={showPassphrase ? 'text' : 'password'}
                value={passphrase}
                onChange={(e) => onPassphraseChange(e.target.value)}
                placeholder="Enter shared passphrase (leave blank for standard DTLS E2EE)"
                autoComplete="off"
                className="w-full px-3.5 py-2 pr-10 rounded-lg bg-[var(--bg-well)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-base sm:text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]"
              />
              <button
                type="button"
                onClick={() => setShowPassphrase((v) => !v)}
                aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                {showPassphrase ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                onPassphraseChange(generateStrongPassphrase());
                setShowPassphrase(true);
              }}
              title="Generate random 95-bit key (auto-embedded in QR #fragment, never sent to server)"
              className="px-3 py-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-well)] hover:border-[var(--accent)] text-xs font-medium text-[var(--ink-primary)] inline-flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <KeyRound className="w-3.5 h-3.5 text-[var(--accent)]" />
              Generate
            </button>
            {passphrase && (
              <button
                type="button"
                onClick={() => onPassphraseChange('')}
                className="px-3 py-2 rounded-lg border border-[var(--border-subtle)] text-xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
        )}
      </div>

      {showScanner && (
        <QrScannerModal onScan={handleQrScanned} onClose={() => setShowScanner(false)} />
      )}
    </div>
  );
}
