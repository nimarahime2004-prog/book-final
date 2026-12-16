/**
 * Pure, dependency-free publishing rules shared across client, print, Word, and PDF exporters
 * and server import pipelines. Safe to run in both browser and Node.js.
 */

export const MIN_BOOK_IMAGE_SIDE_PX = 95;
export const MIN_BOOK_IMAGE_AREA_PX = 12000;
export const MAX_BOOK_IMAGE_ASPECT_RATIO = 4.5;

export function isStandardBookImageDimensions(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return false;
  }
  if (width < MIN_BOOK_IMAGE_SIDE_PX || height < MIN_BOOK_IMAGE_SIDE_PX) {
    return false;
  }
  if (width * height < MIN_BOOK_IMAGE_AREA_PX) {
    return false;
  }
  const ratio = Math.max(width / height, height / width);
  if (ratio > MAX_BOOK_IMAGE_ASPECT_RATIO) {
    return false;
  }
  return true;
}

export function isUniformFlatImageStats(channels: Array<{ mean: number; stdev: number }>): boolean {
  if (!Array.isArray(channels) || channels.length === 0) return true;
  const isSolidWhite = channels.every((c) => c.mean > 240 && c.stdev < 6.0);
  const isExtremeWhite = channels.every((c) => c.mean > 252);
  const isCompletelyFlatColor = channels.every((c) => c.stdev < 4.5);
  return isSolidWhite || isExtremeWhite || isCompletelyFlatColor;
}

/**
 * Finds image sources that repeat >= `threshold` times across distinct pages/chunks
 * (typical of publisher logos, running header stamps, chapter ornaments, and bullet icons).
 */
export function findRepeatedLogoImageSrcs(htmlStrings: string[], threshold = 3): Set<string> {
  const counts = new Map<string, number>();
  const imgRegex = /<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;

  for (const html of htmlStrings) {
    if (!html || !html.includes('<img')) continue;
    const seenInThisHtml = new Set<string>();
    imgRegex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = imgRegex.exec(html)) !== null) {
      const src = (m[1] || '').trim();
      if (!src || seenInThisHtml.has(src)) continue;
      seenInThisHtml.add(src);
      counts.set(src, (counts.get(src) || 0) + 1);
    }
  }

  const repeated = new Set<string>();
  for (const [src, count] of counts.entries()) {
    if (count >= threshold) {
      repeated.add(src);
    }
  }
  return repeated;
}

/**
 * Removes dark-card UI borders/backgrounds around embedded book illustrations so real images
 * sit cleanly on book paper and collapsed placeholders never print as dark grey pills.
 */
export function cleanEmbeddedImageWrappers(html: string): string {
  if (!html || typeof html !== 'string') return '';
  let out = html;

  // Unwrap the dark-mode wrapper <div class="inline-block p-2 rounded-2xl bg-slate-900/40 ...">...</div>
  out = out.replace(
    /<div\b[^>]*class=["'][^"']*bg-slate-900\/40[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi,
    '$1'
  );

  // Remove dark UI pill classes on <img> elements while keeping book-embedded-image class
  out = out.replace(/<img\b([^>]*)>/gi, (full, attrs: string) => {
    const cleaned = attrs
      .replace(/\bbg-slate-\S+/gi, '')
      .replace(/\bborder-slate-\S+/gi, '')
      .replace(/\brounded-2xl\b/gi, '')
      .replace(/\bshadow-lg\b/gi, '')
      .replace(/\bp-2\b/gi, '');
    return `<img${cleaned}>`;
  });

  return out;
}

/**
 * Strips dotted/dashed borders inside TOC & paragraph tags so table-of-contents lines
 * render cleanly without dotted underlines.
 */
export function stripDottedTocUnderlines(html: string): string {
  if (!html || typeof html !== 'string') return '';
  return html.replace(/<p\b([^>]*)>/gi, (full, attrs: string) => {
    if (!/border-bottom/i.test(attrs)) return full;
    const cleaned = attrs.replace(
      /border-bottom\s*:\s*[^;"]*?(?:dotted|dashed)[^;"]*;?/gi,
      ''
    );
    return `<p${cleaned}>`;
  });
}

/**
 * Removes specific disallowed image sources (e.g. repeated publisher logos or tiny icons)
 * along with their enclosing <figure> or .book-illustration-wrap wrapper.
 */
export function removeDisallowedImagesFromHtml(html: string, blockedSrcs: Set<string>): string {
  if (!html || !blockedSrcs || blockedSrcs.size === 0 || !html.includes('<img')) {
    return html;
  }

  let cleaned = html.replace(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi, (tag, src) => {
    return blockedSrcs.has((src || '').trim()) ? '' : tag;
  });

  cleaned = cleaned.replace(/<figure\b[^>]*>[\s\S]*?<\/figure>/gi, (fig) => {
    return /<img\b/i.test(fig) ? fig : '';
  });

  cleaned = cleaned.replace(
    /<div\b[^>]*class=["'][^"']*book-illustration-wrap[^"']*["'][^>]*>[\s\S]*?<\/div>/gi,
    (wrap) => (/<img\b/i.test(wrap) ? wrap : '')
  );

  return cleaned;
}

const REFERENCE_TITLE_KEYWORDS = [
  'references',
  'bibliography',
  'works cited',
  'further reading',
  'notes and references',
  'endnotes',
  'منابع',
  'مآخذ',
  'منابع و مآخذ',
  'فهرست منابع',
  'پی‌نوشت‌ها',
  'پی نوشت ها',
  'پاورقی‌ها',
  'یادداشت‌های پایانی',
  'کتاب‌نامه',
  'کتابنامه',
  'مراجع',
];

/**
 * Determines whether a book chunk is a Reference / Bibliography / Endnotes section
 * so exporters can render entries compactly (avoiding 50-page bloated reference spreads).
 */
export function isReferenceOrBibliographyChunk(chunk: {
  chapterTitle?: string;
  englishText?: string;
  translatedHtml?: string;
}): boolean {
  if (!chunk) return false;
  const title = (chunk.chapterTitle ? String(chunk.chapterTitle) : '').trim().toLowerCase();
  if (REFERENCE_TITLE_KEYWORDS.some((kw) => title.includes(kw))) {
    return true;
  }

  const rawContent = chunk.translatedHtml || chunk.englishText || '';
  if (!rawContent) return false;

  // Check top heading / first line for explicit References/Notes section header
  const firstSnippet = rawContent
    .slice(0, 600)
    .replace(/<[^>]+>/g, '\n')
    .trim()
    .toLowerCase();
  const firstLines = firstSnippet
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3);

  for (const line of firstLines) {
    if (
      line.length <= 60 &&
      REFERENCE_TITLE_KEYWORDS.some(
        (kw) =>
          line === kw ||
          line.startsWith(`${kw}:`) ||
          line.startsWith(`${kw} `) ||
          line.endsWith(` ${kw}`)
      )
    ) {
      return true;
    }
  }

  // Fallback citation-density heuristic for untitled PDF pages (e.g. "صفحه ۴۸۰") in Bibliography sections
  const plainLines = rawContent
    .replace(/<\/(?:p|div|li|h[1-6]|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .split(/\r?\n+/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  if (plainLines.length >= 4) {
    let citationLines = 0;
    let totalLen = 0;
    for (const line of plainLines) {
      totalLen += line.length;
      const isNumbered =
        /^(?:\[[0-9۰-۹]{1,4}\]|\([0-9۰-۹]{1,4}\)|[0-9۰-۹]{1,4}\s*[.\-–)])\s+\S/.test(line);
      const hasBibliographicMarker =
        /\b(?:pp?\.|vol\.|ed\.|eds\.|ibid|op\. cit|et al|isbn|doi|press|university|journal|صص|صفحه|جلد|انتشارات|چاپ|شابک)\b/i.test(
          line
        ) || /(?:19|20)[0-9]{2}[).,\s]/.test(line);
      if (isNumbered || (hasBibliographicMarker && line.length < 320)) {
        citationLines++;
      }
    }
    const avgLen = totalLen / plainLines.length;
    if (citationLines >= Math.max(4, Math.ceil(plainLines.length * 0.55)) && avgLen < 300) {
      return true;
    }
  }

  return false;
}

export function resolveSideMarginMm(
  customSideMarginMm?: number,
  pageMarginPreset?: 'compact' | 'normal' | 'generous'
): number {
  if (typeof customSideMarginMm === 'number' && Number.isFinite(customSideMarginMm)) {
    const clamped = Math.max(3, Math.min(25, customSideMarginMm));
    return Math.round(clamped * 2) / 2;
  }
  switch (pageMarginPreset) {
    case 'compact':
      return 4;
    case 'generous':
      return 14;
    case 'normal':
    default:
      return 7;
  }
}
