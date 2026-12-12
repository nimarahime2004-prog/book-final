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

export async function handleStartProtectedPdf(req: Request, res: Response) {
  try {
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
  const body = req.body || {};
  const sessionId = validateSessionId(body.sessionId);
  if (!sessionId) {
    return res.status(400).json({ error: 'شناسه جلسه نامعتبر است.' });
  }

  const sessionDir = getSessionDir(sessionId);
  if (!fs.existsSync(sessionDir)) {
    return res.status(404).json({ error: 'جلسه ساخت PDF یافت نشد.' });
  }

  try {
    const metaRaw = await fs.promises.readFile(path.join(sessionDir, 'meta.json'), 'utf8');
    const meta: SessionMeta = JSON.parse(metaRaw);

    const files = await fs.promises.readdir(sessionDir);
    const pageMetaFiles = files
      .filter((f) => /^page_\d+\.json$/.test(f))
      .sort((a, b) => a.localeCompare(b));

    if (pageMetaFiles.length === 0) {
      return res.status(400).json({ error: 'هیچ صفحه‌ای برای ساخت PDF ارسال نشده است.' });
    }

    const pdfDoc = await PDFDocument.create();
    if (meta.title) pdfDoc.setTitle(meta.title);
    if (meta.author) pdfDoc.setAuthor(meta.author);
    if (meta.subject) pdfDoc.setSubject(meta.subject);
    pdfDoc.setCreator('Book Export Studio');
    pdfDoc.setProducer('Protected Read-Only Book Publisher');

    for (const mf of pageMetaFiles) {
      const entryRaw = await fs.promises.readFile(path.join(sessionDir, mf), 'utf8');
      const entry: PageEntryMeta = JSON.parse(entryRaw);
      const imgPath = path.join(sessionDir, entry.file);
      if (!fs.existsSync(imgPath)) continue;

      const imgBytes = await fs.promises.readFile(imgPath);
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

      // Immediately release source file from disk to minimize temp footprint on large books
      await fs.promises.unlink(imgPath).catch(() => {});
    }

    const rawPdfBytes = await pdfDoc.save({ useObjectStreams: false });
    const rawPdfPath = path.join(sessionDir, 'raw.pdf');
    const lockedPdfPath = path.join(sessionDir, 'locked.pdf');
    await fs.promises.writeFile(rawPdfPath, rawPdfBytes);

    let outputBuffer: Buffer = Buffer.from(rawPdfBytes);
    let isEncrypted = false;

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
        { timeout: 180000, maxBuffer: 1024 * 1024 }
      );

      if (fs.existsSync(lockedPdfPath)) {
        const lockedBytes = await fs.promises.readFile(lockedPdfPath);
        if (lockedBytes.length > 500) {
          outputBuffer = lockedBytes;
          isEncrypted = true;
        }
      }
    } catch (gsErr: any) {
      console.warn('Ghostscript encryption fallback (flattened rasterized PDF still non-editable):', gsErr?.message || gsErr);
    }

    const safeFileName = (meta.fileName || 'book-protected.pdf').replace(/["\r\n]/g, '');
    const encodedFileName = encodeURIComponent(safeFileName);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="book-protected.pdf"; filename*=UTF-8''${encodedFileName}`
    );
    res.setHeader('Content-Length', String(outputBuffer.length));
    res.setHeader('X-PDF-Protected', isEncrypted ? 'encrypted-128bit-rasterized' : 'rasterized');

    return res.send(outputBuffer);
  } catch (err: any) {
    console.error('Protected PDF finalize error:', err);
    return res.status(500).json({ error: err?.message || 'خطا در نهایی‌سازی PDF قفل‌شده.' });
  } finally {
    await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
  }
}
