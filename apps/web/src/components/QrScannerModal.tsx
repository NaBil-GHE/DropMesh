'use client';

import { useEffect, useRef, useState } from 'react';
import { Camera, X } from 'lucide-react';

interface BarcodeDetectorLike {
  detect: (source: HTMLVideoElement) => Promise<Array<{ rawValue?: string }>>;
}

interface WindowWithBarcodeDetector extends Window {
  BarcodeDetector?: new (options: { formats: string[] }) => BarcodeDetectorLike;
}

interface QrScannerModalProps {
  onScan: (rawValue: string) => void;
  onClose: () => void;
}

export function QrScannerModal({ onScan, onClose }: QrScannerModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('Starting camera...');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      dialog.showModal();
    }
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | null = null;
    let rafId = 0;

    async function start() {
      const DetectorCtor = (window as WindowWithBarcodeDetector).BarcodeDetector;
      if (!DetectorCtor) {
        setError(
          'In-app QR scanning requires a browser with BarcodeDetector support (Chrome/Edge/Android). Use your phone camera app to scan the QR code directly.',
        );
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        setError('Camera access is unavailable in this browser context (requires HTTPS or localhost).');
        return;
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (stopped) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();
        setStatus('Point camera at the DropMesh QR code...');

        const detector = new DetectorCtor({ formats: ['qr_code'] });
        const scanLoop = async () => {
          if (stopped) return;
          try {
            if (video.readyState >= 2) {
              const codes = await detector.detect(video);
              const first = codes.find((c) => c.rawValue)?.rawValue;
              if (first) {
                stopped = true;
                onScan(first);
                return;
              }
            }
          } catch {
            // Keep scanning
          }
          rafId = requestAnimationFrame(() => void scanLoop());
        };
        rafId = requestAnimationFrame(() => void scanLoop());
      } catch {
        setError('Camera permission denied or no camera available.');
      }
    }

    void start();

    return () => {
      stopped = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
      }
    };
  }, [onScan]);

  return (
    <dialog
      ref={dialogRef}
      aria-label="Scan DropMesh QR code"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="m-auto w-full max-w-md p-0 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--ink-primary)] backdrop:bg-black/75 backdrop:backdrop-blur-sm overflow-hidden"
    >
      <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink-primary)]">
          <Camera className="w-4 h-4 text-[var(--accent)]" />
          Scan QR Code
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close QR scanner"
          className="p-1 rounded text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-4 space-y-3">
        {error ? (
          <p className="text-sm text-[var(--danger)] leading-relaxed">{error}</p>
        ) : (
          <>
            <div className="relative rounded-lg overflow-hidden bg-black aspect-square border border-[var(--border-subtle)]">
              <video ref={videoRef} playsInline muted className="w-full h-full object-cover" />
              <div className="pointer-events-none absolute inset-10 border-2 border-[var(--accent)]/80 rounded-lg" />
            </div>
            <p className="text-xs text-center text-[var(--ink-secondary)]">{status}</p>
          </>
        )}
      </div>
    </dialog>
  );
}
