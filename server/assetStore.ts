import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const LOCAL_LEGACY_DATA_DIR = path.resolve(PROJECT_ROOT, 'data');

const ASSET_FILENAME_REGEX = /^[a-f0-9]{16,64}\.(?:jpg|jpeg|png|webp|gif)$/i;
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,120}$/;

function isDirWritable(dirPath: string): boolean {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const probe = path.join(dirPath, `.write_probe_${process.pid}_${Date.now()}`);
    fs.writeFileSync(probe, 'ok', 'utf-8');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function isInsideProjectRoot(candidate: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(PROJECT_ROOT);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(resolvedRoot + path.sep);
}

function copyDirContentsNonDestructive(srcDir: string, dstDir: string, overwriteFiles = false): number {
  let copied = 0;
  if (!fs.existsSync(srcDir)) return copied;
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copied += copyDirContentsNonDestructive(srcPath, dstPath, overwriteFiles);
    } else if (entry.isFile()) {
      if (overwriteFiles || !fs.existsSync(dstPath)) {
        try {
          fs.copyFileSync(srcPath, dstPath);
          copied++;
        } catch (err) {
          console.warn(`[Storage] Failed copying ${srcPath} -> ${dstPath}:`, err);
        }
      }
    }
  }
  return copied;
}

function resolveAndBootstrapPersistentDataDir(): {
  activeDataDir: string;
  isExternalPersistent: boolean;
} {
  // 1. Explicit env var takes highest priority
  const envDir = (process.env.PERSISTENT_DATA_DIR || '').trim();
  const candidates: string[] = [];

  if (envDir) {
    candidates.push(path.resolve(envDir));
  }

  // 2. Sibling folder outside project source directory (survives zip/source overwrites!)
  const siblingPersistentDir = path.resolve(PROJECT_ROOT, '..', '.book_translator_persistent_data');
  if (!isInsideProjectRoot(siblingPersistentDir)) {
    candidates.push(siblingPersistentDir);
  }

  // 3. Home directory persistent folder (survives full app folder replacement!)
  try {
    const homeDir = os.homedir();
    if (homeDir) {
      const homePersistentDir = path.resolve(homeDir, '.book_translator_persistent_data');
      if (!isInsideProjectRoot(homePersistentDir)) {
        candidates.push(homePersistentDir);
      }
    }
  } catch {
    // ignore homedir lookup errors
  }

  let activeDataDir = LOCAL_LEGACY_DATA_DIR;
  let isExternalPersistent = false;

  for (const candidate of candidates) {
    if (isDirWritable(candidate)) {
      activeDataDir = candidate;
      isExternalPersistent = !isInsideProjectRoot(candidate);
      break;
    }
  }

  fs.mkdirSync(activeDataDir, { recursive: true });
  fs.mkdirSync(path.join(activeDataDir, 'books'), { recursive: true });
  fs.mkdirSync(path.join(activeDataDir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(activeDataDir, 'backups'), { recursive: true });

  // Smart non-destructive migration from legacy <project>/data -> external persistent folder
  // CRITICAL: If external persistent dir ALREADY has database.json, NEVER overwrite it with fresh source code data!
  // Only copy missing book files or assets that exist locally and not yet externally.
  if (isExternalPersistent && fs.existsSync(LOCAL_LEGACY_DATA_DIR)) {
    const externalDbFile = path.join(activeDataDir, 'database.json');
    const localDbFile = path.join(LOCAL_LEGACY_DATA_DIR, 'database.json');
    const externalHasDb = fs.existsSync(externalDbFile);

    if (!externalHasDb && fs.existsSync(localDbFile)) {
      // First-time migration from legacy in-project ./data to external persistent folder
      const copied = copyDirContentsNonDestructive(LOCAL_LEGACY_DATA_DIR, activeDataDir, false);
      if (copied > 0) {
        console.log(
          `[Storage] Migrated ${copied} legacy data files from ${LOCAL_LEGACY_DATA_DIR} to persistent storage ${activeDataDir}`
        );
      }
    } else {
      // External persistent storage already exists -> NEVER touch database.json, only rescue any brand-new book/asset files missing externally
      const localBooksDir = path.join(LOCAL_LEGACY_DATA_DIR, 'books');
      const extBooksDir = path.join(activeDataDir, 'books');
      if (fs.existsSync(localBooksDir)) {
        copyDirContentsNonDestructive(localBooksDir, extBooksDir, false);
      }
      const localAssetsDir = path.join(LOCAL_LEGACY_DATA_DIR, 'assets');
      const extAssetsDir = path.join(activeDataDir, 'assets');
      if (fs.existsSync(localAssetsDir)) {
        copyDirContentsNonDestructive(localAssetsDir, extAssetsDir, false);
      }
    }
  }

  console.log(
    `[Storage] Active persistent DATA_DIR: ${activeDataDir} (${isExternalPersistent ? 'EXTERNAL - safe across source uploads' : 'LOCAL fallback'})`
  );

  return { activeDataDir, isExternalPersistent };
}

const resolvedStorage = resolveAndBootstrapPersistentDataDir();

export const ACTIVE_DATA_DIR = resolvedStorage.activeDataDir;
export const IS_EXTERNAL_PERSISTENT = resolvedStorage.isExternalPersistent;
export const ASSETS_DIR = path.resolve(ACTIVE_DATA_DIR, 'assets');
export const ASSET_URL_PREFIX = '/api/book-assets/';

export function isSafeBookId(id: string): boolean {
  return typeof id === 'string' && SAFE_ID_REGEX.test(id);
}

export function isValidAssetFilename(filename: string): boolean {
  return typeof filename === 'string' && ASSET_FILENAME_REGEX.test(filename);
}

export function getSafeAssetFilePath(filename: string): string | null {
  if (!isValidAssetFilename(filename)) return null;
  const resolvedBase = path.resolve(ASSETS_DIR);
  const resolvedTarget = path.resolve(resolvedBase, filename);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) return null;
  return resolvedTarget;
}

export function getMimeTypeForAsset(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

function normalizeExtFromMime(mimeSubtype: string): string {
  const s = (mimeSubtype || '').toLowerCase().trim();
  if (s === 'png') return 'png';
  if (s === 'webp') return 'webp';
  if (s === 'gif') return 'gif';
  return 'jpg';
}

/**
 * Extracts a `data:image/...;base64,...` string into a deduplicated file inside ASSETS_DIR
 * and returns its lightweight URL `/api/book-assets/<sha256>.<ext>`.
 */
export function saveBase64ImageAsAsset(dataUrl: string): {
  url: string;
  extracted: boolean;
  savedBytes: number;
} {
  if (!dataUrl || typeof dataUrl !== 'string') {
    return { url: dataUrl || '', extracted: false, savedBytes: 0 };
  }
  const trimmed = dataUrl.trim();
  if (!trimmed.startsWith('data:image/')) {
    return { url: trimmed, extracted: false, savedBytes: 0 };
  }

  const match = trimmed.match(/^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    return { url: trimmed, extracted: false, savedBytes: 0 };
  }

  try {
    const ext = normalizeExtFromMime(match[1]);
    const cleanB64 = match[2].replace(/\s+/g, '');
    if (cleanB64.length < 200) {
      return { url: trimmed, extracted: false, savedBytes: 0 };
    }
    const buf = Buffer.from(cleanB64, 'base64');
    if (buf.length < 100) {
      return { url: trimmed, extracted: false, savedBytes: 0 };
    }

    const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
    const filename = `${hash}.${ext}`;
    const targetPath = getSafeAssetFilePath(filename);
    if (!targetPath) {
      return { url: trimmed, extracted: false, savedBytes: 0 };
    }

    fs.mkdirSync(ASSETS_DIR, { recursive: true });
    if (!fs.existsSync(targetPath)) {
      const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, buf);
      try {
        fs.renameSync(tmpPath, targetPath);
      } catch {
        // Another concurrent write created the exact same content-addressed file
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
    }

    const url = `${ASSET_URL_PREFIX}${filename}`;
    return {
      url,
      extracted: true,
      savedBytes: Math.max(0, trimmed.length - url.length),
    };
  } catch (err) {
    console.warn('[AssetStore] Failed to externalize base64 image:', err);
    return { url: trimmed, extracted: false, savedBytes: 0 };
  }
}

/**
 * Replaces all inline `data:image/...;base64,...` image srcs inside an HTML string
 * with deduplicated `/api/book-assets/<hash>.<ext>` URLs.
 */
export function externalizeHtmlImages(html: string | undefined): {
  html: string;
  extractedCount: number;
  savedBytes: number;
} {
  if (!html || typeof html !== 'string' || !html.includes('data:image/')) {
    return { html: html || '', extractedCount: 0, savedBytes: 0 };
  }

  let extractedCount = 0;
  let savedBytes = 0;

  const updated = html.replace(
    /(src\s*=\s*["'])(data:image\/(?:png|jpe?g|webp|gif);base64,[^"']+)(["'])/gi,
    (fullMatch, prefix, dataUrl, suffix) => {
      const res = saveBase64ImageAsAsset(dataUrl);
      if (res.extracted) {
        extractedCount++;
        savedBytes += res.savedBytes;
        return `${prefix}${res.url}${suffix}`;
      }
      return fullMatch;
    }
  );

  return { html: updated, extractedCount, savedBytes };
}

/**
 * Externalizes all inline base64 images inside a book's chunks, adminCopy, and coverImage.
 * Mutates shallow copies safely and returns the slimmed book object + stats.
 */
export function externalizeBookMedia<T extends Record<string, any>>(book: T): {
  book: T;
  changed: boolean;
  extractedCount: number;
  savedBytes: number;
} {
  if (!book || typeof book !== 'object') {
    return { book, changed: false, extractedCount: 0, savedBytes: 0 };
  }

  let extractedCount = 0;
  let savedBytes = 0;
  let changed = false;

  const nextBook: any = { ...book };

  // 1. Cover Image
  if (
    nextBook.designConfig?.coverPage?.coverImage &&
    typeof nextBook.designConfig.coverPage.coverImage === 'string' &&
    nextBook.designConfig.coverPage.coverImage.startsWith('data:image/')
  ) {
    const res = saveBase64ImageAsAsset(nextBook.designConfig.coverPage.coverImage);
    if (res.extracted) {
      nextBook.designConfig = {
        ...nextBook.designConfig,
        coverPage: {
          ...nextBook.designConfig.coverPage,
          coverImage: res.url,
        },
      };
      extractedCount++;
      savedBytes += res.savedBytes;
      changed = true;
    }
  }

  // 2. Book Chunks
  if (Array.isArray(nextBook.chunks) && nextBook.chunks.length > 0) {
    let chunksChanged = false;
    const newChunks = nextBook.chunks.map((chunk: any) => {
      if (!chunk || typeof chunk !== 'object') return chunk;
      const enHas = typeof chunk.englishText === 'string' && chunk.englishText.includes('data:image/');
      const trHas = typeof chunk.translatedHtml === 'string' && chunk.translatedHtml.includes('data:image/');
      if (!enHas && !trHas) return chunk;

      const updatedChunk = { ...chunk };
      if (enHas) {
        const res = externalizeHtmlImages(chunk.englishText);
        if (res.extractedCount > 0) {
          updatedChunk.englishText = res.html;
          extractedCount += res.extractedCount;
          savedBytes += res.savedBytes;
          chunksChanged = true;
        }
      }
      if (trHas) {
        const res = externalizeHtmlImages(chunk.translatedHtml);
        if (res.extractedCount > 0) {
          updatedChunk.translatedHtml = res.html;
          extractedCount += res.extractedCount;
          savedBytes += res.savedBytes;
          chunksChanged = true;
        }
      }
      return updatedChunk;
    });

    if (chunksChanged) {
      nextBook.chunks = newChunks;
      changed = true;
    }
  }

  // 3. Admin Copy
  if (nextBook.adminCopy && typeof nextBook.adminCopy === 'object') {
    const adminCopy = { ...nextBook.adminCopy };
    let adminChanged = false;

    if (
      adminCopy.designConfig?.coverPage?.coverImage &&
      typeof adminCopy.designConfig.coverPage.coverImage === 'string' &&
      adminCopy.designConfig.coverPage.coverImage.startsWith('data:image/')
    ) {
      const res = saveBase64ImageAsAsset(adminCopy.designConfig.coverPage.coverImage);
      if (res.extracted) {
        adminCopy.designConfig = {
          ...adminCopy.designConfig,
          coverPage: {
            ...adminCopy.designConfig.coverPage,
            coverImage: res.url,
          },
        };
        extractedCount++;
        savedBytes += res.savedBytes;
        adminChanged = true;
      }
    }

    if (Array.isArray(adminCopy.chunks) && adminCopy.chunks.length > 0) {
      let adminChunksChanged = false;
      const newAdminChunks = adminCopy.chunks.map((chunk: any) => {
        if (!chunk || typeof chunk !== 'object') return chunk;
        const enHas = typeof chunk.englishText === 'string' && chunk.englishText.includes('data:image/');
        const trHas = typeof chunk.translatedHtml === 'string' && chunk.translatedHtml.includes('data:image/');
        if (!enHas && !trHas) return chunk;

        const updatedChunk = { ...chunk };
        if (enHas) {
          const res = externalizeHtmlImages(chunk.englishText);
          if (res.extractedCount > 0) {
            updatedChunk.englishText = res.html;
            extractedCount += res.extractedCount;
            savedBytes += res.savedBytes;
            adminChunksChanged = true;
          }
        }
        if (trHas) {
          const res = externalizeHtmlImages(chunk.translatedHtml);
          if (res.extractedCount > 0) {
            updatedChunk.translatedHtml = res.html;
            extractedCount += res.extractedCount;
            savedBytes += res.savedBytes;
            adminChunksChanged = true;
          }
        }
        return updatedChunk;
      });

      if (adminChunksChanged) {
        adminCopy.chunks = newAdminChunks;
        adminChanged = true;
      }
    }

    if (adminChanged) {
      nextBook.adminCopy = adminCopy;
      changed = true;
    }
  }

  return { book: nextBook, changed, extractedCount, savedBytes };
}

/**
 * Resolves either a `data:image/...;base64,...` string OR a `/api/book-assets/<filename>` URL
 * into a raw Buffer + mime type for server-side exporters (DOCX / PDF / Backup).
 */
export function resolveImageSourceToBuffer(src: string): { buffer: Buffer; mime: string } | null {
  if (!src || typeof src !== 'string') return null;
  const trimmed = src.trim();

  // Case 1: Local externalized asset URL
  const assetMatch = trimmed.match(/\/api\/book-assets\/([a-f0-9]{16,64}\.(?:jpg|jpeg|png|webp|gif))(?:\?.*)?$/i);
  if (assetMatch) {
    const filename = assetMatch[1];
    const filePath = getSafeAssetFilePath(filename);
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const buffer = fs.readFileSync(filePath);
      if (buffer.length === 0) return null;
      return { buffer, mime: getMimeTypeForAsset(filename) };
    } catch {
      return null;
    }
  }

  // Case 2: Inline Base64 Data URL
  if (trimmed.startsWith('data:image/')) {
    const match = trimmed.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
    if (!match) return null;
    try {
      const mime = match[1].toLowerCase();
      const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
      if (buffer.length === 0) return null;
      return { buffer, mime };
    } catch {
      return null;
    }
  }

  return null;
}

function getDirectorySizeBytes(dirPath: string): { bytes: number; fileCount: number } {
  let bytes = 0;
  let fileCount = 0;
  if (!fs.existsSync(dirPath)) return { bytes, fileCount };
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isFile()) {
        try {
          bytes += fs.statSync(fullPath).size;
          fileCount++;
        } catch {}
      } else if (entry.isDirectory()) {
        const sub = getDirectorySizeBytes(fullPath);
        bytes += sub.bytes;
        fileCount += sub.fileCount;
      }
    }
  } catch {}
  return { bytes, fileCount };
}

export function getStorageStats() {
  const dbFilePath = path.join(ACTIVE_DATA_DIR, 'database.json');
  const dbBytes = fs.existsSync(dbFilePath) ? fs.statSync(dbFilePath).size : 0;
  const booksStats = getDirectorySizeBytes(path.join(ACTIVE_DATA_DIR, 'books'));
  const assetsStats = getDirectorySizeBytes(ASSETS_DIR);
  const backupsStats = getDirectorySizeBytes(path.join(ACTIVE_DATA_DIR, 'backups'));

  return {
    activeDataDir: ACTIVE_DATA_DIR,
    isExternalPersistent: IS_EXTERNAL_PERSISTENT,
    databaseBytes: dbBytes,
    booksBytes: booksStats.bytes,
    booksFileCount: booksStats.fileCount,
    assetsBytes: assetsStats.bytes,
    assetsFileCount: assetsStats.fileCount,
    backupsBytes: backupsStats.bytes,
    backupsFileCount: backupsStats.fileCount,
    totalBytes: dbBytes + booksStats.bytes + assetsStats.bytes,
  };
}
