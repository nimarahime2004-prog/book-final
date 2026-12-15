import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import type { Response } from 'express';
import { db } from './db.ts';
import { isSafeBookId, isValidAssetFilename } from './assetStore.ts';

const execFileAsync = promisify(execFile);

interface RestoreSession {
  id: string;
  filePath: string;
  fileName: string;
  receivedBytes: number;
  createdAt: number;
}

const restoreSessions = new Map<string, RestoreSession>();
const SESSION_TTL_MS = 30 * 60 * 1000;
const SESSION_ID_REGEX = /^[a-f0-9]{32}$/;

function cleanupExpiredSessions() {
  const now = Date.now();
  for (const [id, sess] of restoreSessions.entries()) {
    if (now - sess.createdAt > SESSION_TTL_MS) {
      try {
        if (fs.existsSync(sess.filePath)) fs.unlinkSync(sess.filePath);
      } catch {}
      restoreSessions.delete(id);
    }
  }
}

export function startRestoreSession(fileName?: string): { sessionId: string } {
  cleanupExpiredSessions();
  const id = crypto.randomBytes(16).toString('hex');
  const filePath = path.join(os.tmpdir(), `bt_restore_${id}.upload`);
  fs.writeFileSync(filePath, Buffer.alloc(0));
  restoreSessions.set(id, {
    id,
    filePath,
    fileName: (fileName || 'backup').slice(0, 180),
    receivedBytes: 0,
    createdAt: Date.now(),
  });
  return { sessionId: id };
}

export function appendRestoreChunk(sessionId: string, base64Chunk: string): { receivedBytes: number } {
  if (!SESSION_ID_REGEX.test(sessionId)) {
    throw new Error('شناسه نشست بازیابی نامعتبر است.');
  }
  const sess = restoreSessions.get(sessionId);
  if (!sess || !fs.existsSync(sess.filePath)) {
    throw new Error('نشست بازیابی یافت نشد یا منقضی شده است.');
  }
  if (typeof base64Chunk !== 'string' || base64Chunk.length === 0) {
    return { receivedBytes: sess.receivedBytes };
  }
  const buf = Buffer.from(base64Chunk, 'base64');
  // Limit individual uploaded backup to 2 GB safety cap
  if (sess.receivedBytes + buf.length > 2 * 1024 * 1024 * 1024) {
    throw new Error('حجم فایل پشتیبان از حداکثر مجاز بیشتر است.');
  }
  fs.appendFileSync(sess.filePath, buf);
  sess.receivedBytes += buf.length;
  return { receivedBytes: sess.receivedBytes };
}

function isSafeArchiveEntryPath(entry: string): boolean {
  const normalized = entry.replace(/\\/g, '/').trim();
  if (!normalized) return false;
  if (normalized.startsWith('/') || normalized.startsWith('..') || normalized.includes('/../') || normalized.endsWith('/..')) {
    return false;
  }
  return true;
}

async function restoreFromTarGzFile(archivePath: string): Promise<{
  success: boolean;
  message: string;
  stats: Record<string, number>;
}> {
  // 1. Inspect archive table of contents first to block zip-slip / path traversal
  const { stdout: listOut } = await execFileAsync('tar', ['-tzf', archivePath], {
    maxBuffer: 25 * 1024 * 1024,
  });
  const entries = listOut
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const entry of entries) {
    if (!isSafeArchiveEntryPath(entry)) {
      throw new Error('فایل آرشیو حاوی مسیرهای غیرایمن است و رد شد.');
    }
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt_restore_stage_'));
  try {
    await execFileAsync('tar', ['-xzf', archivePath, '-C', stageDir, '--no-same-owner', '--no-same-permissions'], {
      maxBuffer: 25 * 1024 * 1024,
    });

    const dataDir = db.getDataDirPath();
    const booksDir = db.getBooksDirPath();
    const assetsDir = db.getAssetsDirPath();
    fs.mkdirSync(booksDir, { recursive: true });
    fs.mkdirSync(assetsDir, { recursive: true });

    let restoredBooks = 0;
    let restoredAssets = 0;
    let restoredUsers = 0;

    // 2. Restore assets first (content-addressed, safe filename allowlist)
    const stagedAssetsDir = path.join(stageDir, 'assets');
    if (fs.existsSync(stagedAssetsDir) && fs.statSync(stagedAssetsDir).isDirectory()) {
      for (const file of fs.readdirSync(stagedAssetsDir)) {
        if (!isValidAssetFilename(file)) continue;
        const src = path.join(stagedAssetsDir, file);
        const dst = path.join(assetsDir, file);
        if (fs.lstatSync(src).isFile() && !fs.existsSync(dst)) {
          fs.copyFileSync(src, dst);
          restoredAssets++;
        }
      }
    }

    // 3. Restore database.json metadata (users, settings, pages, coupons, apiKeys, blog, transactions)
    const stagedDbFile = path.join(stageDir, 'database.json');
    if (fs.existsSync(stagedDbFile) && fs.lstatSync(stagedDbFile).isFile()) {
      const parsedDb = JSON.parse(fs.readFileSync(stagedDbFile, 'utf-8'));
      const metaResult = db.importBackup({ data: { ...parsedDb, books: [] } });
      restoredUsers = metaResult?.stats?.users || 0;
    }

    // 4. Restore individual book files one by one (low RAM, never loads all books simultaneously)
    const stagedBooksDir = path.join(stageDir, 'books');
    if (fs.existsSync(stagedBooksDir) && fs.statSync(stagedBooksDir).isDirectory()) {
      for (const file of fs.readdirSync(stagedBooksDir)) {
        if (!file.endsWith('.json')) continue;
        const bookId = file.slice(0, -5);
        if (!isSafeBookId(bookId)) continue;
        const src = path.join(stagedBooksDir, file);
        if (!fs.lstatSync(src).isFile()) continue;
        try {
          const parsedBook = JSON.parse(fs.readFileSync(src, 'utf-8'));
          if (parsedBook && parsedBook.id) {
            db.saveBook(parsedBook);
            restoredBooks++;
          }
        } catch (err) {
          console.warn(`[Restore] Skipping corrupted book file ${file}:`, err);
        }
      }
    }

    // Also copy persistent key/user/setting mirrors if present and target doesn't exist
    for (const extraName of ['persistent_keys.json', 'persistent_users.json', 'persistent_settings.json']) {
      const src = path.join(stageDir, extraName);
      const dst = path.join(dataDir, extraName);
      if (fs.existsSync(src) && fs.lstatSync(src).isFile() && !fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
      }
    }

    return {
      success: true,
      message: `پشتیبان فشرده با موفقیت بازیابی شد (${restoredBooks} کتاب، ${restoredUsers} کاربر، ${restoredAssets} تصویر).`,
      stats: {
        books: restoredBooks,
        users: restoredUsers,
        assets: restoredAssets,
      },
    };
  } finally {
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {}
  }
}

export async function finalizeRestoreSession(sessionId: string): Promise<{
  success: boolean;
  message: string;
  stats: Record<string, number>;
}> {
  if (!SESSION_ID_REGEX.test(sessionId)) {
    throw new Error('شناسه نشست بازیابی نامعتبر است.');
  }
  const sess = restoreSessions.get(sessionId);
  if (!sess || !fs.existsSync(sess.filePath)) {
    throw new Error('نشست بازیابی یافت نشد یا منقضی شده است.');
  }

  try {
    const stat = fs.statSync(sess.filePath);
    if (stat.size === 0) {
      throw new Error('فایل پشتیبان خالی است.');
    }

    // Detect file magic bytes (gzip: 0x1f 0x8b)
    const fd = fs.openSync(sess.filePath, 'r');
    const header = Buffer.alloc(4);
    fs.readSync(fd, header, 0, 4, 0);
    fs.closeSync(fd);

    const isGzip = header[0] === 0x1f && header[1] === 0x8b;

    if (isGzip) {
      // Distinguish between .tar.gz archive vs .json.gz
      const lowerName = sess.fileName.toLowerCase();
      let isTarArchive = lowerName.endsWith('.tar.gz') || lowerName.endsWith('.tgz');

      if (!isTarArchive) {
        // Peek first decompressed byte to see if it starts with '{' (JSON) or tar header
        const firstBytes = await new Promise<Buffer>((resolve, reject) => {
          const gunzip = zlib.createGunzip();
          const rs = fs.createReadStream(sess.filePath);
          const chunks: Buffer[] = [];
          let total = 0;
          gunzip.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            total += chunk.length;
            if (total >= 32) {
              rs.destroy();
              gunzip.destroy();
              resolve(Buffer.concat(chunks));
            }
          });
          gunzip.on('end', () => resolve(Buffer.concat(chunks)));
          gunzip.on('error', reject);
          rs.pipe(gunzip);
        });
        const firstChar = firstBytes.toString('utf-8').trimStart()[0];
        isTarArchive = firstChar !== '{' && firstChar !== '[';
      }

      if (isTarArchive) {
        return await restoreFromTarGzFile(sess.filePath);
      }

      // Gzipped JSON backup
      const gunzippedRaw = zlib.gunzipSync(fs.readFileSync(sess.filePath)).toString('utf-8');
      const parsed = JSON.parse(gunzippedRaw);
      return db.importBackup(parsed);
    }

    // Plain JSON backup
    const rawJson = fs.readFileSync(sess.filePath, 'utf-8');
    const parsed = JSON.parse(rawJson);
    return db.importBackup(parsed);
  } finally {
    try {
      if (fs.existsSync(sess.filePath)) fs.unlinkSync(sess.filePath);
    } catch {}
    restoreSessions.delete(sessionId);
  }
}

/**
 * Streams a compressed .tar.gz backup directly from disk without buffering books in Node RAM.
 */
export function streamArchiveBackupToResponse(res: Response, options: { includeAssets?: boolean } = {}) {
  const includeAssets = options.includeAssets !== false;
  const dataDir = db.getDataDirPath();
  const dateStr = new Date().toISOString().split('T')[0];
  const suffix = includeAssets ? 'full' : 'light';
  const fileName = `book-translator-backup-${suffix}-${dateStr}.tar.gz`;

  // Ensure disk state is flushed & build list of existing top-level items to archive
  const candidateEntries = [
    'database.json',
    'books',
    'persistent_keys.json',
    'persistent_users.json',
    'persistent_settings.json',
  ];
  if (includeAssets) {
    candidateEntries.push('assets');
  }

  const existingEntries = candidateEntries.filter((entry) => fs.existsSync(path.join(dataDir, entry)));
  if (existingEntries.length === 0) {
    res.status(404).json({ error: 'داده‌ای برای پشتیبان‌گیری یافت نشد.' });
    return;
  }

  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Backup-Format', 'tar.gz');

  const tarArgs = ['-czf', '-', '--exclude=*.tmp', '-C', dataDir, ...existingEntries];
  const tarProc = spawn('tar', tarArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderrBuf = '';
  tarProc.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf-8');
  });

  tarProc.stdout.pipe(res);

  tarProc.on('error', (err) => {
    console.error('[Backup] tar spawn error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'خطا در شروع پشتیبان‌گیری فشرده.' });
    } else {
      res.end();
    }
  });

  tarProc.on('close', (code) => {
    if (code !== 0 && code !== null) {
      console.warn(`[Backup] tar exited with code ${code}: ${stderrBuf}`);
    }
  });

  res.on('close', () => {
    if (!tarProc.killed) {
      try {
        tarProc.kill('SIGTERM');
      } catch {}
    }
  });
}

/**
 * Streams a compact JSON (optionally gzipped) backup one book at a time without loading all books into RAM.
 */
export async function streamJsonBackupToResponse(res: Response, options: { gzip?: boolean } = {}) {
  const useGzip = Boolean(options.gzip);
  const dateStr = new Date().toISOString().split('T')[0];
  const fileName = useGzip
    ? `book-translator-backup-${dateStr}.json.gz`
    : `book-translator-backup-${dateStr}.json`;

  const metaPayload = db.getMetadataBackupPayload();
  const bookMetas = db.getBooks();

  res.setHeader('Content-Type', useGzip ? 'application/gzip' : 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.setHeader('Cache-Control', 'no-store');

  const outStream: NodeJS.WritableStream = useGzip ? zlib.createGzip({ level: 6 }) : res;
  if (useGzip) {
    (outStream as zlib.Gzip).pipe(res);
  }

  const writeAsync = (chunk: string) =>
    new Promise<void>((resolve, reject) => {
      const ok = outStream.write(chunk, 'utf-8', (err) => {
        if (err) reject(err);
      });
      if (ok) {
        resolve();
      } else {
        outStream.once('drain', resolve);
      }
    });

  try {
    const envelopeHeader = JSON.stringify({
      version: metaPayload.version,
      exportedAt: metaPayload.exportedAt,
      stats: metaPayload.stats,
      data: {
        ...metaPayload.data,
        books: '__BOOKS_PLACEHOLDER__',
      },
    });
    const [prefix, suffix] = envelopeHeader.split('"__BOOKS_PLACEHOLDER__"');
    await writeAsync(prefix + '[');

    let first = true;
    for (const meta of bookMetas) {
      const fullBook = db.getBookById(meta.id) || meta;
      const serialized = JSON.stringify(fullBook);
      await writeAsync((first ? '' : ',') + serialized);
      first = false;
      // Yield event loop periodically so server stays responsive during large backups
      await new Promise((r) => setImmediate(r));
    }

    await writeAsync(']' + suffix);
    outStream.end();
  } catch (err) {
    console.error('[Backup] Streaming JSON backup failed:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'خطا در تولید فایل پشتیبان.' });
    } else {
      outStream.end();
    }
  }
}
