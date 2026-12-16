import { PDFDocument } from 'pdf-lib';
import type { BookProject } from '../types.ts';
import { BOOK_THEMES, DEFAULT_DESIGN_CONFIG } from '../constants/themes.ts';
import { resolveApiUrl } from './aiClient.ts';
import {
  cleanChapterTitle,
  extractLeadingCoverImageFromChapters,
  groupChunksIntoChapters,
  sanitizeTranslatedHtml,
  type GroupedChapter,
} from './exporter.ts';
import {
  isStandardBookImageDimensions,
  findRepeatedLogoImageSrcs,
  isReferenceOrBibliographyChunk,
  resolveSideMarginMm,
} from './bookContentRules.ts';

export interface ProtectedPdfProgress {
  phase: 'preparing' | 'rendering' | 'uploading' | 'encrypting' | 'done';
  currentPage: number;
  totalEstimatedPages: number;
  message: string;
}

interface TrimDimensionsPt {
  widthPt: number;
  heightPt: number;
}

function getTrimDimensionsPt(trimSize?: string): TrimDimensionsPt {
  const mmToPt = 72 / 25.4;
  switch (trimSize) {
    case 'ruqai':
      return { widthPt: Math.round(145 * mmToPt * 100) / 100, heightPt: Math.round(215 * mmToPt * 100) / 100 };
    case 'vaziri':
      return { widthPt: Math.round(175 * mmToPt * 100) / 100, heightPt: Math.round(250 * mmToPt * 100) / 100 };
    case 'pocket':
      return { widthPt: Math.round(115 * mmToPt * 100) / 100, heightPt: Math.round(165 * mmToPt * 100) / 100 };
    case 'rahli':
    default:
      return { widthPt: Math.round(210 * mmToPt * 100) / 100, heightPt: Math.round(297 * mmToPt * 100) / 100 };
  }
}

function toPersianDigits(input: number | string): string {
  const map = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
  return String(input).replace(/\d/g, (d) => map[Number(d)] || d);
}

function isLatinOnlyText(text: string): boolean {
  const t = (text || '').trim();
  return /[A-Za-z]/.test(t) && !/[\u0600-\u06FF]/.test(t);
}

function resolveCanvasFontFamily(requested?: string): string {
  const f = (requested || 'Vazirmatn').trim();
  if (!f || f.toLowerCase().includes('vazirmatn')) {
    return `'Vazirmatn', 'Vazirmatn Medium', Tahoma, sans-serif`;
  }
  return `'${f}', 'Vazirmatn', Tahoma, sans-serif`;
}

async function ensureFontsLoaded(fontFamily?: string) {
  if (typeof document === 'undefined' || !document.fonts) return;
  try {
    const resolved = resolveCanvasFontFamily(fontFamily);
    await Promise.race([
      Promise.allSettled([
        document.fonts.ready,
        document.fonts.load(`400 16px ${resolved}`),
        document.fonts.load(`700 18px ${resolved}`),
        document.fonts.load(`400 16px 'Vazirmatn'`),
        document.fonts.load(`700 18px 'Vazirmatn'`),
      ]),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
  } catch {
    // ignore font preloading timeouts
  }
}

function getAuthHeaders(withJson = false): Record<string, string> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('auth_token') || '' : '';
  const headers: Record<string, string> = {};
  if (withJson) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

/**
 * Loads an image safely into an HTMLImageElement without tainting the HTML5 Canvas
 * (fetches relative /api/book-assets/... and remote URLs via Blob URL so canvas.toDataURL NEVER throws SecurityError).
 */
async function loadImageElement(src: string): Promise<HTMLImageElement | null> {
  if (!src) return null;
  const trimmed = src.trim();
  let objectUrlToRevoke: string | null = null;
  let effectiveSrc = trimmed;

  if (!trimmed.startsWith('data:image/') && !trimmed.startsWith('blob:')) {
    try {
      const fetchUrl = trimmed.startsWith('/') ? resolveApiUrl(trimmed) : trimmed;
      const res = await fetch(fetchUrl, {
        headers: trimmed.startsWith('/') ? getAuthHeaders(false) : undefined,
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob || blob.size < 16) return null;
      objectUrlToRevoke = URL.createObjectURL(blob);
      effectiveSrc = objectUrlToRevoke;
    } catch {
      return null;
    }
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (objectUrlToRevoke) {
        setTimeout(() => URL.revokeObjectURL(objectUrlToRevoke!), 5000);
      }
      resolve(img);
    };
    img.onerror = () => {
      if (objectUrlToRevoke) {
        URL.revokeObjectURL(objectUrlToRevoke);
      }
      resolve(null);
    };
    img.src = effectiveSrc;
  });
}

type FlowBlock =
  | { type: 'chapterHeader'; title: string; divider: string; isCompactRef?: boolean }
  | { type: 'h1' | 'h2' | 'h3'; text: string; isCompactRef?: boolean }
  | { type: 'p'; text: string; isCaption?: boolean; isCompactRef?: boolean }
  | { type: 'quote'; text: string }
  | { type: 'listItem'; text: string; bullet: string; isCompactRef?: boolean }
  | { type: 'hr' }
  | { type: 'image'; src: string; caption?: string };

function splitTextIntoParagraphs(raw: string): string[] {
  return (raw || '')
    .split(/\r?\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function extractBlocksFromHtml(rawHtml: string, isCompactRef = false): FlowBlock[] {
  const sanitized = sanitizeTranslatedHtml(rawHtml || '');
  if (!sanitized.trim()) return [];

  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${sanitized}</div>`, 'text/html');
  const root = doc.body.firstElementChild || doc.body;
  const blocks: FlowBlock[] = [];

  const getTextWithLineBreaks = (el: Element): string => {
    const clone = el.cloneNode(true) as Element;
    clone.querySelectorAll('br').forEach((br) => {
      br.replaceWith(doc.createTextNode('\n'));
    });
    return (clone.textContent || '').trim();
  };

  const walk = (node: Element) => {
    const tag = node.tagName.toLowerCase();

    if (tag === 'img') {
      const src = node.getAttribute('src')?.trim() || '';
      if (src) blocks.push({ type: 'image', src });
      return;
    }

    if (tag === 'figure') {
      const img = node.querySelector('img');
      const cap = node.querySelector('figcaption')?.textContent?.trim();
      const src = img?.getAttribute('src')?.trim() || '';
      if (src) {
        blocks.push({ type: 'image', src, caption: cap || undefined });
      }
      return;
    }

    if (tag === 'figcaption') {
      const t = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) blocks.push({ type: 'p', text: t, isCaption: true, isCompactRef });
      return;
    }

    if (tag === 'hr') {
      blocks.push({ type: 'hr' });
      return;
    }

    if (tag === 'h1') {
      const t = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) blocks.push({ type: 'h1', text: t, isCompactRef });
      return;
    }

    if (tag === 'h2') {
      const t = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) blocks.push({ type: 'h2', text: t, isCompactRef });
      return;
    }

    if (tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
      const t = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) blocks.push({ type: 'h3', text: t, isCompactRef });
      return;
    }

    if (tag === 'blockquote') {
      const lines = splitTextIntoParagraphs(getTextWithLineBreaks(node));
      lines.forEach((line) => blocks.push({ type: 'quote', text: line }));
      return;
    }

    if (tag === 'ul' || tag === 'ol') {
      const items = Array.from(node.children).filter((c) => c.tagName.toLowerCase() === 'li');
      items.forEach((li, idx) => {
        const t = (li.textContent || '').replace(/\s+/g, ' ').trim();
        if (t) {
          const bullet = tag === 'ol' ? `${toPersianDigits(idx + 1)}.` : '•';
          blocks.push({ type: 'listItem', text: t, bullet, isCompactRef });
        }
      });
      return;
    }

    if (tag === 'p') {
      // Check if p wraps an img
      const innerImgs = Array.from(node.querySelectorAll('img'));
      if (innerImgs.length > 0 && (node.textContent || '').trim().length === 0) {
        innerImgs.forEach((img) => {
          const src = img.getAttribute('src')?.trim() || '';
          if (src) blocks.push({ type: 'image', src });
        });
        return;
      }

      const lines = splitTextIntoParagraphs(getTextWithLineBreaks(node));
      lines.forEach((line) => blocks.push({ type: 'p', text: line, isCompactRef }));

      if (innerImgs.length > 0) {
        innerImgs.forEach((img) => {
          const src = img.getAttribute('src')?.trim() || '';
          if (src) blocks.push({ type: 'image', src });
        });
      }
      return;
    }

    if (tag === 'div' || tag === 'section' || tag === 'article' || tag === 'span') {
      const hasBlockChildren = Array.from(node.children).some((child) =>
        ['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'blockquote', 'figure', 'img', 'hr', 'section'].includes(
          child.tagName.toLowerCase()
        )
      );
      if (hasBlockChildren) {
        Array.from(node.children).forEach((child) => walk(child));
      } else {
        const lines = splitTextIntoParagraphs(getTextWithLineBreaks(node));
        lines.forEach((line) => blocks.push({ type: 'p', text: line, isCompactRef }));
      }
      return;
    }

    const fallbackText = (node.textContent || '').replace(/\s+/g, ' ').trim();
    if (fallbackText) {
      blocks.push({ type: 'p', text: fallbackText, isCompactRef });
    }
  };

  Array.from(root.children).forEach((child) => walk(child));
  if (blocks.length === 0) {
    const plain = (root.textContent || '').trim();
    splitTextIntoParagraphs(plain).forEach((line) => blocks.push({ type: 'p', text: line, isCompactRef }));
  }

  return blocks;
}

/**
 * Wraps words cleanly to fit maxWidth; returns array of { words, isLastLine }.
 */
function wrapWordsIntoLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): Array<{ words: string[]; isLastLine: boolean }> {
  const words = (text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const lines: string[][] = [];
  let current: string[] = [];

  for (const word of words) {
    const testLine = current.length === 0 ? word : `${current.join(' ')} ${word}`;
    if (ctx.measureText(testLine).width <= maxWidth || current.length === 0) {
      current.push(word);
    } else {
      lines.push(current);
      current = [word];
    }
  }
  if (current.length > 0) {
    lines.push(current);
  }

  return lines.map((w, idx) => ({
    words: w,
    isLastLine: idx === lines.length - 1,
  }));
}

interface TextCluster {
  text: string;
  isLatin: boolean;
  width: number;
}

function buildDirectionalClusters(ctx: CanvasRenderingContext2D, words: string[]): TextCluster[] {
  const clusters: TextCluster[] = [];
  const isLatinWord = (w: string) => /^[A-Za-z0-9][A-Za-z0-9.,:;'"\-/&]*$/.test(w);

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (isLatinWord(w) && /[A-Za-z]/.test(w)) {
      const latinSeq = [w];
      while (i + 1 < words.length && isLatinWord(words[i + 1])) {
        i++;
        latinSeq.push(words[i]);
      }
      const joined = latinSeq.join(' ');
      clusters.push({ text: joined, isLatin: true, width: ctx.measureText(joined).width });
    } else {
      clusters.push({ text: w, isLatin: false, width: ctx.measureText(w).width });
    }
  }
  return clusters;
}

/**
 * Draws a line of RTL Persian text.
 * Only justifies body paragraph lines that are NOT the last line and NOT headings/captions.
 */
function drawRtlLine(
  ctx: CanvasRenderingContext2D,
  words: string[],
  rightX: number,
  y: number,
  maxWidth: number,
  justify: boolean,
  isLastLine: boolean
) {
  const joined = words.join(' ');
  const normalWidth = ctx.measureText(joined).width;

  const shouldJustify =
    justify &&
    !isLastLine &&
    words.length >= 3 &&
    normalWidth >= maxWidth * 0.56 &&
    normalWidth < maxWidth;

  if (!shouldJustify) {
    ctx.save();
    ctx.direction = isLatinOnlyText(joined) ? 'ltr' : 'rtl';
    ctx.textAlign = 'right';
    ctx.fillText(joined, rightX, y);
    ctx.restore();
    return;
  }

  const clusters = buildDirectionalClusters(ctx, words);
  if (clusters.length < 2) {
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'right';
    ctx.fillText(joined, rightX, y);
    ctx.restore();
    return;
  }

  const totalClustersWidth = clusters.reduce((sum, c) => sum + c.width, 0);
  const gapCount = clusters.length - 1;
  const spaceW = ctx.measureText(' ').width;
  const computedGap = (maxWidth - totalClustersWidth) / gapCount;

  // Guard against overly stretched rivers if a long token wrapped early
  if (computedGap > spaceW * 3.8 || computedGap < spaceW * 0.6) {
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'right';
    ctx.fillText(joined, rightX, y);
    ctx.restore();
    return;
  }

  let cursorRight = rightX;
  for (let i = 0; i < clusters.length; i++) {
    const cluster = clusters[i];
    ctx.save();
    ctx.direction = cluster.isLatin ? 'ltr' : 'rtl';
    ctx.textAlign = 'right';
    ctx.fillText(cluster.text, cursorRight, y);
    ctx.restore();
    cursorRight -= cluster.width + computedGap;
  }
}

function drawPageDecorations(
  ctx: CanvasRenderingContext2D,
  opts: {
    w: number;
    h: number;
    scale: number;
    pageBgColor: string;
    borderColor: string;
    accentColor: string;
    heading1Color: string;
    borderStyle: string;
    backgroundPattern: string;
    watermarkText: string;
    headerText: string;
    headerColor: string;
    footerText: string;
    footerColor: string;
    pageNumberText: string;
    fontFamily: string;
    topMarginPx: number;
    bottomMarginPx: number;
    sideMarginPx: number;
    isTitleOrCover?: boolean;
  }
) {
  const {
    w,
    h,
    scale,
    pageBgColor,
    borderColor,
    accentColor,
    heading1Color,
    borderStyle,
    backgroundPattern,
    watermarkText,
    headerText,
    headerColor,
    footerText,
    footerColor,
    pageNumberText,
    fontFamily,
    topMarginPx,
    bottomMarginPx,
    sideMarginPx,
    isTitleOrCover,
  } = opts;

  // 1. Background fill
  ctx.save();
  ctx.fillStyle = pageBgColor;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();

  // 2. Subtle Background Pattern
  if (backgroundPattern && backgroundPattern !== 'none') {
    ctx.save();
    ctx.strokeStyle = borderColor;
    ctx.globalAlpha = 0.08;
    ctx.lineWidth = 1.2 * scale;

    if (backgroundPattern === 'geometry') {
      const cx = w / 2;
      const cy = h / 2;
      const r1 = Math.min(w, h) * 0.28;
      ctx.beginPath();
      ctx.arc(cx, cy, r1, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, r1 * 0.72, 0, Math.PI * 2);
      ctx.stroke();
    } else if (backgroundPattern === 'arabesque') {
      const pad = 16 * scale;
      ctx.strokeRect(pad, pad, w - pad * 2, h - pad * 2);
      const r = 18 * scale;
      [
        [pad, pad],
        [w - pad, pad],
        [pad, h - pad],
        [w - pad, h - pad],
      ].forEach(([cx, cy]) => {
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.stroke();
      });
    } else if (backgroundPattern === 'parchment') {
      ctx.globalAlpha = 0.04;
      ctx.fillStyle = accentColor;
      ctx.fillRect(10 * scale, 10 * scale, w - 20 * scale, h - 20 * scale);
    }
    ctx.restore();
  }

  // 3. Page Border Frame (keep clear of text even on narrow user-defined margins)
  if (borderStyle && borderStyle !== 'none') {
    ctx.save();
    ctx.strokeStyle = borderColor;
    const inset1 = Math.min(9 * scale, Math.max(2 * scale, sideMarginPx - 4 * scale));
    const inset2 = Math.min(13 * scale, inset1 + 3.5 * scale);

    if (borderStyle === 'ornate_spiritual') {
      ctx.lineWidth = 2.0 * scale;
      ctx.strokeRect(inset1, inset1, w - inset1 * 2, h - inset1 * 2);
      ctx.lineWidth = 0.75 * scale;
      ctx.strokeRect(inset2, inset2, w - inset2 * 2, h - inset2 * 2);

      // Corner ornaments
      ctx.fillStyle = accentColor;
      const dotR = 2.6 * scale;
      [
        [inset1, inset1],
        [w - inset1, inset1],
        [inset1, h - inset1],
        [w - inset1, h - inset1],
      ].forEach(([cx, cy]) => {
        ctx.beginPath();
        ctx.arc(cx, cy, dotR, 0, Math.PI * 2);
        ctx.fill();
      });
    } else if (borderStyle === 'double_classic') {
      ctx.lineWidth = 1.6 * scale;
      ctx.strokeRect(inset1, inset1, w - inset1 * 2, h - inset1 * 2);
      ctx.lineWidth = 0.65 * scale;
      ctx.strokeRect(inset2 - 1 * scale, inset2 - 1 * scale, w - (inset2 - 1 * scale) * 2, h - (inset2 - 1 * scale) * 2);
    } else if (borderStyle === 'thin_modern') {
      ctx.lineWidth = 0.85 * scale;
      ctx.strokeRect(inset1 + 2 * scale, inset1 + 2 * scale, w - (inset1 + 2 * scale) * 2, h - (inset1 + 2 * scale) * 2);
    }
    ctx.restore();
  }

  // 4. Watermark (baked onto page cleanly, always crisp and readable)
  if (watermarkText.trim()) {
    const cleanWm = watermarkText.trim();
    const wmFontPt = cleanWm.length > 26 ? 20 : cleanWm.length > 16 ? 26 : 32;
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(-Math.PI / 4);
    ctx.globalAlpha = 0.17;
    ctx.fillStyle = heading1Color || accentColor;
    ctx.font = `700 ${Math.round(wmFontPt * scale)}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.direction = isLatinOnlyText(cleanWm) ? 'ltr' : 'rtl';
    ctx.fillText(cleanWm, 0, 0);
    ctx.restore();
  }

  if (isTitleOrCover) return;

  // 5. Running Header + crisp divider line below header
  if (headerText.trim()) {
    ctx.save();
    const headerLineY = Math.max(20 * scale, topMarginPx - 10 * scale);
    ctx.fillStyle = headerColor;
    ctx.font = `600 ${8.5 * scale}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.direction = isLatinOnlyText(headerText) ? 'ltr' : 'rtl';
    ctx.fillText(headerText.trim(), w / 2, headerLineY - 5 * scale);

    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 0.8 * scale;
    ctx.beginPath();
    ctx.moveTo(sideMarginPx, headerLineY);
    ctx.lineTo(w - sideMarginPx, headerLineY);
    ctx.stroke();
    ctx.restore();
  }

  // 6. Running Footer + crisp divider line above footer
  const cleanFooter = footerText.trim();
  const cleanPageNum = pageNumberText.trim();
  if (cleanFooter || cleanPageNum) {
    ctx.save();
    const footerLineY = h - Math.max(20 * scale, bottomMarginPx - 12 * scale);
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 0.8 * scale;
    ctx.beginPath();
    ctx.moveTo(sideMarginPx, footerLineY);
    ctx.lineTo(w - sideMarginPx, footerLineY);
    ctx.stroke();

    ctx.fillStyle = footerColor;
    ctx.font = `500 ${8.5 * scale}px ${fontFamily}`;
    ctx.textBaseline = 'top';
    const textY = footerLineY + 5 * scale;

    if (cleanFooter && cleanPageNum) {
      ctx.textAlign = 'center';
      ctx.direction = 'rtl';
      ctx.fillText(`${cleanFooter}  •  ${cleanPageNum}`, w / 2, textY);
    } else if (cleanFooter) {
      ctx.textAlign = 'center';
      ctx.direction = isLatinOnlyText(cleanFooter) ? 'ltr' : 'rtl';
      ctx.fillText(cleanFooter, w / 2, textY);
    } else if (cleanPageNum) {
      ctx.textAlign = 'center';
      ctx.direction = 'rtl';
      ctx.fillText(cleanPageNum, w / 2, textY);
    }
    ctx.restore();
  }
}

function drawCoverImageFullBleed(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  w: number,
  h: number
) {
  ctx.save();
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, w, h);

  const imgRatio = img.width / Math.max(1, img.height);
  const pageRatio = w / Math.max(1, h);

  let drawW = w;
  let drawH = h;
  let offsetX = 0;
  let offsetY = 0;

  if (imgRatio > pageRatio) {
    drawH = h;
    drawW = h * imgRatio;
    offsetX = (w - drawW) / 2;
  } else {
    drawW = w;
    drawH = w / imgRatio;
    offsetY = (h - drawH) / 2;
  }

  ctx.drawImage(img, offsetX, offsetY, drawW, drawH);
  ctx.restore();
}

function triggerBlobDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

/**
 * Generates a read-only, non-editable Protected PDF (flattened visual pages + 128-bit Ghostscript permissions lock).
 */
export async function downloadProtectedPdf(
  project: BookProject,
  options?: {
    pageRange?: { start?: number; end?: number };
    onProgress?: (progress: ProtectedPdfProgress) => void;
  }
): Promise<boolean> {
  const onProgress = options?.onProgress;
  const design = project.designConfig || DEFAULT_DESIGN_CONFIG;
  const theme = (design.themeId && BOOK_THEMES[design.themeId]) || BOOK_THEMES.spiritual;
  const customColors = design.customColors || {};

  const pageBgColor = customColors.pageBgColor || theme.pageBgColor || '#ffffff';
  const textColor = customColors.textColor || theme.textColor || '#1e293b';
  const heading1Color = customColors.heading1Color || theme.headingColor || '#1a365d';
  const heading2Color = customColors.heading2Color || theme.accentColor || '#2b6cb0';
  const heading3Color = customColors.heading3Color || theme.accentColor || '#2c5282';
  const headerColor = customColors.headerColor || theme.headingColor || '#475569';
  const footerColor = customColors.footerColor || textColor || '#64748b';
  const borderColor = customColors.borderColor || theme.borderColor || '#d4af37';
  const accentColor = customColors.accentColor || theme.accentColor || '#b45309';

  onProgress?.({
    phase: 'preparing',
    currentPage: 0,
    totalEstimatedPages: Math.max(10, project.chunks?.length || 10),
    message: 'درحال آماده‌سازی قلم‌ها و ساختار صفحات کتاب...',
  });

  await ensureFontsLoaded(design.fontFamily);

  // Ensure chunks are loaded from server if modal was opened on a lightweight shelf metadata item
  let effectiveChunks = project.chunks || [];
  const hasAnyTranslatedLocal = effectiveChunks.some(
    (c) => c && c.translatedHtml && c.translatedHtml.trim().length > 0
  );
  if (
    !hasAnyTranslatedLocal &&
    project.id &&
    project.id !== 'placeholder_book' &&
    !project.id.startsWith('sample_')
  ) {
    try {
      onProgress?.({
        phase: 'preparing',
        currentPage: 0,
        totalEstimatedPages: 12,
        message: 'درحال دریافت کامل صفحات کتاب از سرور...',
      });
      const bookRes = await fetch(resolveApiUrl(`/api/books/${project.id}`), {
        headers: getAuthHeaders(false),
      });
      if (bookRes.ok) {
        const bookData = await bookRes.json().catch(() => null);
        const fetchedChunks = bookData?.book?.chunks || bookData?.chunks;
        if (Array.isArray(fetchedChunks) && fetchedChunks.length > 0) {
          effectiveChunks = fetchedChunks;
        }
      }
    } catch {
      // proceed with whatever local chunks exist
    }
  }

  const fontFamilyCss = resolveCanvasFontFamily(design.fontFamily);
  const rawChapters: GroupedChapter[] = groupChunksIntoChapters(
    effectiveChunks,
    design.excludedChunkIds,
    options?.pageRange
  );

  const { coverImageSrc, chapters } = extractLeadingCoverImageFromChapters(
    rawChapters,
    design.coverPage?.coverImage
  );

  if (!coverImageSrc && chapters.length === 0) {
    throw new Error('هیچ محتوایی برای ساخت PDF قفل‌شده یافت نشد.');
  }

  const trimPt = getTrimDimensionsPt(design.trimSize);
  const scale = 2.0; // ~144 DPI -> crisp text & compact payload size for 100-400p books
  const canvasW = Math.round(trimPt.widthPt * scale);
  const canvasH = Math.round(trimPt.heightPt * scale);

  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('مرورگر امکان رندر گرافیکی Canvas را فراهم نکرد.');
  }

  const mmToPt = 72 / 25.4;
  const topMarginPt =
    (design.topMargin === 'compact'
      ? 13
      : design.topMargin === 'generous'
      ? 22
      : design.topMargin === 'extra_generous'
      ? 28
      : 16) * mmToPt;
  const bottomMarginPt = 17 * mmToPt;
  const sideMarginPt =
    resolveSideMarginMm(design.customSideMarginMm, design.pageMargin) * mmToPt;

  const topMarginPx = topMarginPt * scale;
  const bottomMarginPx = bottomMarginPt * scale;
  const sideMarginPx = sideMarginPt * scale;
  const contentWidth = canvasW - sideMarginPx * 2;
  const contentTopY = topMarginPx + 8 * scale;
  const contentBottomY = canvasH - bottomMarginPx - 8 * scale;

  const baseBodyPt = design.fontSize === 'small' ? 10.5 : design.fontSize === 'large' ? 13 : 11.5;
  const lineRatio = design.lineSpacing === 'compact' ? 1.65 : design.lineSpacing === 'relaxed' ? 2.2 : 1.9;
  const paraGapPx =
    (design.paragraphSpacing === 'compact'
      ? 9
      : design.paragraphSpacing === 'generous'
      ? 22
      : design.paragraphSpacing === 'relaxed'
      ? 17
      : 13) * scale;

  const h1Pt = (design.heading1Size || 22) * 0.85;
  const h2Pt = (design.heading2Size || 17) * 0.85;
  const h3Pt = (design.heading3Size || 14) * 0.85;
  const isJustified = design.textAlignment !== 'right';

  const rawHeaderParts = [design.headerText?.trim(), design.websiteUrl?.trim()].filter(Boolean) as string[];
  const headerLabel = design.showHeader === true ? rawHeaderParts.join(' • ') : '';
  const showPageNumbers = design.showPageNumbers !== false;
  const rawFooterParts = [design.footerText?.trim(), design.brandName?.trim()].filter(Boolean) as string[];
  const footerLabel = design.showFooter === true ? rawFooterParts.join(' • ') : '';

  const showTextTitlePage =
    design.showCoverPage !== false &&
    (!coverImageSrc || design.coverPage?.showTitlePageAfterCoverImage !== false);

  const bookTitle =
    design.coverPage?.title?.trim() || project.title?.trim() || project.originalTitle?.trim() || 'کتاب ترجمه‌شده';
  const rawOriginalSub =
    project.originalTitle &&
    project.originalTitle !== 'Untitled Book' &&
    project.originalTitle !== 'New Book' &&
    project.originalTitle !== project.title
      ? project.originalTitle
      : '';
  const bookSubtitle = (design.coverPage?.subtitle ?? rawOriginalSub).trim();
  const rawAuthor = project.author && project.author !== 'نامشخص' ? project.author : '';
  const bookAuthor = (design.coverPage?.author ?? rawAuthor).trim();
  const rawTranslator =
    project.translator &&
    project.translator !== 'سامانه هوشمند ترجمه کتاب' &&
    project.translator !== 'سامانه ترجمه'
      ? project.translator
      : '';
  const bookTranslator = (design.coverPage?.translator ?? rawTranslator).trim();
  const bookPublisher = (design.coverPage?.publisher || '').trim();
  const bookNote = (design.coverPage?.note || '').trim();

  const fileName = `${bookTitle.replace(/[/\\?%*:|"<>]/g, '_')}_محافظت_شده.pdf`;

  // Initialize server chunked session (if server unavailable, collect locally as fallback)
  let sessionId: string | null = null;
  let serverAvailable = true;
  try {
    const startRes = await fetch(resolveApiUrl('/api/export/protected-pdf/start'), {
      method: 'POST',
      headers: getAuthHeaders(true),
      body: JSON.stringify({
        fileName,
        title: bookTitle,
        author: bookAuthor,
        subject: bookSubtitle,
        pageWidthPt: trimPt.widthPt,
        pageHeightPt: trimPt.heightPt,
      }),
    });
    const startCt = startRes.headers.get('content-type') || '';
    if (startRes.ok && startCt.includes('application/json')) {
      const data = await startRes.json();
      sessionId = data.sessionId || null;
      if (!sessionId) serverAvailable = false;
    } else {
      serverAvailable = false;
    }
  } catch {
    serverAvailable = false;
  }

  // Keep each POST small (2 pages ~300KB) so Nginx default client_max_body_size (1MB) NEVER triggers 413
  const BATCH_SIZE = 2;
  let pendingBatch: Array<{ dataUrl: string; widthPt: number; heightPt: number }> = [];
  const fallbackLocalPages: string[] = [];
  let uploadedCount = 0;
  let renderedPagesCount = 0;
  const totalEst = Math.max(chapters.length * 2, effectiveChunks.length || 12);

  const postPagesToServer = async (
    startIdx: number,
    pagesToUpload: Array<{ dataUrl: string; widthPt: number; heightPt: number }>
  ): Promise<boolean> => {
    try {
      const res = await fetch(resolveApiUrl('/api/export/protected-pdf/append'), {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({
          sessionId,
          startIndex: startIdx,
          pages: pagesToUpload,
        }),
      });
      return res.ok;
    } catch {
      return false;
    }
  };

  const flushBatch = async (force = false) => {
    if (pendingBatch.length === 0) return;
    if (!force && pendingBatch.length < BATCH_SIZE) return;

    const batchToSend = pendingBatch;
    pendingBatch = [];

    if (serverAvailable && sessionId) {
      let ok = await postPagesToServer(uploadedCount, batchToSend);
      // If a 2-page batch failed (e.g. strict Nginx body limit or brief hiccup), retry 1 page at a time
      if (!ok && batchToSend.length > 1) {
        ok = true;
        for (let i = 0; i < batchToSend.length; i++) {
          const singleOk = await postPagesToServer(uploadedCount + i, [batchToSend[i]]);
          if (!singleOk) {
            ok = false;
            break;
          }
        }
      }

      if (!ok) {
        // Retry once more for single page before giving up on server
        if (batchToSend.length === 1) {
          await new Promise((r) => setTimeout(r, 400));
          ok = await postPagesToServer(uploadedCount, batchToSend);
        }
      }

      if (!ok) {
        if (uploadedCount === 0) {
          // Safe clean switch to client-side flattened assembly if server rejects uploads from page 1
          serverAvailable = false;
          sessionId = null;
          batchToSend.forEach((p) => fallbackLocalPages.push(p.dataUrl));
          uploadedCount += batchToSend.length;
          return;
        }
        throw new Error('خطا در ارسال صفحات PDF قفل‌شده به سرور. لطفاً مجدداً تلاش کنید.');
      }
      uploadedCount += batchToSend.length;
    } else {
      batchToSend.forEach((p) => fallbackLocalPages.push(p.dataUrl));
      uploadedCount += batchToSend.length;
    }
  };

  const pushCurrentCanvasPage = async () => {
    renderedPagesCount++;
    const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
    pendingBatch.push({
      dataUrl,
      widthPt: trimPt.widthPt,
      heightPt: trimPt.heightPt,
    });

    onProgress?.({
      phase: 'rendering',
      currentPage: renderedPagesCount,
      totalEstimatedPages: Math.max(totalEst, renderedPagesCount + 1),
      message: `درحال ساخت تصویر قفل‌شده صفحه ${toPersianDigits(renderedPagesCount)}...`,
    });

    await flushBatch(false);
    // Yield to browser UI thread every few pages so modal progress stays smooth
    if (renderedPagesCount % 2 === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
  };

  // =========================================================================
  // PAGE 1: Full-Bleed Book Cover Image (when present)
  // =========================================================================
  if (coverImageSrc) {
    const coverImgEl = await loadImageElement(coverImageSrc);
    if (coverImgEl) {
      drawCoverImageFullBleed(ctx, coverImgEl, canvasW, canvasH);
      await pushCurrentCanvasPage();
    }
  }

  // =========================================================================
  // PAGE 2 (or 1): Official Book Title Page
  // =========================================================================
  if (showTextTitlePage) {
    drawPageDecorations(ctx, {
      w: canvasW,
      h: canvasH,
      scale,
      pageBgColor,
      borderColor,
      accentColor,
      heading1Color,
      borderStyle: design.coverPage?.layout === 'modern_minimal' ? 'none' : design.borderStyle || 'ornate_spiritual',
      backgroundPattern: design.backgroundPattern || 'none',
      watermarkText: '',
      headerText: '',
      headerColor,
      footerText: '',
      footerColor,
      pageNumberText: '',
      fontFamily: fontFamilyCss,
      topMarginPx,
      bottomMarginPx,
      sideMarginPx,
      isTitleOrCover: true,
    });

    const isRightLayout = design.coverPage?.layout === 'right_aligned';
    const alignX = isRightLayout ? canvasW - sideMarginPx - 14 * scale : canvasW / 2;
    const textAlign: CanvasTextAlign = isRightLayout ? 'right' : 'center';
    let cursorY = canvasH * 0.24;

    if (design.coverPage?.showMotif !== false) {
      ctx.save();
      ctx.fillStyle = accentColor;
      ctx.font = `600 ${15 * scale}px ${fontFamilyCss}`;
      ctx.textAlign = textAlign;
      ctx.textBaseline = 'top';
      ctx.fillText('✤ ───── ❦ ───── ✤', alignX, cursorY);
      ctx.restore();
      cursorY += 36 * scale;
    }

    // Persian Main Title
    const titlePt = (design.coverPage?.titleSize || 28) * 0.85;
    ctx.save();
    ctx.fillStyle = design.coverPage?.titleColor || heading1Color;
    ctx.font = `800 ${titlePt * scale}px ${fontFamilyCss}`;
    ctx.textAlign = textAlign;
    ctx.textBaseline = 'top';
    ctx.direction = isLatinOnlyText(bookTitle) ? 'ltr' : 'rtl';
    const titleLines = wrapWordsIntoLines(ctx, bookTitle, contentWidth - 28 * scale);
    for (const line of titleLines) {
      ctx.fillText(line.words.join(' '), alignX, cursorY);
      cursorY += titlePt * 1.45 * scale;
    }
    ctx.restore();
    cursorY += 8 * scale;

    // English / Original Subtitle in its proper position with explicit LTR direction
    if (bookSubtitle) {
      const subPt = (design.coverPage?.subtitleSize || 14) * 0.9;
      const latinSub = isLatinOnlyText(bookSubtitle);
      ctx.save();
      ctx.fillStyle = design.coverPage?.subtitleColor || textColor;
      ctx.globalAlpha = 0.82;
      ctx.font = latinSub
        ? `italic 600 ${subPt * scale}px Georgia, 'Times New Roman', serif`
        : `600 ${subPt * scale}px ${fontFamilyCss}`;
      ctx.textAlign = textAlign;
      ctx.textBaseline = 'top';
      ctx.direction = latinSub ? 'ltr' : 'rtl';
      const subLines = wrapWordsIntoLines(ctx, bookSubtitle, contentWidth - 36 * scale);
      for (const line of subLines) {
        ctx.fillText(line.words.join(' '), alignX, cursorY);
        cursorY += subPt * 1.45 * scale;
      }
      ctx.restore();
      cursorY += 12 * scale;
    }

    if (design.coverPage?.showDivider !== false) {
      ctx.save();
      ctx.fillStyle = accentColor;
      ctx.font = `600 ${16 * scale}px ${fontFamilyCss}`;
      ctx.textAlign = textAlign;
      ctx.textBaseline = 'top';
      ctx.fillText('❖', alignX, cursorY);
      ctx.restore();
      cursorY += 34 * scale;
    }

    const authorPt = (design.coverPage?.authorSize || 13) * 0.95;
    if (bookAuthor) {
      ctx.save();
      ctx.fillStyle = design.coverPage?.authorColor || textColor;
      ctx.font = `700 ${authorPt * scale}px ${fontFamilyCss}`;
      ctx.textAlign = textAlign;
      ctx.textBaseline = 'top';
      ctx.direction = 'rtl';
      ctx.fillText(`نویسنده: ${bookAuthor}`, alignX, cursorY);
      ctx.restore();
      cursorY += authorPt * 1.75 * scale;
    }

    if (bookTranslator) {
      ctx.save();
      ctx.fillStyle = textColor;
      ctx.globalAlpha = 0.85;
      ctx.font = `500 ${11.5 * scale}px ${fontFamilyCss}`;
      ctx.textAlign = textAlign;
      ctx.textBaseline = 'top';
      ctx.direction = 'rtl';
      ctx.fillText(`ترجمه و نگارش: ${bookTranslator}`, alignX, cursorY);
      ctx.restore();
      cursorY += 22 * scale;
    }

    if (bookPublisher) {
      ctx.save();
      ctx.fillStyle = headerColor;
      ctx.font = `700 ${11.5 * scale}px ${fontFamilyCss}`;
      ctx.textAlign = textAlign;
      ctx.textBaseline = 'top';
      ctx.direction = isLatinOnlyText(bookPublisher) ? 'ltr' : 'rtl';
      ctx.fillText(bookPublisher, alignX, cursorY);
      ctx.restore();
    }

    if (bookNote) {
      ctx.save();
      ctx.fillStyle = footerColor;
      ctx.globalAlpha = 0.72;
      ctx.font = `500 ${9.5 * scale}px ${fontFamilyCss}`;
      ctx.textAlign = textAlign;
      ctx.textBaseline = 'bottom';
      ctx.direction = 'rtl';
      ctx.fillText(bookNote, alignX, canvasH - bottomMarginPx - 14 * scale);
      ctx.restore();
    }

    await pushCurrentCanvasPage();
  }

  // =========================================================================
  // BODY PAGES
  // =========================================================================
  let bodyPageNum = 0;
  let cursorY = contentTopY;
  let bodyPageStarted = false;

  const startBodyPage = () => {
    bodyPageNum++;
    bodyPageStarted = true;
    cursorY = contentTopY;
    drawPageDecorations(ctx, {
      w: canvasW,
      h: canvasH,
      scale,
      pageBgColor,
      borderColor,
      accentColor,
      heading1Color,
      borderStyle: design.borderStyle || 'ornate_spiritual',
      backgroundPattern: design.backgroundPattern || 'none',
      watermarkText: design.watermarkText || '',
      headerText: headerLabel,
      headerColor,
      footerText: footerLabel,
      footerColor,
      pageNumberText: showPageNumbers ? `صفحه ${toPersianDigits(bodyPageNum)}` : '',
      fontFamily: fontFamilyCss,
      topMarginPx,
      bottomMarginPx,
      sideMarginPx,
    });
  };

  const finishAndStartNextBodyPage = async () => {
    if (bodyPageStarted) {
      await pushCurrentCanvasPage();
    }
    startBodyPage();
  };

  const ensureSpaceOrPageBreak = async (neededPx: number) => {
    if (!bodyPageStarted) {
      startBodyPage();
      return;
    }
    if (cursorY + neededPx > contentBottomY) {
      await finishAndStartNextBodyPage();
    }
  };

  const rightX = canvasW - sideMarginPx;

  const allSectionHtmlsForLogos: string[] = [];
  for (const ch of chapters) {
    if (Array.isArray(ch.sections) && ch.sections.length > 0) {
      for (const s of ch.sections) allSectionHtmlsForLogos.push(s.html);
    } else if (ch.htmlContent) {
      allSectionHtmlsForLogos.push(ch.htmlContent);
    }
  }
  const repeatedLogos =
    allSectionHtmlsForLogos.length >= 3
      ? findRepeatedLogoImageSrcs(allSectionHtmlsForLogos, 3)
      : new Set<string>();

  for (let cIdx = 0; cIdx < chapters.length; cIdx++) {
    const chapter = chapters[cIdx];
    const cleanTitle = cleanChapterTitle(chapter.title);
    const allBlocks: FlowBlock[] = [];

    if (cleanTitle && cleanTitle !== 'متن کتاب') {
      allBlocks.push({
        type: 'chapterHeader',
        title: cleanTitle,
        divider: theme.dividerSymbol || '❦ ✤ ❦',
        isCompactRef: Boolean(chapter.isReferenceSection),
      });
    }

    const sectionItems =
      Array.isArray(chapter.sections) && chapter.sections.length > 0
        ? chapter.sections.map((s) => ({
            html: s.html,
            isRef: Boolean(
              chapter.isReferenceSection ||
                s.isReferenceSection ||
                isReferenceOrBibliographyChunk({ chapterTitle: cleanTitle, translatedHtml: s.html })
            ),
          }))
        : [
            {
              html: chapter.htmlContent || '',
              isRef: Boolean(
                chapter.isReferenceSection ||
                  isReferenceOrBibliographyChunk({ chapterTitle: cleanTitle, translatedHtml: chapter.htmlContent })
              ),
            },
          ];

    for (const secItem of sectionItems) {
      const parsed = extractBlocksFromHtml(secItem.html, secItem.isRef);
      allBlocks.push(...parsed);
    }

    if (allBlocks.length === 0) continue;

    // Continuous flow vs chapter-per-page break
    if (!bodyPageStarted) {
      startBodyPage();
    } else if (design.continuousFlow === false && cIdx > 0) {
      await finishAndStartNextBodyPage();
    } else if (cursorY > contentTopY + 20 * scale) {
      cursorY += 16 * scale;
      if (cursorY + 60 * scale > contentBottomY) {
        await finishAndStartNextBodyPage();
      }
    }

    for (const block of allBlocks) {
      if (block.type === 'chapterHeader') {
        const fontPx = (block.isCompactRef ? Math.min(h1Pt, 15.5) : h1Pt) * scale;
        const lineH = fontPx * (block.isCompactRef ? 1.35 : 1.45);
        ctx.font = `800 ${fontPx}px ${fontFamilyCss}`;
        const lines = wrapWordsIntoLines(ctx, block.title, contentWidth);
        const totalBlockH = lines.length * lineH + (block.isCompactRef ? 16 : 28) * scale;

        await ensureSpaceOrPageBreak(totalBlockH);

        ctx.save();
        ctx.fillStyle = heading1Color;
        ctx.font = `800 ${fontPx}px ${fontFamilyCss}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.direction = isLatinOnlyText(block.title) ? 'ltr' : 'rtl';
        for (const l of lines) {
          ctx.fillText(l.words.join(' '), canvasW / 2, cursorY);
          cursorY += lineH;
        }
        if (!block.isCompactRef) {
          ctx.fillStyle = accentColor;
          ctx.font = `600 ${11 * scale}px ${fontFamilyCss}`;
          ctx.fillText(block.divider, canvasW / 2, cursorY + 2 * scale);
          cursorY += 24 * scale;
        } else {
          cursorY += 8 * scale;
        }
        ctx.restore();
        continue;
      }

      if (block.type === 'h1') {
        const fontPx = (block.isCompactRef ? Math.min(h1Pt, 15) : h1Pt) * scale;
        const lineH = fontPx * (block.isCompactRef ? 1.35 : 1.45);
        ctx.font = `800 ${fontPx}px ${fontFamilyCss}`;
        const lines = wrapWordsIntoLines(ctx, block.text, contentWidth);
        await ensureSpaceOrPageBreak(lines.length * lineH + (block.isCompactRef ? 8 : 14) * scale);

        ctx.save();
        ctx.fillStyle = heading1Color;
        ctx.font = `800 ${fontPx}px ${fontFamilyCss}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.direction = isLatinOnlyText(block.text) ? 'ltr' : 'rtl';
        for (const l of lines) {
          ctx.fillText(l.words.join(' '), canvasW / 2, cursorY);
          cursorY += lineH;
        }
        cursorY += (block.isCompactRef ? 5 : 10) * scale;
        ctx.restore();
        continue;
      }

      if (block.type === 'h2' || block.type === 'h3') {
        const baseHeadingPt = block.type === 'h2' ? h2Pt : h3Pt;
        const fontPx = (block.isCompactRef ? Math.min(baseHeadingPt, 12.5) : baseHeadingPt) * scale;
        const lineH = fontPx * (block.isCompactRef ? 1.35 : 1.48);
        ctx.font = `700 ${fontPx}px ${fontFamilyCss}`;
        const lines = wrapWordsIntoLines(ctx, block.text, contentWidth);
        await ensureSpaceOrPageBreak(lines.length * lineH + (block.isCompactRef ? 6 : 10) * scale);

        ctx.save();
        ctx.fillStyle = block.type === 'h2' ? heading2Color : heading3Color;
        ctx.font = `700 ${fontPx}px ${fontFamilyCss}`;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'top';
        ctx.direction = isLatinOnlyText(block.text) ? 'ltr' : 'rtl';
        // Headings are NEVER justified
        for (const l of lines) {
          ctx.fillText(l.words.join(' '), rightX, cursorY);
          cursorY += lineH;
        }
        cursorY += (block.isCompactRef ? 3 : 6) * scale;
        ctx.restore();
        continue;
      }

      if (block.type === 'hr') {
        await ensureSpaceOrPageBreak(18 * scale);
        ctx.save();
        ctx.strokeStyle = borderColor;
        ctx.lineWidth = 0.8 * scale;
        ctx.beginPath();
        ctx.moveTo(canvasW * 0.25, cursorY + 6 * scale);
        ctx.lineTo(canvasW * 0.75, cursorY + 6 * scale);
        ctx.stroke();
        ctx.restore();
        cursorY += 16 * scale;
        continue;
      }

      if (block.type === 'image') {
        if (repeatedLogos.has(block.src.trim())) continue;
        const imgEl = await loadImageElement(block.src);
        if (!imgEl || !isStandardBookImageDimensions(imgEl.width, imgEl.height)) continue;

        const maxImgW = contentWidth * 0.92;
        const maxImgH = (contentBottomY - contentTopY) * 0.62;
        let drawW = imgEl.width * (scale / 1.5);
        let drawH = imgEl.height * (scale / 1.5);

        if (drawW > maxImgW) {
          const r = maxImgW / drawW;
          drawW = maxImgW;
          drawH *= r;
        }
        if (drawH > maxImgH) {
          const r = maxImgH / drawH;
          drawH = maxImgH;
          drawW *= r;
        }

        const captionExtra = block.caption ? 20 * scale : 0;
        await ensureSpaceOrPageBreak(drawH + captionExtra + 14 * scale);

        ctx.save();
        ctx.drawImage(imgEl, (canvasW - drawW) / 2, cursorY, drawW, drawH);
        cursorY += drawH + 6 * scale;

        if (block.caption) {
          ctx.fillStyle = footerColor;
          ctx.font = `italic 500 ${9 * scale}px ${fontFamilyCss}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.direction = isLatinOnlyText(block.caption) ? 'ltr' : 'rtl';
          ctx.fillText(block.caption, canvasW / 2, cursorY);
          cursorY += 16 * scale;
        }
        cursorY += 8 * scale;
        ctx.restore();
        continue;
      }

      if (block.type === 'quote') {
        const fontPx = (baseBodyPt - 0.5) * scale;
        const lineH = fontPx * lineRatio;
        const quotePadRight = 14 * scale;
        const quotePadLeft = 10 * scale;
        const innerW = contentWidth - quotePadRight - quotePadLeft;
        ctx.font = `italic 500 ${fontPx}px ${fontFamilyCss}`;
        const lines = wrapWordsIntoLines(ctx, block.text, innerW);

        // Split long quote across pages cleanly
        let lineIdx = 0;
        while (lineIdx < lines.length) {
          await ensureSpaceOrPageBreak(lineH + 8 * scale);
          const availLines = Math.max(1, Math.floor((contentBottomY - cursorY - 8 * scale) / lineH));
          const slice = lines.slice(lineIdx, lineIdx + availLines);
          const boxH = slice.length * lineH + 10 * scale;

          ctx.save();
          ctx.fillStyle = `${borderColor}22`;
          ctx.fillRect(sideMarginPx, cursorY, contentWidth, boxH);
          ctx.fillStyle = accentColor;
          ctx.fillRect(rightX - 3.5 * scale, cursorY, 3.5 * scale, boxH);

          ctx.fillStyle = textColor;
          ctx.font = `italic 500 ${fontPx}px ${fontFamilyCss}`;
          ctx.textBaseline = 'top';
          let y = cursorY + 5 * scale;
          for (const l of slice) {
            drawRtlLine(ctx, l.words, rightX - quotePadRight, y, innerW, isJustified, l.isLastLine);
            y += lineH;
          }
          ctx.restore();
          cursorY += boxH + 6 * scale;
          lineIdx += slice.length;
        }
        cursorY += 6 * scale;
        continue;
      }

      if (block.type === 'listItem') {
        const isRefItem = Boolean(block.isCompactRef);
        const fontPx = (isRefItem ? 8.2 : baseBodyPt) * scale;
        const lineH = fontPx * (isRefItem ? 1.36 : lineRatio);
        const indentPx = (isRefItem ? 14 : 18) * scale;
        const innerW = contentWidth - indentPx;
        ctx.font = `400 ${fontPx}px ${fontFamilyCss}`;
        const lines = wrapWordsIntoLines(ctx, block.text, innerW);

        for (let idx = 0; idx < lines.length; idx++) {
          await ensureSpaceOrPageBreak(lineH + 2 * scale);
          ctx.save();
          ctx.fillStyle = textColor;
          ctx.font = `400 ${fontPx}px ${fontFamilyCss}`;
          ctx.textBaseline = 'top';

          if (idx === 0) {
            ctx.fillStyle = accentColor;
            ctx.font = `700 ${fontPx}px ${fontFamilyCss}`;
            ctx.textAlign = 'right';
            ctx.direction = 'rtl';
            ctx.fillText(block.bullet, rightX, cursorY);
            ctx.fillStyle = textColor;
            ctx.font = `400 ${fontPx}px ${fontFamilyCss}`;
          }

          drawRtlLine(ctx, lines[idx].words, rightX - indentPx, cursorY, innerW, isRefItem ? false : isJustified, lines[idx].isLastLine);
          ctx.restore();
          cursorY += lineH;
        }
        cursorY += isRefItem ? 2.5 * scale : Math.max(4 * scale, paraGapPx * 0.45);
        continue;
      }

      // Standard Body Paragraph (<p>), Caption, or Compact Reference Entry
      if (block.type !== 'p') continue;
      const isCaption = Boolean(block.isCaption);
      const isRefPara = Boolean(block.isCompactRef) && !isCaption;
      const fontPx = (isCaption ? 9.5 : isRefPara ? 8.2 : baseBodyPt) * scale;
      const lineH = fontPx * (isCaption ? 1.55 : isRefPara ? 1.36 : lineRatio);
      ctx.font = `${isCaption ? 'italic 500' : '400'} ${fontPx}px ${fontFamilyCss}`;
      const lines = wrapWordsIntoLines(ctx, block.text, contentWidth);

      for (let i = 0; i < lines.length; i++) {
        await ensureSpaceOrPageBreak(lineH + 2 * scale);
        ctx.save();
        ctx.fillStyle = isCaption ? footerColor : textColor;
        ctx.font = `${isCaption ? 'italic 500' : '400'} ${fontPx}px ${fontFamilyCss}`;
        ctx.textBaseline = 'top';

        if (isCaption) {
          ctx.textAlign = 'center';
          ctx.direction = isLatinOnlyText(block.text) ? 'ltr' : 'rtl';
          ctx.fillText(lines[i].words.join(' '), canvasW / 2, cursorY);
        } else {
          drawRtlLine(
            ctx,
            lines[i].words,
            rightX,
            cursorY,
            contentWidth,
            isRefPara ? false : isJustified,
            lines[i].isLastLine
          );
        }
        ctx.restore();
        cursorY += lineH;
      }
      cursorY += isCaption ? 10 * scale : isRefPara ? 3 * scale : paraGapPx;
    }
  }

  if (bodyPageStarted) {
    await pushCurrentCanvasPage();
  }

  onProgress?.({
    phase: 'uploading',
    currentPage: renderedPagesCount,
    totalEstimatedPages: renderedPagesCount,
    message: `درحال ارسال آخرین صفحات (${toPersianDigits(renderedPagesCount)} صفحه)...`,
  });

  await flushBatch(true);

  if (serverAvailable && sessionId) {
    onProgress?.({
      phase: 'encrypting',
      currentPage: renderedPagesCount,
      totalEstimatedPages: renderedPagesCount,
      message: 'درحال رمزنگاری ۱۲۸-بیتی و قفل‌گذاری فایل PDF علیه هرگونه ویرایش...',
    });

    const finRes = await fetch(resolveApiUrl('/api/export/protected-pdf/finalize'), {
      method: 'POST',
      headers: getAuthHeaders(true),
      body: JSON.stringify({ sessionId, totalPages: renderedPagesCount, async: true }),
    });

    const finCt = finRes.headers.get('content-type') || '';
    if (finRes.ok && finCt.includes('application/pdf')) {
      // Legacy synchronous binary response
      const pdfBlob = await finRes.blob();
      triggerBlobDownload(pdfBlob, fileName);
    } else if (finRes.ok && finCt.includes('application/json')) {
      // Async job polling (zero Nginx 60s timeout even for 300+ page encrypted books!)
      const pollStart = Date.now();
      let consecutiveErrors = 0;
      let downloaded = false;

      while (Date.now() - pollStart < 360_000) {
        await new Promise((r) => setTimeout(r, 1100));
        let stRes: Response;
        try {
          stRes = await fetch(resolveApiUrl(`/api/export/protected-pdf/status/${sessionId}`), {
            headers: getAuthHeaders(false),
          });
        } catch {
          consecutiveErrors++;
          if (consecutiveErrors >= 5) {
            throw new Error('ارتباط با سرور هنگام رمزنگاری PDF قطع شد. لطفاً مجدداً امتحان کنید.');
          }
          continue;
        }

        const stCt = stRes.headers.get('content-type') || '';
        if (!stRes.ok || !stCt.includes('application/json')) {
          consecutiveErrors++;
          if (stRes.status === 404 || consecutiveErrors >= 5) {
            throw new Error('وضعیت رمزنگاری PDF در سرور یافت نشد. لطفاً مجدداً امتحان کنید.');
          }
          continue;
        }
        consecutiveErrors = 0;

        const stData = await stRes.json();
        if (stData.message) {
          onProgress?.({
            phase: 'encrypting',
            currentPage: renderedPagesCount,
            totalEstimatedPages: renderedPagesCount,
            message: `${stData.message}${typeof stData.progressPercent === 'number' ? ` (${toPersianDigits(stData.progressPercent)}٪)` : ''}`,
          });
        }

        if (stData.status === 'completed') {
          const nativePdfUrl = resolveApiUrl(`/api/export/protected-pdf/download/${sessionId}`);
          const inlinePdfUrl = resolveApiUrl(`/api/export/protected-pdf/download/${sessionId}?inline=1`);

          const triggerNativePdfDownload = () => {
            const a = document.createElement('a');
            a.href = nativePdfUrl;
            a.download = fileName;
            a.rel = 'noopener';
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            setTimeout(() => a.remove(), 3000);
          };

          if (typeof stData.sizeBytes === 'number' && stData.sizeBytes > 15 * 1024 * 1024) {
            triggerNativePdfDownload();
            downloaded = true;
            break;
          }

          try {
            const dlRes = await fetch(inlinePdfUrl, {
              headers: getAuthHeaders(false),
            });
            const dlCt = dlRes.headers.get('content-type') || '';
            if (dlRes.ok && !dlCt.includes('text/html') && !dlCt.includes('application/json')) {
              const rawBlob = await dlRes.blob();
              if (rawBlob && rawBlob.size > 100) {
                triggerBlobDownload(new Blob([rawBlob], { type: 'application/pdf' }), fileName);
                downloaded = true;
                break;
              }
            }
          } catch (dlErr) {
            console.warn('Inline Protected PDF fetch interrupted, switching to native streaming download:', dlErr);
          }

          triggerNativePdfDownload();
          downloaded = true;
          break;
        }

        if (stData.status === 'failed') {
          throw new Error(stData.error || stData.message || 'خطا در رمزنگاری و نهایی‌سازی PDF قفل‌شده.');
        }
      }

      if (!downloaded) {
        throw new Error('زمان رمزنگاری فایل PDF بیش از حد طولانی شد. لطفاً کتاب را در دو بازه صفحه‌ای ذخیره کنید.');
      }
    } else {
      const errBody = finCt.includes('application/json') ? await finRes.json().catch(() => ({})) : {};
      throw new Error(errBody?.error || `خطا در رمزنگاری و نهایی‌سازی PDF قفل‌شده (${finRes.status}).`);
    }
  } else {
    // Pure client flattened fallback if server route unavailable
    const pdfDoc = await PDFDocument.create();
    pdfDoc.setTitle(bookTitle);
    if (bookAuthor) pdfDoc.setAuthor(bookAuthor);
    for (const dataUrl of fallbackLocalPages) {
      const base64 = dataUrl.split(',')[1];
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const img = await pdfDoc.embedJpg(bytes);
      const p = pdfDoc.addPage([trimPt.widthPt, trimPt.heightPt]);
      p.drawImage(img, { x: 0, y: 0, width: trimPt.widthPt, height: trimPt.heightPt });
    }
    const rawBytes = await pdfDoc.save();
    triggerBlobDownload(new Blob([new Uint8Array(rawBytes)], { type: 'application/pdf' }), fileName);
  }

  onProgress?.({
    phase: 'done',
    currentPage: renderedPagesCount,
    totalEstimatedPages: renderedPagesCount,
    message: `فایل PDF قفل‌شده و غیرقابل ویرایش (${toPersianDigits(renderedPagesCount)} صفحه) با موفقیت دانلود شد.`,
  });

  return true;
}
