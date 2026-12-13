'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { ErrorBanner } from './ErrorBanner';
import { Header } from './Header';
import { PairingWorkspace } from './PairingWorkspace';
import { TransferWorkspace } from './TransferWorkspace';
import { detectDeviceInfo, normalizeRoomCode, type DeviceInfo } from '@/lib/format';
import {
  notifyInBackground,
  playTone,
  requestBrowserNotificationPermission,
} from '@/lib/notifications';
import type { EmojiSas } from '@/lib/sas';
import { TransferEngine, type ClipboardItem, type TransferItem } from '@/lib/transferEngine';
import { WakeLockController } from '@/lib/wakeLock';
import {
  DropMeshPeer,
  type ConnectionError,
  type ConnectionStage,
  type TransportMode,
} from '@/lib/webrtc';

export function DropMeshApp() {
  const searchParams = useSearchParams();
  const initialRoomParam = searchParams.get('room') ?? '';
  const initialNormalizedRoom = normalizeRoomCode(initialRoomParam) ?? '';

  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [alertsEnabled, setAlertsEnabled] = useState(true);
  const [stage, setStage] = useState<ConnectionStage>('idle');
  const [roomCode, setRoomCode] = useState<string | null>(null);
  const [transportMode, setTransportMode] = useState<TransportMode>('unknown');
  const [error, setError] = useState<ConnectionError | null>(null);
  const [peerDevice, setPeerDevice] = useState<DeviceInfo | null>(null);
  const [sas, setSas] = useState<EmojiSas | null>(null);
  const [localDevice, setLocalDevice] = useState<DeviceInfo | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [clipboardItems, setClipboardItems] = useState<ClipboardItem[]>([]);

  const peerRef = useRef<DropMeshPeer | null>(null);
  const engineRef = useRef<TransferEngine | null>(null);
  const wakeLockRef = useRef<WakeLockController | null>(null);
  const passphraseRef = useRef(passphrase);
  passphraseRef.current = passphrase;
  const alertsEnabledRef = useRef(alertsEnabled);
  alertsEnabledRef.current = alertsEnabled;

  useEffect(() => {
    setLocalDevice(detectDeviceInfo());
    // Extract optional #key= fragment (never sent to server) and scrub both ?room= and #key= from history
    if (typeof window !== 'undefined') {
      if (window.location.hash && window.location.hash.length > 1) {
        const hashParams = new URLSearchParams(window.location.hash.slice(1));
        const keyFromHash = hashParams.get('key');
        if (keyFromHash) {
          setPassphrase(keyFromHash);
          engineRef.current?.setPassphrase(keyFromHash);
        }
      }
      if (initialRoomParam || window.location.hash) {
        window.history.replaceState({}, '', window.location.pathname);
      }
    }
    const stored = window.localStorage.getItem('dropmesh-theme');
    if (stored === 'light' || stored === 'dark') {
      setTheme(stored);
      document.documentElement.setAttribute('data-theme', stored);
    } else {
      document.documentElement.setAttribute('data-theme', 'dark');
    }
    const storedAlerts = window.localStorage.getItem('dropmesh-alerts');
    if (storedAlerts === 'off') {
      setAlertsEnabled(false);
    }
  }, []);

  const toggleAlerts = useCallback(() => {
    setAlertsEnabled((prev) => {
      const next = !prev;
      window.localStorage.setItem('dropmesh-alerts', next ? 'on' : 'off');
      if (next) {
        void requestBrowserNotificationPermission();
        playTone('clipboard');
      }
      return next;
    });
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      window.localStorage.setItem('dropmesh-theme', next);
      return next;
    });
  }, []);

  useEffect(() => {
    const peer = new DropMeshPeer({
      onStageChange: (nextStage) => {
        setStage(nextStage);
        if (nextStage === 'idle' || nextStage === 'disconnected') {
          setPeerDevice(null);
        }
      },
      onRoomCode: (code) => setRoomCode(code),
      onTransportMode: (mode) => setTransportMode(mode),
      onSasChange: (nextSas) => setSas(nextSas),
      onError: (err) => setError(err),
      onControlMessage: (msg) => {
        if (msg.type === 'peer-info') {
          setPeerDevice(msg.device);
          return;
        }
        engineRef.current?.handleControlMessage(msg);
      },
      onBinaryMessage: (data) => {
        engineRef.current?.handleBinaryMessage(data);
      },
      onDataChannelOpen: () => {
        const device = detectDeviceInfo();
        peer.sendControl({
          type: 'peer-info',
          device,
          passphraseEnabled: passphraseRef.current.trim().length > 0,
        });
      },
      onDataChannelClose: () => {
        engineRef.current?.abortAllInProgress('Peer disconnected mid-transfer.');
      },
    });

    const engine = new TransferEngine(peer, {
      onTransfersChange: (items) => setTransfers(items),
      onClipboardChange: (items) => setClipboardItems(items),
      onEvent: (kind, detail) => {
        if (!alertsEnabledRef.current) return;
        playTone(kind);
        if (kind === 'offer') {
          notifyInBackground('DropMesh — Incoming file', detail);
        } else if (kind === 'complete') {
          notifyInBackground('DropMesh — Transfer verified', `${detail} is ready to save.`);
        } else if (kind === 'clipboard') {
          notifyInBackground('DropMesh — Clipboard snippet', detail);
        }
      },
    });

    peerRef.current = peer;
    engineRef.current = engine;
    const wl = new WakeLockController();
    wakeLockRef.current = wl;
    const onVisibility = () => void wl.handleVisibilityChange();
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      void wl.setActive(false);
      engine.reset();
      peer.disconnect();
    };
  }, []);

  // Automatically hold Screen Wake Lock while any transfer is actively streaming
  useEffect(() => {
    const hasActiveTransfer = transfers.some(
      (t) => t.status === 'transferring' || t.status === 'verifying',
    );
    void wakeLockRef.current?.setActive(hasActiveTransfer);
  }, [transfers]);

  const handlePassphraseChange = useCallback((value: string) => {
    setPassphrase(value);
    engineRef.current?.setPassphrase(value);
  }, []);

  const handleCreateRoom = useCallback(() => {
    engineRef.current?.reset();
    void peerRef.current?.createRoom();
  }, []);

  const handleJoinRoom = useCallback((code: string) => {
    engineRef.current?.reset();
    void peerRef.current?.joinRoom(code);
  }, []);

  const handleDisconnect = useCallback(() => {
    engineRef.current?.reset();
    peerRef.current?.disconnect();
    setPeerDevice(null);
  }, []);

  const isPaired = stage === 'connected';

  return (
    <div className="min-h-screen flex flex-col">
      <Header
        stage={stage}
        transportMode={transportMode}
        peerDevice={peerDevice}
        sas={sas}
        passphraseActive={passphrase.trim().length > 0}
        theme={theme}
        onToggleTheme={toggleTheme}
        alertsEnabled={alertsEnabled}
        onToggleAlerts={toggleAlerts}
      />

      <main className="flex-1 w-full max-w-5xl mx-auto px-4 sm:px-6 py-8 sm:py-10 space-y-6">
        {error && <ErrorBanner error={error} onDismiss={() => setError(null)} />}

        {isPaired ? (
          <TransferWorkspace
            roomCode={roomCode}
            peerDevice={peerDevice}
            localSupportsFS={localDevice?.supportsFileSystemAccess ?? false}
            passphrase={passphrase}
            onPassphraseChange={handlePassphraseChange}
            transfers={transfers}
            clipboardItems={clipboardItems}
            onSendFiles={(files) => engineRef.current?.enqueueFiles(files)}
            onAcceptIncoming={(id) => engineRef.current?.acceptIncoming(id)}
            onDeclineIncoming={(id) => engineRef.current?.declineIncoming(id)}
            onClearCompleted={() => engineRef.current?.clearCompleted()}
            onPause={(id) => engineRef.current?.pauseTransfer(id)}
            onResume={(id) => engineRef.current?.resumeTransfer(id)}
            onCancel={(id) => engineRef.current?.cancelTransfer(id)}
            onStreamToDisk={(id) => void engineRef.current?.attachDiskStream(id)}
            onSendText={(text) => void engineRef.current?.sendText(text)}
            onDisconnect={handleDisconnect}
          />
        ) : (
          <PairingWorkspace
            stage={stage}
            roomCode={roomCode}
            initialJoinCode={initialNormalizedRoom}
            passphrase={passphrase}
            onPassphraseChange={handlePassphraseChange}
            onCreateRoom={handleCreateRoom}
            onJoinRoom={handleJoinRoom}
            onCancelRoom={handleDisconnect}
          />
        )}
      </main>

      <footer className="w-full border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 py-4 px-4 sm:px-6">
        <div className="max-w-5xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
          <p>End-to-end encrypted · Direct WebRTC · Zero server storage</p>
          <p className="font-mono-num">64 KB chunked SCTP · SHA-256 verified</p>
        </div>
      </footer>
    </div>
  );
}
