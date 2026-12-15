import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { Request, Response } from 'express';
import { PDFDocument } from 'pdf-lib';

const execFileAsync = promisify(execFile);

const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{8,80}$/;
const SESSION_TTL_MS = 30 * 60 * 1000;

interface SessionMeta {
  sessionId: string;
  fileName: string;
  title: string;
  author: string;
  subject: string;
  defaultWidthPt: number;
  defaultHeightPt: number;
  createdAt: number;
}

interface PageEntryMeta {
  index: number;
  file: string;
  ext: 'jpg' | 'png';
  widthPt: number;
  heightPt: number;
}

interface FinalizeJobStatus {
  sessionId: string;
  status: 'processing' | 'completed' | 'failed';
  progressPercent: number;
  message: string;
  error?: string;
  isEncrypted?: boolean;
  sizeBytes?: number;
  fileName?: string;
  updatedAt: number;
}

function getSessionDir(sessionId: string): string {
  return path.join(os.tmpdir(), `protected-pdf-${sessionId}`);
}

function validateSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return SESSION_ID_REGEX.test(trimmed) ? trimmed : null;
}

function scheduleCleanup(sessionDir: string) {
  const timer = setTimeout(() => {
    fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
  }, SESSION_TTL_MS);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
}

function cleanupStaleSessions() {
  try {
    const tmpRoot = os.tmpdir();
    const now = Date.now();
    const entries = fs.readdirSync(tmpRoot);
    for (const entry of entries) {
      if (!entry.startsWith('protected-pdf-')) continue;
      const fullPath = path.join(tmpRoot, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory() && now - stat.mtimeMs > SESSION_TTL_MS) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      } catch {}
    }
  } catch {}
}

function writeStatusAtomic(sessionDir: string, status: FinalizeJobStatus) {
  try {
    const statusPath = path.join(sessionDir, 'status.json');
    const tmpPath = `${statusPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(status), 'utf8');
    fs.renameSync(tmpPath, statusPath);
  } catch {}
}

function readStatus(sessionDir: string): FinalizeJobStatus | null {
  try {
    const statusPath = path.join(sessionDir, 'status.json');
    if (!fs.existsSync(statusPath)) return null;
    return JSON.parse(fs.readFileSync(statusPath, 'utf8')) as FinalizeJobStatus;
  } catch {
    return null;
  }
}

async function buildAndEncryptProtectedPdf(
  sessionDir: string,
  onProgress?: (percent: number, message: string) => void
): Promise<{
  finalPdfPath: string;
  fileName: string;
  sizeBytes: number;
  isEncrypted: boolean;
}> {
  const metaRaw = await fs.promises.readFile(path.join(sessionDir, 'meta.json'), 'utf8');
  const meta: SessionMeta = JSON.parse(metaRaw);

  const files = await fs.promises.readdir(sessionDir);
  const pageMetaFiles = files
    .filter((f) => /^page_\d+\.json$/.test(f))
    .sort((a, b) => a.localeCompare(b));

  if (pageMetaFiles.length === 0) {
    throw new Error('هیچ صفحه‌ای برای ساخت PDF ارسال نشده است.');
  }

  onProgress?.(10, `در حال تجمیع ${pageMetaFiles.length} صفحه در سند PDF...`);

  const pdfDoc = await PDFDocument.create();
  if (meta.title) pdfDoc.setTitle(meta.title);
  if (meta.author) pdfDoc.setAuthor(meta.author);
  if (meta.subject) pdfDoc.setSubject(meta.subject);
  pdfDoc.setCreator('Book Export Studio');
  pdfDoc.setProducer('Protected Read-Only Book Publisher');

  let embeddedPagesCount = 0;
  for (let i = 0; i < pageMetaFiles.length; i++) {
    const mf = pageMetaFiles[i];
    if (i > 0 && i % 8 === 0) {
      const pct = Math.min(68, 12 + Math.round((i / pageMetaFiles.length) * 56));
      onProgress?.(pct, `در حال چیدمان صفحه ${i + 1} از ${pageMetaFiles.length}...`);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    try {
      const entryRaw = await fs.promises.readFile(path.join(sessionDir, mf), 'utf8');
      const entry: PageEntryMeta = JSON.parse(entryRaw);
      const imgPath = path.join(sessionDir, entry.file);
      if (!fs.existsSync(imgPath)) continue;

      const imgBytes = await fs.promises.readFile(imgPath);
      if (imgBytes.length < 32) continue;

      const embeddedImg =
        entry.ext === 'png'
          ? await pdfDoc.embedPng(imgBytes)
          : await pdfDoc.embedJpg(imgBytes);

      const widthPt = entry.widthPt > 50 ? entry.widthPt : meta.defaultWidthPt;
      const heightPt = entry.heightPt > 50 ? entry.heightPt : meta.defaultHeightPt;

      const page = pdfDoc.addPage([widthPt, heightPt]);
      page.drawImage(embeddedImg, {
        x: 0,
        y: 0,
        width: widthPt,
        height: heightPt,
      });
      embeddedPagesCount++;

      // Immediately release source page image to keep temp disk footprint tiny on 100-400p books
      await fs.promises.unlink(imgPath).catch(() => {});
    } catch (pageErr: any) {
      console.warn(`[Protected PDF Skip Page ${mf}]:`, pageErr?.message || pageErr);
    }
  }

  if (embeddedPagesCount === 0) {
    throw new Error('هیچ صفحه معتبری برای تولید PDF قفل‌شده یافت نشد.');
  }

  onProgress?.(74, 'در حال بسته‌بندی فایل PDF اولیه...');
  const rawPdfBytes = await pdfDoc.save({ useObjectStreams: false });
  const rawPdfPath = path.join(sessionDir, 'raw.pdf');
  const lockedPdfPath = path.join(sessionDir, 'locked.pdf');
  const finalPdfPath = path.join(sessionDir, 'final.pdf');
  await fs.promises.writeFile(rawPdfPath, rawPdfBytes);

  let isEncrypted = false;
  onProgress?.(84, 'در حال اعمال رمزنگاری ۱۲۸-بیتی و قفل‌گذاری غیرقابل ویرایش...');

  const ownerPassword = crypto.randomBytes(20).toString('hex');
  try {
    await execFileAsync(
      'gs',
      [
        '-q',
        '-dNOPAUSE',
        '-dBATCH',
        '-sDEVICE=pdfwrite',
        '-dCompatibilityLevel=1.4',
        `-sOwnerPassword=${ownerPassword}`,
        '-dEncryptionR=3',
        '-dKeyLength=128',
        '-dPermissions=-3900',
        `-sOutputFile=${lockedPdfPath}`,
        rawPdfPath,
      ],
      { timeout: 240_000, maxBuffer: 2 * 1024 * 1024 }
    );

    if (fs.existsSync(lockedPdfPath)) {
      const stat = await fs.promises.stat(lockedPdfPath);
      if (stat.size > 500) {
        await fs.promises.rename(lockedPdfPath, finalPdfPath);
        await fs.promises.unlink(rawPdfPath).catch(() => {});
        isEncrypted = true;
      }
    }
  } catch (gsErr: any) {
    console.warn('Ghostscript encryption fallback (flattened rasterized PDF still non-editable):', gsErr?.message || gsErr);
  }

  if (!isEncrypted) {
    await fs.promises.rename(rawPdfPath, finalPdfPath);
  }

  const finalStat = await fs.promises.stat(finalPdfPath);
  onProgress?.(100, 'فایل PDF قفل‌شده و غیرقابل ویرایش آماده دانلود است.');

  return {
    finalPdfPath,
    fileName: meta.fileName || 'book-protected.pdf',
    sizeBytes: finalStat.size,
    isEncrypted,
  };
}

export async function handleStartProtectedPdf(req: Request, res: Response) {
  try {
    cleanupStaleSessions();
    const body = req.body || {};
    const sessionId = crypto.randomBytes(16).toString('hex');
    const sessionDir = getSessionDir(sessionId);

    await fs.promises.mkdir(sessionDir, { recursive: true });
    scheduleCleanup(sessionDir);

    const meta: SessionMeta = {
      sessionId,
      fileName: typeof body.fileName === 'string' && body.fileName.trim() ? body.fileName.trim() : 'book-protected.pdf',
      title: typeof body.title === 'string' ? body.title.trim() : '',
      author: typeof body.author === 'string' ? body.author.trim() : '',
      subject: typeof body.subject === 'string' ? body.subject.trim() : '',
      defaultWidthPt: Number(body.pageWidthPt) > 50 ? Number(body.pageWidthPt) : 411.02, // 145mm
      defaultHeightPt: Number(body.pageHeightPt) > 50 ? Number(body.pageHeightPt) : 609.45, // 215mm
      createdAt: Date.now(),
    };

    await fs.promises.writeFile(path.join(sessionDir, 'meta.json'), JSON.stringify(meta), 'utf8');

    return res.json({ success: true, sessionId });
  } catch (err: any) {
    console.error('Protected PDF start error:', err);
    return res.status(500).json({ error: 'خطا در آماده‌سازی جلسه ساخت PDF قفل‌شده.' });
  }
}

export async function handleAppendProtectedPdfPages(req: Request, res: Response) {
  try {
    const body = req.body || {};
    const sessionId = validateSessionId(body.sessionId);
    if (!sessionId) {
      return res.status(400).json({ error: 'شناسه جلسه نامعتبر است.' });
    }

    const sessionDir = getSessionDir(sessionId);
    if (!fs.existsSync(sessionDir)) {
      return res.status(404).json({ error: 'جلسه ساخت PDF منقضی شده یا یافت نشد.' });
    }

    const startIndex = Math.max(0, Number(body.startIndex) || 0);
    const pages = Array.isArray(body.pages) ? body.pages : [];
    if (pages.length === 0) {
      return res.json({ success: true, appended: 0 });
    }

    let appended = 0;
    for (let i = 0; i < pages.length; i++) {
      const item = pages[i];
      const dataUrl: string = typeof item === 'string' ? item : item?.dataUrl;
      if (!dataUrl || typeof dataUrl !== 'string') continue;

      const match = /^data:image\/(jpeg|jpg|png);base64,(.+)$/i.exec(dataUrl.trim());
      if (!match) continue;

      const ext: 'jpg' | 'png' = match[1].toLowerCase() === 'png' ? 'png' : 'jpg';
      const buffer = Buffer.from(match[2], 'base64');
      const pageIdx = startIndex + i;
      const padded = String(pageIdx).padStart(6, '0');
      const imgFilename = `page_${padded}.${ext}`;
      const metaFilename = `page_${padded}.json`;

      await fs.promises.writeFile(path.join(sessionDir, imgFilename), buffer);
      const entryMeta: PageEntryMeta = {
        index: pageIdx,
        file: imgFilename,
        ext,
        widthPt: Number(item?.widthPt) > 50 ? Number(item.widthPt) : 0,
        heightPt: Number(item?.heightPt) > 50 ? Number(item.heightPt) : 0,
      };
      await fs.promises.writeFile(path.join(sessionDir, metaFilename), JSON.stringify(entryMeta), 'utf8');
      appended++;
    }

    return res.json({ success: true, appended });
  } catch (err: any) {
    console.error('Protected PDF append error:', err);
    return res.status(500).json({ error: 'خطا در دریافت صفحات برای PDF قفل‌شده.' });
  }
}

export async function handleFinalizeProtectedPdf(req: Request, res: Response) {
  req.setTimeout(300_000);
  res.setTimeout(300_000);

  const body = req.body || {};
  const sessionId = validateSessionId(body.sessionId);
  if (!sessionId) {
    return res.status(400).json({ error: 'شناسه جلسه نامعتبر است.' });
  }

  const sessionDir = getSessionDir(sessionId);
  if (!fs.existsSync(sessionDir)) {
    return res.status(404).json({ error: 'جلسه ساخت PDF یافت نشد.' });
  }

  // Async background finalize mode (prevents Nginx 60s timeout on 100-400+ page books)
  if (body.async === true) {
    const existing = readStatus(sessionDir);
    if (existing && (existing.status === 'processing' || existing.status === 'completed')) {
      return res.status(202).json({ success: true, ...existing });
    }

    const initialStatus: FinalizeJobStatus = {
      sessionId,
      status: 'processing',
      progressPercent: 5,
      message: 'در حال شروع رمزنگاری و ساخت نهایی PDF قفل‌شده...',
      updatedAt: Date.now(),
    };
    writeStatusAtomic(sessionDir, initialStatus);

    setImmediate(async () => {
      try {
        const result = await buildAndEncryptProtectedPdf(sessionDir, (pct, msg) => {
          writeStatusAtomic(sessionDir, {
            sessionId,
            status: 'processing',
            progressPercent: pct,
            message: msg,
            updatedAt: Date.now(),
          });
        });

        writeStatusAtomic(sessionDir, {
          sessionId,
          status: 'completed',
          progressPercent: 100,
          message: 'فایل PDF قفل‌شده آماده دانلود است.',
          isEncrypted: result.isEncrypted,
          sizeBytes: result.sizeBytes,
          fileName: result.fileName,
          updatedAt: Date.now(),
        });
      } catch (err: any) {
        console.error(`[Protected PDF Async Finalize ${sessionId} Error]:`, err);
        writeStatusAtomic(sessionDir, {
          sessionId,
          status: 'failed',
          progressPercent: 0,
          message: err?.message || 'خطا در رمزنگاری و نهایی‌سازی PDF قفل‌شده.',
          error: err?.message || 'خطا در رمزنگاری و نهایی‌سازی PDF قفل‌شده.',
          updatedAt: Date.now(),
        });
      }
    });

    return res.status(202).json({ success: true, ...initialStatus });
  }

  // Synchronous direct mode (backward compatibility)
  try {
    const result = await buildAndEncryptProtectedPdf(sessionDir);
    const safeFileName = (result.fileName || 'book-protected.pdf').replace(/["\r\n]/g, '');
    const encodedFileName = encodeURIComponent(safeFileName);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="book-protected.pdf"; filename*=UTF-8''${encodedFileName}`
    );
    res.setHeader('Content-Length', String(result.sizeBytes));
    res.setHeader('X-PDF-Protected', result.isEncrypted ? 'encrypted-128bit-rasterized' : 'rasterized');

    const stream = fs.createReadStream(result.finalPdfPath);
    stream.on('close', () => {
      fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    });
    stream.on('error', (err) => {
      console.error('Protected PDF stream error:', err);
      fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
      if (!res.headersSent) {
        res.status(500).json({ error: 'خطا در ارسال فایل PDF قفل‌شده.' });
      } else {
        res.end();
      }
    });
    return stream.pipe(res);
  } catch (err: any) {
    console.error('Protected PDF finalize error:', err);
    await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    return res.status(500).json({ error: err?.message || 'خطا در نهایی‌سازی PDF قفل‌شده.' });
  }
}

export function handleGetProtectedPdfStatus(req: Request, res: Response) {
  const sessionId = validateSessionId(req.params.sessionId);
  if (!sessionId) {
    return res.status(400).json({ error: 'شناسه جلسه نامعتبر است.' });
  }
  const sessionDir = getSessionDir(sessionId);
  const status = readStatus(sessionDir);
  if (!status) {
    return res.status(404).json({ error: 'وضعیت ساخت PDF قفل‌شده یافت نشد یا منقضی شده است.' });
  }
  return res.json(status);
}

export function handleDownloadProtectedPdf(req: Request, res: Response) {
  req.setTimeout(0);
  res.setTimeout(0);

  const sessionId = validateSessionId(req.params.sessionId);
  if (!sessionId) {
    return res.status(400).json({ error: 'شناسه جلسه نامعتبر است.' });
  }
  const sessionDir = getSessionDir(sessionId);
  const status = readStatus(sessionDir);
  const finalPdfPath = path.join(sessionDir, 'final.pdf');

  if (!status || status.status !== 'completed' || !fs.existsSync(finalPdfPath)) {
    return res.status(404).json({ error: 'فایل PDF قفل‌شده آماده نشده یا منقضی شده است.' });
  }

  let exactSize = status.sizeBytes || 0;
  try {
    exactSize = fs.statSync(finalPdfPath).size;
  } catch {}

  const isInlineFetch = req.query.inline === '1' || req.query.inline === 'true';
  const safeFileName = (status.fileName || 'book-protected.pdf').replace(/["\r\n]/g, '');
  const encodedFileName = encodeURIComponent(safeFileName);

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('X-PDF-Protected', status.isEncrypted ? 'encrypted-128bit-rasterized' : 'rasterized');

  if (isInlineFetch) {
    res.setHeader('Content-Type', 'application/octet-stream');
  } else {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="book-protected.pdf"; filename*=UTF-8''${encodedFileName}`
    );
  }
  if (exactSize > 0) {
    res.setHeader('Content-Length', String(exactSize));
  }

  const stream = fs.createReadStream(finalPdfPath);
  stream.on('error', (err) => {
    console.error('[Download Protected PDF Stream Error]:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'خطا در ارسال فایل PDF قفل‌شده.' });
    } else {
      res.end();
    }
  });
  res.on('finish', () => {
    // Allow grace window for retries / native fallback before cleanup
    setTimeout(() => {
      fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    }, 120_000).unref?.();
  });
  return stream.pipe(res);
}
