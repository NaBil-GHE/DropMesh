/**
 * Zero-dependency ZIP archive builder (STORE method, method=0) for Folder Drop.
 * Preserves relative folder paths and computes standard IEEE 802.3 CRC-32 checksums.
 */

export interface ZipInputEntry {
  path: string;
  file: File;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sanitizeZipEntryPath(rawPath: string): string {
  const parts = rawPath
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.replace(/[\x00-\x1f\x7f]/g, '').trim())
    .filter((p) => p.length > 0 && p !== '.' && p !== '..');
  return parts.join('/') || 'file.bin';
}

function dosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Build an uncompressed (STORE) ZIP File from folder entries.
 * Fast in-browser, zero dependencies, compatible with macOS/Windows/Linux/iOS/Android.
 */
export async function buildFolderZip(folderName: string, entries: ZipInputEntry[]): Promise<File> {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const entryPath = sanitizeZipEntryPath(entry.path);
    const nameBytes = encoder.encode(entryPath);
    const data = new Uint8Array(await entry.file.arrayBuffer());
    const checksum = crc32(data);
    const { dosTime, dosDate } = dosDateTime(new Date(entry.file.lastModified || Date.now()));

    // Local File Header (30 bytes + nameBytes)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true); // version needed (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // compression: STORE
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, data.byteLength, true);
    lv.setUint32(22, data.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // extra length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    // Central Directory Header (46 bytes + nameBytes)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // STORE
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, data.byteLength, true);
    cv.setUint32(24, data.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra length
    cv.setUint16(32, 0, true); // comment length
    cv.setUint16(34, 0, true); // disk start
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, offset, true); // local header offset
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.byteLength + data.byteLength;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.byteLength;

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const safeFolder =
    folderName.replace(/[\\/\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '').trim().slice(0, 120) ||
    'folder';
  const blobParts = [...localParts, ...centralParts, eocd] as unknown as BlobPart[];
  return new File(blobParts, `${safeFolder}.zip`, { type: 'application/zip' });
}

interface WebkitEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (cb: (file: File) => void, errCb?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (cb: (entries: WebkitEntry[]) => void, errCb?: (err: unknown) => void) => void;
  };
}

async function readAllDirectoryEntries(dir: WebkitEntry): Promise<WebkitEntry[]> {
  const reader = dir.createReader?.();
  if (!reader) return [];
  const all: WebkitEntry[] = [];
  while (true) {
    const batch = await new Promise<WebkitEntry[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function traverseEntry(entry: WebkitEntry, prefix: string, out: ZipInputEntry[]): Promise<void> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => {
      entry.file!(resolve, reject);
    });
    out.push({ path: prefix ? `${prefix}/${entry.name}` : entry.name, file });
  } else if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry);
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    for (const child of children) {
      await traverseEntry(child, nextPrefix, out);
    }
  }
}

/**
 * Inspect a DragEvent's DataTransfer items: regular files are returned directly,
 * while dropped folders are recursively packed into `<folderName>.zip` archives.
 */
export async function extractDroppedFilesAndFolders(dataTransfer: DataTransfer): Promise<File[]> {
  const items = Array.from(dataTransfer.items ?? []);
  const hasEntryApi = items.some(
    (item) => typeof (item as DataTransferItem & { webkitGetAsEntry?: unknown }).webkitGetAsEntry === 'function',
  );

  if (!hasEntryApi) {
    return Array.from(dataTransfer.files);
  }

  const result: File[] = [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => WebkitEntry | null }).webkitGetAsEntry?.();
    if (!entry) {
      const f = item.getAsFile();
      if (f) result.push(f);
      continue;
    }

    if (entry.isDirectory) {
      const folderEntries: ZipInputEntry[] = [];
      await traverseEntry(entry, '', folderEntries);
      if (folderEntries.length > 0) {
        const zipFile = await buildFolderZip(entry.name, folderEntries);
        result.push(zipFile);
      }
    } else if (entry.isFile) {
      const f = item.getAsFile();
      if (f) result.push(f);
    }
  }

  return result;
}
