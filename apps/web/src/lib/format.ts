export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unitIdx]}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0.0 MB/s';
  const mbps = bytesPerSecond / (1024 * 1024);
  if (mbps < 0.01) {
    const kbps = bytesPerSecond / 1024;
    return `${kbps.toFixed(0)} KB/s`;
  }
  return `${mbps >= 100 ? mbps.toFixed(0) : mbps.toFixed(1)} MB/s`;
}

export function formatEta(remainingBytes: number, bytesPerSecond: number): string {
  if (!Number.isFinite(remainingBytes) || remainingBytes <= 0) return '0s';
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—';
  const seconds = Math.ceil(remainingBytes / bytesPerSecond);
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return `${mins}m ${secs.toString().padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

export interface DeviceInfo {
  os: string;
  browser: string;
  deviceType: 'mobile' | 'tablet' | 'desktop';
  supportsFileSystemAccess: boolean;
}

export function detectDeviceInfo(): DeviceInfo {
  if (typeof navigator === 'undefined') {
    return {
      os: 'Unknown OS',
      browser: 'Unknown Browser',
      deviceType: 'desktop',
      supportsFileSystemAccess: false,
    };
  }

  const ua = navigator.userAgent;

  let os = 'Unknown OS';
  if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\//i.test(ua)) browser = 'Opera';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

  const deviceType: DeviceInfo['deviceType'] = /iPad|Tablet/i.test(ua)
    ? 'tablet'
    : /Mobi|Android|iPhone|iPod/i.test(ua)
      ? 'mobile'
      : 'desktop';

  const supportsFileSystemAccess =
    typeof window !== 'undefined' && 'showSaveFilePicker' in window;

  return { os, browser, deviceType, supportsFileSystemAccess };
}

const ROOM_CODE_REGEX = /^DRP-[A-HJ-NP-Z2-9]{4}$/;

export function normalizeRoomCode(input: string): string | null {
  const cleaned = input.trim().toUpperCase().replace(/[\s_-]+/g, '');
  let suffix: string;
  if (cleaned.startsWith('DRP') && cleaned.length === 7) {
    suffix = cleaned.slice(3);
  } else if (cleaned.length === 4) {
    suffix = cleaned;
  } else {
    return null;
  }
  const canonical = `DRP-${suffix}`;
  return ROOM_CODE_REGEX.test(canonical) ? canonical : null;
}

export function formatRoomCodeInput(raw: string): string {
  const upper = raw.toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (upper.startsWith('DRP-')) {
    return upper.slice(0, 8);
  }
  const alnum = upper.replace(/-/g, '');
  if (alnum.startsWith('DRP') && alnum.length > 3) {
    return `DRP-${alnum.slice(3, 7)}`;
  }
  return upper.slice(0, 8);
}
