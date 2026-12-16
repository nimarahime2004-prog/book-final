import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import type express from 'express';
import sharp from 'sharp';
import { db, type User } from './db.ts';
import { resolveImageSourceToBuffer } from './assetStore.ts';
import { BOOK_THEMES, DEFAULT_DESIGN_CONFIG } from '../src/constants/themes.ts';
import type { BookDesignConfig } from '../src/types.ts';
import {
  isStandardBookImageDimensions,
  isUniformFlatImageStats,
  findRepeatedLogoImageSrcs,
  removeDisallowedImagesFromHtml,
  cleanEmbeddedImageWrappers,
  stripDottedTocUnderlines,
  isReferenceOrBibliographyChunk,
  resolveSideMarginMm,
} from '../src/utils/bookContentRules.ts';

function getRequestUser(req: express.Request): User | null {
  const authHeader = req.headers.authorization;
  let token: string | undefined;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (req.query && typeof req.query.token === 'string') {
    token = req.query.token.trim();
  }
  if (token) {
    return db.getSessionUser(token);
  }
  return null;
}

function cleanChapterTitle(title: any): string {
  if (!title) return 'فصل کتاب';
  const str = typeof title === 'string' ? title : String(title);
  return (
    str
      .replace(/\s*[\(\[\{]\s*بخش\s*[0-9۰-۹IVXLCDMivxlcdm]+\s*[\)\]\}]/gi, '')
      .replace(/\s*[-–—|:]\s*بخش\s*[0-9۰-۹IVXLCDMivxlcdm]+/gi, '')
      .replace(/\s+بخش\s+[0-9۰-۹IVXLCDMivxlcdm]+$/gi, '')
      .replace(/\s*[\(\[\{]\s*(?:Part|Section|Chunk)\s*[0-9۰-۹IVXLCDMivxlcdm]+\s*[\)\]\}]/gi, '')
      .replace(/\s*[-–—|:]\s*(?:Part|Section|Chunk)\s*[0-9۰-۹IVXLCDMivxlcdm]+/gi, '')
      .trim() || 'فصل کتاب'
  );
}

function cleanFontFamily(fontName: string = 'Vazirmatn'): string {
  if (!fontName) return 'Vazirmatn';
  return fontName.replace(/\s+(Medium|Regular|Bold|Light|SemiBold|Black)$/i, '').trim() || 'Vazirmatn';
}

function createFontDef(fontName: string = 'Vazirmatn') {
  const family = cleanFontFamily(fontName);
  return {
    name: family,
    cs: family,
    ascii: family,
    hAnsi: family,
    eastAsia: family,
  };
}

function normalizeHex(hex: string | undefined, fallback: string): string {
  if (!hex || typeof hex !== 'string') return fallback;
  const cleaned = hex.replace('#', '').trim().toUpperCase();
  if (/^[0-9A-F]{6}$/.test(cleaned)) return cleaned;
  if (/^[0-9A-F]{3}$/.test(cleaned)) {
    return cleaned
      .split('')
      .map(c => c + c)
      .join('');
  }
  return fallback;
}

function stripIllegalXmlChars(input: string): string {
  if (!input) return '';
  // Remove XML 1.0 illegal control characters (0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F, 0xFFFE, 0xFFFF)
  // and unpaired UTF-16 surrogates that corrupt OOXML word/document.xml
  let out = input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
  let clean = '';
  for (let i = 0; i < out.length; i++) {
    const code = out.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = out.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        clean += out[i] + out[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    clean += out[i];
  }
  return clean;
}

function decodeHtmlEntities(text: string): string {
  if (!text) return '';
  const decoded = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&zwnj;/gi, '\u200c')
    .replace(/&zwj;/gi, '\u200d')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&laquo;/gi, '«')
    .replace(/&raquo;/gi, '»')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      if (
        code === 0x09 ||
        code === 0x0a ||
        code === 0x0d ||
        (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff)
      ) {
        return String.fromCodePoint(code);
      }
      return '';
    });
  return stripIllegalXmlChars(decoded);
}

function stripBookUrls(html: string): string {
  if (!html || typeof html !== 'string') return '';
  return html
    .replace(/<a\s+[^>]*href=["'][^"']*["'][^>]*>\s*https?:\/\/[^\s<]+<\/a>/gi, '')
    .replace(/<a\s+[^>]*href=["'][^"']*["'][^>]*>\s*www\.[^\s<]+<\/a>/gi, '')
    .replace(/<a\s+[^>]*href=["'][^"']*["'][^>]*>([\s\S]*?)<\/a>/gi, '$1')
    .replace(/https?:\/\/[^\s<>"'\)]+/gi, '')
    .replace(/(?:^|\s)(?:www\.)[a-z0-9\-]+(?:\.[a-z0-9\-]+)+(?:\/[^\s<>"'\)]*)?/gi, ' ')
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function recoverMissingChunkImages(englishText: string | undefined, translatedHtml: string): string {
  if (!translatedHtml || !englishText || !englishText.includes('<img')) return translatedHtml;
  const imgMatches = englishText.match(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi);
  if (!imgMatches || imgMatches.length === 0) return translatedHtml;

  let updated = translatedHtml;
  const seenRecovered = new Set<string>();
  for (const imgTag of imgMatches) {
    const srcMatch = imgTag.match(/\bsrc=["']([^"']+)["']/i);
    const src = srcMatch ? srcMatch[1] : '';
    if (!src || seenRecovered.has(src)) continue;
    seenRecovered.add(src);
    if (!updated.includes(src)) {
      updated += `\n<div class="book-illustration-wrap my-4 text-center">${imgTag}</div>\n`;
    }
  }
  return updated;
}

function sanitizeChunkHtml(
  html: string,
  seenImgSrcs: Set<string>,
  blockedImgSrcs?: Set<string>
): string {
  if (!html || typeof html !== 'string') return '';

  let sanitized = stripDottedTocUnderlines(cleanEmbeddedImageWrappers(stripBookUrls(html)))
    .replace(/<span[^>]*style=["'][^"']*#(?:9b2c2c|c53030|e53e3e)[^"']*["'][^>]*>([^<]*)<\/span>/gi, '$1')
    .replace(/<span[^>]*class=["'][^"']*highlight[^"']*["'][^>]*>([^<]*)<\/span>/gi, '$1')
    .replace(/<h[1-3][^>]*>\s*مقدمه و بخش نخست\s*(?:\([^\)]*\))?\s*<\/h[1-3]>/gi, '')
    .replace(/<h[1-3][^>]*>[^<]*[\(\[\{]\s*بخش\s*[0-9۰-۹IVXLCDMivxlcdm]+\s*[\)\]\}][^<]*<\/h[1-3]>/gi, '')
    .replace(/<p[^>]*>\s*[\(\[\{]?\s*بخش\s*[0-9۰-۹IVXLCDMivxlcdm]+\s*[\)\]\}]?\s*<\/p>/gi, '')
    .replace(/(?:margin-right|margin-left|padding-right|padding-left|text-indent)\s*:\s*[^;"]+;?/gi, '')
    // Bounded non-backtracking removal of LLM conversational boilerplate
    .replace(/(?:<p[^>]*>)?\s*(?:اگر|چنانچه|در\s+صورت\s+اینکه|در\s+صورتی\s+که|لطفاً|خواهشمند\s+است)\s+(?:متن\s+اصلی|متن\s+کتاب|پاراگراف‌ها|دیالوگ‌ها|ادامه\s+متن)[^<]{0,400}(?:ارائه\s+می‌?کنم|ترجمه\s+خواهم\s+کرد|ارسال\s+فرمایید|ارسال\s+کنید|در\s+اختیار\s+قرار\s+دهید|خدمت\s+شما\s+ارائه\s+می‌?گردد)[.!?؟\s]*(?:<\/p>)?/gi, '')
    .replace(/(?:<p[^>]*>)?\s*اگر\s+متن\s+اصلی\s*\([^\)]*\)\s*را\s+ارسال\s+کنید[^<]{0,300}(?:<\/p>)?/gi, '')
    .replace(/(?:<p[^>]*>)?\s*[^<]{0,200}رعایت\s+واژگان\s+تثبیت[^<]{0,200}پیوند\s+ریتمیک[^<]{0,120}(?:<\/p>)?/gi, '')
    .replace(/(?:<p[^>]*>)?\s*(?:لطفاً|خواهشمند\s+است)\s+متن\s+اصلی\s+را\s+ارسال\s+کنید[.!?؟\s]*(?:<\/p>)?/gi, '')
    .replace(/(?:<p[^>]*>)?\s*(?:Please provide the text|If you provide the text|Waiting for the text)[^<]{0,300}(?:<\/p>)?/gi, '')
    .trim();

  if (blockedImgSrcs && blockedImgSrcs.size > 0 && sanitized.includes('<img')) {
    sanitized = removeDisallowedImagesFromHtml(sanitized, blockedImgSrcs);
  }

  if (sanitized.includes('<img')) {
    sanitized = sanitized.replace(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi, (match, src) => {
      if (!src) return '';
      // Full src comparison: never truncate to 250 chars (JPEG headers collide!)
      if (seenImgSrcs.has(src)) return '';
      seenImgSrcs.add(src);
      return match;
    });
    sanitized = sanitized
      .replace(/<figure[^>]*>\s*<\/figure>/gi, '')
      .replace(/<div[^>]*class=["'][^"']*book-illustration-wrap[^"']*["'][^>]*>\s*<\/div>/gi, '');
  }

  return sanitized;
}

function getImageDimensions(buf: Buffer): { width: number; height: number } {
  try {
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      if (w > 0 && h > 0) return { width: w, height: h };
    }
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset < buf.length - 8) {
        if (buf[offset] === 0xff) {
          const marker = buf[offset + 1];
          if (
            (marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf)
          ) {
            const h = buf.readUInt16BE(offset + 5);
            const w = buf.readUInt16BE(offset + 7);
            if (w > 0 && h > 0) return { width: w, height: h };
          }
          const segLen = buf.readUInt16BE(offset + 2);
          if (segLen < 2) break;
          offset += 2 + segLen;
        } else {
          offset++;
        }
      }
    }
  } catch {
    // ignore
  }
  return { width: 440, height: 280 };
}

function getProportionalDocxSize(buf: Buffer): { width: number; height: number } {
  const orig = getImageDimensions(buf);
  const safeW = Number.isFinite(orig.width) && orig.width > 0 ? orig.width : 440;
  const safeH = Number.isFinite(orig.height) && orig.height > 0 ? orig.height : 280;
  const ratio = Math.max(0.15, Math.min(6, safeW / Math.max(1, safeH)));
  let targetW = Math.min(460, Math.max(160, safeW));
  let targetH = Math.round(targetW / ratio);
  if (targetH > 480) {
    targetH = 480;
    targetW = Math.round(targetH * ratio);
  }
  return {
    width: Math.max(60, Math.min(520, Number.isFinite(targetW) ? Math.round(targetW) : 360)),
    height: Math.max(40, Math.min(540, Number.isFinite(targetH) ? Math.round(targetH) : 240)),
  };
}

async function normalizeImageBufferForDocx(
  imageSrc: string,
  options: { maxWidth?: number; isCover?: boolean } = {}
): Promise<{ buffer: Buffer; type: 'jpg' | 'png' | 'gif' } | null> {
  try {
    const resolved = resolveImageSourceToBuffer(imageSrc);
    if (!resolved || !resolved.buffer || resolved.buffer.length < 16) return null;

    let imgBuffer = resolved.buffer;
    const maxWidth = options.maxWidth || (options.isCover ? 1400 : 1050);

    const isPng = imgBuffer[0] === 0x89 && imgBuffer[1] === 0x50 && imgBuffer[2] === 0x4e && imgBuffer[3] === 0x47;
    const isJpg = imgBuffer[0] === 0xff && imgBuffer[1] === 0xd8;
    const isGif = imgBuffer[0] === 0x47 && imgBuffer[1] === 0x49 && imgBuffer[2] === 0x46;

    // Filter out tiny icons, decorative dots, thin divider bars, and solid blank rectangles for body illustrations
    if (!options.isCover) {
      try {
        const probeMeta = await sharp(imgBuffer, { limitInputPixels: 40_000_000 }).metadata();
        const w = probeMeta.width || 0;
        const h = probeMeta.height || 0;
        if (!isStandardBookImageDimensions(w, h)) {
          return null;
        }
        const stats = await sharp(imgBuffer, { limitInputPixels: 40_000_000 }).stats();
        if (isUniformFlatImageStats(stats.channels)) {
          return null;
        }
      } catch {
        const dims = getImageDimensions(imgBuffer);
        if (!isStandardBookImageDimensions(dims.width, dims.height)) {
          return null;
        }
      }
    }

    // For GIF animations or already small valid JPEGs/PNGs under 180KB, check dimensions quickly or keep as-is
    if (isGif && imgBuffer.length <= 450 * 1024) {
      return { buffer: imgBuffer, type: 'gif' };
    }

    // Optimize oversized images (> 180KB or non-standard format like WebP/AVIF) so 200+ page illustrated books
    // never blow up Node RAM or produce 200MB unopenable Word documents.
    const needsOptimization = (!isPng && !isJpg) || imgBuffer.length > 180 * 1024;
    if (needsOptimization) {
      try {
        const meta = await sharp(imgBuffer, { limitInputPixels: 40_000_000 }).metadata();
        const pipeline = sharp(imgBuffer, { limitInputPixels: 40_000_000 }).rotate();
        if (meta.width && meta.width > maxWidth) {
          pipeline.resize({ width: maxWidth, withoutEnlargement: true });
        }
        // Keep PNG only if it has an alpha channel and stays reasonably sized; otherwise use high-quality JPEG
        if (meta.hasAlpha && imgBuffer.length <= 600 * 1024) {
          const outPng = await pipeline.png({ compressionLevel: 8, palette: true }).toBuffer();
          return { buffer: outPng, type: 'png' };
        }
        const outJpg = await pipeline
          .flatten({ background: { r: 255, g: 255, b: 255 } })
          .jpeg({ quality: options.isCover ? 88 : 82, mozjpeg: true })
          .toBuffer();
        return { buffer: outJpg, type: 'jpg' };
      } catch {
        // If sharp fails on an unusual image, fall back to original if it's already valid PNG/JPG/GIF
        if (isPng) return { buffer: imgBuffer, type: 'png' };
        if (isJpg) return { buffer: imgBuffer, type: 'jpg' };
        if (isGif) return { buffer: imgBuffer, type: 'gif' };
        return null;
      }
    }

    if (isPng) return { buffer: imgBuffer, type: 'png' };
    if (isJpg) return { buffer: imgBuffer, type: 'jpg' };
    if (isGif) return { buffer: imgBuffer, type: 'gif' };

    const converted = await sharp(imgBuffer).jpeg({ quality: 84 }).toBuffer();
    return { buffer: converted, type: 'jpg' };
  } catch {
    return null;
  }
}

interface ParsedHtmlBlock {
  kind: 'h1' | 'h2' | 'h3' | 'blockquote' | 'p' | 'img' | 'divider' | 'footnote';
  innerHtml?: string;
  imageDataUrl?: string;
}

/**
 * Safely tokenizes book HTML into ordered blocks without broken nested-div captures.
 * Supports both inline data:image/... and externalized /api/book-assets/... image sources.
 */
function extractHtmlBlocks(html: string): ParsedHtmlBlock[] {
  const blocks: ParsedHtmlBlock[] = [];
  if (!html || !html.trim()) return blocks;

  // Match fleuron dividers, footnotes, headings, paragraphs, blockquotes, list items, figcaptions, and images
  const tokenRegex =
    /<div[^>]*class=["'][^"']*book-fleuron-divider[^"']*["'][^>]*>([\s\S]*?)<\/div>|<div[^>]*class=["'][^"']*book-footnote[^"']*["'][^>]*>([\s\S]*?)<\/div>|<(h[1-3]|p|blockquote|li|figcaption)[^>]*>([\s\S]*?)<\/\3>|<img\b[^>]*\bsrc=["']((?:data:image\/|\/api\/book-assets\/)[^"']+)["'][^>]*>/gi;

  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(html)) !== null) {
    if (match[1] !== undefined) {
      blocks.push({ kind: 'divider', innerHtml: match[1] });
    } else if (match[2] !== undefined) {
      blocks.push({ kind: 'footnote', innerHtml: match[2] });
    } else if (match[3]) {
      const tag = match[3].toLowerCase();
      const inner = match[4] || '';

      // Extract any embedded images inside this block
      const imgRegex = /<img\b[^>]*\bsrc=["']((?:data:image\/|\/api\/book-assets\/)[^"']+)["'][^>]*>/gi;
      let imgMatch: RegExpExecArray | null;
      while ((imgMatch = imgRegex.exec(inner)) !== null) {
        blocks.push({ kind: 'img', imageDataUrl: imgMatch[1] });
      }

      const cleanedInner = inner.replace(/<img[^>]*>/gi, '');
      const plainCheck = decodeHtmlEntities(cleanedInner.replace(/<[^>]+>/g, '')).trim();
      if (!plainCheck) continue;

      if (tag === 'h1') blocks.push({ kind: 'h1', innerHtml: cleanedInner });
      else if (tag === 'h2') blocks.push({ kind: 'h2', innerHtml: cleanedInner });
      else if (tag === 'h3') blocks.push({ kind: 'h3', innerHtml: cleanedInner });
      else if (tag === 'blockquote') blocks.push({ kind: 'blockquote', innerHtml: cleanedInner });
      else {
        const subParas = cleanedInner
          .split(/<br\s*\/?>/gi)
          .map(s => s.trim())
          .filter(s => decodeHtmlEntities(s.replace(/<[^>]+>/g, '')).trim().length > 0);
        if (subParas.length > 1) {
          for (const sp of subParas) blocks.push({ kind: 'p', innerHtml: sp });
        } else {
          blocks.push({ kind: 'p', innerHtml: cleanedInner });
        }
      }
    } else if (match[5]) {
      blocks.push({ kind: 'img', imageDataUrl: match[5] });
    }
  }

  if (blocks.length === 0) {
    const lines = decodeHtmlEntities(html.replace(/<br\s*[\/]?>/gi, '\n').replace(/<[^>]+>/g, ''))
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      blocks.push({ kind: 'p', innerHtml: line });
    }
  }

  return blocks;
}

function getServerDocxPageDimensions(trimSize?: string): {
  widthTwips: number;
  heightTwips: number;
  widthPx: number;
  heightPx: number;
} {
  switch (trimSize) {
    case 'ruqai':
      return { widthTwips: 8221, heightTwips: 12190, widthPx: 548, heightPx: 813 };
    case 'vaziri':
      return { widthTwips: 9922, heightTwips: 14175, widthPx: 661, heightPx: 945 };
    case 'pocket':
      return { widthTwips: 6520, heightTwips: 9355, widthPx: 435, heightPx: 624 };
    case 'rahli':
    default:
      return { widthTwips: 11906, heightTwips: 16838, widthPx: 794, heightPx: 1123 };
  }
}

function detectAndStripLeadingCoverImage(
  chapters: Array<{ title: string; chunkItems: Array<{ html: string; isRef: boolean }> }>,
  explicitCoverImage?: string
): { coverImageSrc: string; chapters: Array<{ title: string; chunkItems: Array<{ html: string; isRef: boolean }> }> } {
  const manual = explicitCoverImage?.trim() || '';
  if (!Array.isArray(chapters) || chapters.length === 0 || !chapters[0].chunkItems?.length) {
    return { coverImageSrc: manual, chapters };
  }

  const firstHtml = chapters[0].chunkItems[0].html || '';
  const imgMatch = /<img\b[^>]*\bsrc=["']((?:data:image\/|\/api\/book-assets\/)[^"']+)["'][^>]*>/i.exec(firstHtml);
  const firstImgSrc = imgMatch ? imgMatch[1] : '';

  const countWords = (h: string) =>
    decodeHtmlEntities(
      h
        .replace(/<figcaption[^>]*>[\s\S]*?<\/figcaption>/gi, ' ')
        .replace(/<img[^>]*>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
    )
      .split(/\s+/)
      .filter(Boolean).length;

  const wordsCount = countWords(firstHtml);
  const isLeadingCoverOnly = Boolean(firstImgSrc) && wordsCount <= 12;
  const resolvedCover = manual || (isLeadingCoverOnly ? firstImgSrc : '');

  const shouldStrip =
    Boolean(firstImgSrc) &&
    ((manual && firstImgSrc === manual && wordsCount <= 12) || (!manual && isLeadingCoverOnly));

  if (!shouldStrip) return { coverImageSrc: resolvedCover, chapters };

  const cleanedHtml = firstHtml
    .replace(/<figure[^>]*>[\s\S]*?<\/figure>/gi, (fig) => (fig.includes(firstImgSrc) ? '' : fig))
    .replace(/<div[^>]*class=["'][^"']*book-illustration-wrap[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, (w) =>
      w.includes(firstImgSrc) ? '' : w
    )
    .replace(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi, (tag, s) => (s === firstImgSrc ? '' : tag))
    .trim();

  const remainingWords = countWords(cleanedHtml);
  const nextChapters = chapters.map(ch => ({ ...ch, chunkItems: [...ch.chunkItems] }));
  if (remainingWords === 0 && !cleanedHtml.includes('<img')) {
    nextChapters[0].chunkItems.shift();
    if (nextChapters[0].chunkItems.length === 0) {
      nextChapters.shift();
    }
  } else {
    nextChapters[0].chunkItems[0] = { ...nextChapters[0].chunkItems[0], html: cleanedHtml };
  }

  return { coverImageSrc: resolvedCover, chapters: nextChapters };
}

interface GeneratedDocxResult {
  buffer: Buffer;
  cleanTitle: string;
  safeAsciiName: string;
}

class DocxExportHttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function generateDocxBufferForRequest(
  body: Record<string, any>,
  reqUser: User | null,
  onProgress?: (percent: number, message: string) => void
): Promise<GeneratedDocxResult> {
    const bookId = typeof body.bookId === 'string' ? body.bookId.trim() : '';
    const useAdminCopy = Boolean(body.useAdminCopy);
    const pageRange = body.pageRange && typeof body.pageRange === 'object' ? body.pageRange : undefined;

    let rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
    let rawAuthor = typeof body.author === 'string' ? body.author.trim() : '';
    let rawTranslator = typeof body.translator === 'string' ? body.translator.trim() : '';
    let rawOriginalTitle = typeof body.originalTitle === 'string' ? body.originalTitle.trim() : '';
    let incomingDesignConfig: Partial<BookDesignConfig> = (body.designConfig && typeof body.designConfig === 'object') ? body.designConfig : {};

    let chapterSources: Array<{ title: string; chunkItems: Array<{ html: string; isRef: boolean }> }> = [];
    const sharedSeenImgSrcs = new Set<string>();

    onProgress?.(5, 'در حال خواندن محتوای کتاب از سرور...');

    // 1. Prefer reading full book directly from server DB/disk by bookId (avoids multi-MB Nginx 413 payload limits!)
    if (bookId && bookId !== 'placeholder_book' && !bookId.startsWith('sample_')) {
      const serverBook = db.getBookById(bookId);
      if (serverBook) {
        const isStaffOrAdmin = reqUser && (reqUser.role === 'admin' || reqUser.role === 'staff');
        const isOwner = reqUser && serverBook.userId === reqUser.id;
        if (serverBook.userId && !isOwner && !isStaffOrAdmin) {
          throw new DocxExportHttpError(403, 'شما اجازه خروجی گرفتن از این کتاب را ندارید.');
        }

        const sourceData = useAdminCopy && serverBook.adminCopy ? serverBook.adminCopy : serverBook;
        rawTitle = rawTitle || sourceData.title || serverBook.title || 'کتاب ترجمه شده';
        rawAuthor = rawAuthor || sourceData.author || serverBook.author || '';
        rawTranslator = rawTranslator || sourceData.translator || serverBook.translator || '';
        rawOriginalTitle = rawOriginalTitle || sourceData.originalTitle || serverBook.originalTitle || '';

        const serverCoverImage = (serverBook.designConfig as any)?.coverPage?.coverImage;
        const incomingCoverPage = (incomingDesignConfig as any)?.coverPage;
        incomingDesignConfig = {
          ...(serverBook.designConfig || {}),
          ...incomingDesignConfig,
          coverPage: {
            ...((serverBook.designConfig as any)?.coverPage || {}),
            ...(incomingCoverPage || {}),
            // Preserve server cover image if client omitted base64 to keep POST payload lightweight
            coverImage:
              incomingCoverPage?.coverImage !== undefined
                ? incomingCoverPage.coverImage
                : serverCoverImage,
          },
        };

        const excludedSet = new Set<string>([
          ...((serverBook.designConfig?.excludedChunkIds as string[]) || []),
          ...((incomingDesignConfig.excludedChunkIds as string[]) || []),
        ]);

        let rawChunks: any[] = Array.isArray(sourceData.chunks) ? sourceData.chunks : [];

        // Apply optional 1-based pageRange slicing over book chunks
        if (pageRange && (Number(pageRange.start) > 0 || Number(pageRange.end) > 0)) {
          const startIdx = Math.max(0, (Number(pageRange.start) || 1) - 1);
          const endIdx = Number(pageRange.end) > 0 ? Math.min(rawChunks.length, Number(pageRange.end)) : rawChunks.length;
          rawChunks = rawChunks.slice(startIdx, endIdx);
        }

        const validChunks = rawChunks.filter(
          c =>
            c &&
            !c.isExcludedFromBook &&
            !excludedSet.has(c.id) &&
            typeof (c.translatedHtml || c.translatedText) === 'string' &&
            (c.translatedHtml || c.translatedText).trim().length > 0
        );

        const repeatedLogos =
          validChunks.length >= 3
            ? findRepeatedLogoImageSrcs(
                validChunks.map((c) => c.translatedHtml || c.englishText || ''),
                3
              )
            : undefined;

        const pageChunkCount = validChunks.filter(c => /^(صفحه|page)\s*\d+/i.test((c.chapterTitle || '').trim())).length;
        const isPageBased = pageChunkCount >= Math.min(2, validChunks.length);

        let currentGroup: { key: string; title: string; chunkItems: Array<{ html: string; isRef: boolean }> } | null = null;
        let inTrailingRefFlow = false;

        for (let ci = 0; ci < validChunks.length; ci++) {
          const chunk = validChunks[ci];
          const cleanedTitle = cleanChapterTitle(chunk.chapterTitle || 'فصل کتاب');
          const isRef = isReferenceOrBibliographyChunk(chunk) || (inTrailingRefFlow && ci > validChunks.length * 0.65);
          if (isRef && ci > validChunks.length * 0.65) {
            inTrailingRefFlow = true;
          }

          const rawHtml = chunk.translatedHtml || (chunk.translatedText ? `<p>${chunk.translatedText}</p>` : '');
          const recoveredHtml = recoverMissingChunkImages(chunk.englishText, rawHtml);
          const sanitized = sanitizeChunkHtml(recoveredHtml, sharedSeenImgSrcs, repeatedLogos);
          if (!sanitized) continue;

          const isThisChunkPage = /^(صفحه|page)\s*\d+/i.test(cleanedTitle);
          const key = isPageBased
            ? isThisChunkPage
              ? 'continuous_book_stream'
              : cleanedTitle
            : chunk.chapterNumber
            ? `ch_${chunk.chapterNumber}`
            : cleanedTitle;
          const groupTitle = isPageBased && isThisChunkPage ? '' : cleanedTitle;

          if (!currentGroup || currentGroup.key !== key) {
            currentGroup = { key, title: groupTitle, chunkItems: [{ html: sanitized, isRef }] };
            chapterSources.push(currentGroup);
          } else {
            currentGroup.chunkItems.push({ html: sanitized, isRef });
          }
        }
      }
    }

    // 2. Fallback to inline chapters/chunks sent directly in request body (e.g., samples or unsaved admin edits)
    if (chapterSources.length === 0 && Array.isArray(body.chapters) && body.chapters.length > 0) {
      for (const ch of body.chapters) {
        if (!ch) continue;
        const html = sanitizeChunkHtml(String(ch.htmlContent || ''), sharedSeenImgSrcs);
        if (html) {
          const cleanedTitle = cleanChapterTitle(ch.title || '');
          const isRef = isReferenceOrBibliographyChunk({ chapterTitle: cleanedTitle, translatedHtml: html });
          chapterSources.push({
            title: cleanedTitle,
            chunkItems: [{ html, isRef }],
          });
        }
      }
    }

    if (chapterSources.length === 0) {
      throw new DocxExportHttpError(400, 'محتوای ترجمه‌شده‌ای برای تولید فایل Word وجود ندارد.');
    }

    onProgress?.(15, 'در حال صفحه‌آرایی و پردازش فصول و تصاویر کتاب...');

    const docx = await import('docx');
    const {
      Document,
      Paragraph,
      TextRun,
      HeadingLevel,
      AlignmentType,
      ImageRun,
      BorderStyle,
      Header,
      Footer,
      PageNumber,
      Packer,
    } = docx;

    const design: BookDesignConfig = {
      ...DEFAULT_DESIGN_CONFIG,
      ...incomingDesignConfig,
    };

    const fontFamily = cleanFontFamily(design.fontFamily || 'Vazirmatn');
    const fontDef = createFontDef(fontFamily);

    const activeTheme = BOOK_THEMES[design.themeId] || BOOK_THEMES.spiritual;
    const customColors = design.customColors || {};
    const h1Color = normalizeHex(customColors.heading1Color || activeTheme.headingColor, '1A365D');
    const h2Color = normalizeHex(customColors.heading2Color || activeTheme.accentColor, '2B6CB0');
    const h3Color = normalizeHex(customColors.heading3Color, '2C5282');
    const headerColor = normalizeHex(customColors.headerColor, '718096');
    const footerColor = normalizeHex(customColors.footerColor, '718096');
    const textColor = normalizeHex(customColors.textColor || activeTheme.textColor, '2D3748');
    const accentColor = normalizeHex(customColors.accentColor || activeTheme.accentColor, 'B45309');
    const pageBgColor = normalizeHex(customColors.pageBgColor || activeTheme.pageBgColor, 'FBF6EA');
    const headerFooterBorderColor = normalizeHex(customColors.borderColor || activeTheme.borderColor, 'CBD5E1');

    const pSpacingAfter =
      design.paragraphSpacing === 'generous'
        ? 420
        : design.paragraphSpacing === 'relaxed'
        ? 340
        : design.paragraphSpacing === 'compact'
        ? 180
        : 260;
    const pSpacingBefore = design.paragraphSpacing === 'generous' ? 120 : 60;
    const pLineSpacing = design.lineSpacing === 'relaxed' ? 440 : design.lineSpacing === 'compact' ? 340 : 380;

    // Never inject unsolicited domain names or branding when user left header/footer empty
    const headerParts = [design.headerText?.trim(), design.websiteUrl?.trim()].filter(Boolean) as string[];
    const showHeader = design.showHeader === true && headerParts.length > 0;
    const headerText = showHeader ? headerParts.join(' • ') : '';

    const footerParts = [design.footerText?.trim(), design.brandName?.trim()].filter(Boolean) as string[];
    const showFooter = design.showFooter === true && footerParts.length > 0;
    const footerText = showFooter ? footerParts.join(' • ') : '';
    const showPageNumbers = design.showPageNumbers !== false;

    const h1DocxSize = Math.round((design.heading1Size || 22) * 2);
    const h2DocxSize = Math.round((design.heading2Size || 17) * 2);
    const h3DocxSize = Math.round((design.heading3Size || 14) * 2);
    const bodyDocxSize = design.fontSize === 'small' ? 22 : design.fontSize === 'large' ? 28 : 24;

    const parseHtmlToTextRuns = (html: string, baseColor = textColor, baseSize = bodyDocxSize): any[] => {
      const runs: any[] = [];
      const cleaned = html.replace(/<br\s*[\/]?>/gi, '\n');
      const regex =
        /<b[^>]*>([\s\S]*?)<\/b>|<strong[^>]*>([\s\S]*?)<\/strong>|<i[^>]*>([\s\S]*?)<\/i>|<em[^>]*>([\s\S]*?)<\/em>|([^<]+)/gi;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(cleaned)) !== null) {
        if (match[1] || match[2]) {
          const txt = decodeHtmlEntities((match[1] || match[2]).replace(/<[^>]+>/g, ''));
          if (txt) {
            runs.push(
              new TextRun({
                text: txt,
                font: fontDef,
                size: baseSize,
                bold: true,
                color: baseColor,
                rightToLeft: true,
              })
            );
          }
        } else if (match[3] || match[4]) {
          const txt = decodeHtmlEntities((match[3] || match[4]).replace(/<[^>]+>/g, ''));
          if (txt) {
            runs.push(
              new TextRun({
                text: txt,
                font: fontDef,
                size: baseSize,
                italics: true,
                color: baseColor,
                rightToLeft: true,
              })
            );
          }
        } else if (match[5]) {
          const txt = decodeHtmlEntities(match[5]);
          if (txt) {
            runs.push(
              new TextRun({
                text: txt,
                font: fontDef,
                size: baseSize,
                color: baseColor,
                rightToLeft: true,
              })
            );
          }
        }
      }

      if (runs.length === 0) {
        const plain = decodeHtmlEntities(cleaned.replace(/<[^>]+>/g, '')).trim();
        if (plain) {
          runs.push(
            new TextRun({
              text: plain,
              font: fontDef,
              size: baseSize,
              color: baseColor,
              rightToLeft: true,
            })
          );
        }
      }
      return runs;
    };

    const { coverImageSrc, chapters: effectiveChapterSources } = detectAndStripLeadingCoverImage(
      chapterSources,
      design.coverPage?.coverImage
    );
    chapterSources = effectiveChapterSources;
    const pageDims = getServerDocxPageDimensions(design.trimSize);

    let coverImageSection: any = null;
    if (coverImageSrc) {
      const normCover = await normalizeImageBufferForDocx(coverImageSrc, { isCover: true });
      if (normCover) {
        try {
          const origMeta = getImageDimensions(normCover.buffer);
          const imgRatio = origMeta.width / Math.max(1, origMeta.height);
          const pageRatio = pageDims.widthPx / pageDims.heightPx;
          const fitMode = imgRatio / pageRatio >= 0.65 && imgRatio / pageRatio <= 1.45 ? 'cover' : 'contain';
          const bgRgb = {
            r: parseInt(pageBgColor.slice(0, 2), 16) || 255,
            g: parseInt(pageBgColor.slice(2, 4), 16) || 255,
            b: parseInt(pageBgColor.slice(4, 6), 16) || 255,
            alpha: 1,
          };
          const fullCoverBuf = await sharp(normCover.buffer)
            .resize(pageDims.widthPx * 2, pageDims.heightPx * 2, {
              fit: fitMode,
              position: 'center',
              background: bgRgb,
            })
            .jpeg({ quality: 90 })
            .toBuffer();

          coverImageSection = {
            properties: {
              page: {
                size: { width: pageDims.widthTwips, height: pageDims.heightTwips },
                margin: { top: 0, bottom: 0, left: 0, right: 0 },
              },
            },
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 0, after: 0 },
                children: [
                  new ImageRun({
                    data: fullCoverBuf,
                    transformation: { width: pageDims.widthPx, height: pageDims.heightPx },
                    type: 'jpg',
                  } as any),
                ],
              }),
            ],
          };
        } catch {
          coverImageSection = {
            properties: {
              page: {
                size: { width: pageDims.widthTwips, height: pageDims.heightTwips },
                margin: { top: 0, bottom: 0, left: 0, right: 0 },
              },
            },
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 0, after: 0 },
                children: [
                  new ImageRun({
                    data: normCover.buffer,
                    transformation: { width: pageDims.widthPx, height: pageDims.heightPx },
                    type: normCover.type,
                  } as any),
                ],
              }),
            ],
          };
        }
      }
    }

    const docChildren: any[] = [];
    const cleanTitle = rawTitle || 'کتاب ترجمه شده';
    const showTitlePage =
      design.showCoverPage !== false &&
      (!coverImageSrc || design.coverPage?.showTitlePageAfterCoverImage !== false);

    // Cover / Title Page (if enabled) — auto-include Persian Title, English/Original Title, and Author
    if (showTitlePage) {
      const cover = design.coverPage || {};
      const coverTitle = cover.title?.trim() || cleanTitle;
      const coverTitleSize = Math.round((cover.titleSize || 28) * 2);
      const coverTitleColor = normalizeHex(cover.titleColor, h1Color);
      const cleanOrigTitle =
        rawOriginalTitle &&
        rawOriginalTitle !== coverTitle &&
        rawOriginalTitle !== 'Untitled Book' &&
        rawOriginalTitle !== 'New Book'
          ? rawOriginalTitle
          : '';
      const coverSubtitle = cover.subtitle?.trim() || cleanOrigTitle;
      const coverSubtitleSize = Math.round((cover.subtitleSize || 14) * 2);
      const coverSubtitleColor = normalizeHex(cover.subtitleColor, '64748B');
      const cleanAuthor = rawAuthor && rawAuthor !== 'نامشخص' ? rawAuthor : '';
      const coverAuthor = cover.author?.trim() || cleanAuthor || '';
      const coverAuthorSize = Math.round((cover.authorSize || 14) * 2);
      const coverAuthorColor = normalizeHex(cover.authorColor, '4A5568');
      const rawCleanTranslator =
        rawTranslator && rawTranslator !== 'سامانه هوشمند ترجمه کتاب' && rawTranslator !== 'سامانه ترجمه'
          ? rawTranslator
          : '';
      const coverTranslator = cover.translator?.trim() || rawCleanTranslator || '';
      const coverPublisher = cover.publisher?.trim() || design.brandName?.trim() || '';
      const coverNote = (cover.note || cover.editionYear || '').trim();
      const coverShowMotif = cover.showMotif !== false;
      const coverShowDivider = cover.showDivider !== false;
      const coverAlign = cover.layout === 'right_aligned' || cover.layout === 'right' ? AlignmentType.START : AlignmentType.CENTER;

      if (coverShowMotif) {
        docChildren.push(
          new Paragraph({
            alignment: coverAlign,
            spacing: { before: 1400, after: 200 },
            bidirectional: true,
            children: [
              new TextRun({
                text: '✤ ───── ❦ ───── ✤',
                font: fontDef,
                size: 24,
                color: accentColor,
                rightToLeft: true,
              }),
            ],
          })
        );
      }

      docChildren.push(
        new Paragraph({
          alignment: coverAlign,
          spacing: { before: coverShowMotif ? 300 : 1800, after: 300 },
          bidirectional: true,
          children: [
            new TextRun({
              text: coverTitle,
              font: fontDef,
              size: coverTitleSize,
              bold: true,
              color: coverTitleColor,
              rightToLeft: true,
            }),
          ],
        })
      );

      if (coverSubtitle) {
        const isLatinSubtitle = /[A-Za-z]/.test(coverSubtitle) && !/[\u0600-\u06FF]/.test(coverSubtitle);
        docChildren.push(
          new Paragraph({
            alignment: coverAlign,
            spacing: { after: 300 },
            bidirectional: !isLatinSubtitle,
            children: [
              new TextRun({
                text: coverSubtitle,
                font: isLatinSubtitle
                  ? { name: 'Georgia', ascii: 'Georgia', hAnsi: 'Georgia', cs: fontDef.cs }
                  : fontDef,
                size: coverSubtitleSize,
                color: coverSubtitleColor,
                rightToLeft: !isLatinSubtitle,
              }),
            ],
          })
        );
      }

      if (coverShowDivider) {
        docChildren.push(
          new Paragraph({
            alignment: coverAlign,
            spacing: { before: 200, after: 400 },
            bidirectional: true,
            children: [
              new TextRun({
                text: '❖',
                font: fontDef,
                size: 22,
                color: accentColor,
                rightToLeft: true,
              }),
            ],
          })
        );
      }

      if (coverAuthor) {
        docChildren.push(
          new Paragraph({
            alignment: coverAlign,
            spacing: { after: 200 },
            bidirectional: true,
            children: [
              new TextRun({
                text: `نویسنده: ${coverAuthor}`,
                font: fontDef,
                size: coverAuthorSize,
                color: coverAuthorColor,
                rightToLeft: true,
              }),
            ],
          })
        );
      }

      if (coverTranslator) {
        docChildren.push(
          new Paragraph({
            alignment: coverAlign,
            spacing: { after: 250 },
            bidirectional: true,
            children: [
              new TextRun({
                text: `ترجمه و ویرایش: ${coverTranslator}`,
                font: fontDef,
                size: 24,
                italics: true,
                color: '718096',
                rightToLeft: true,
              }),
            ],
          })
        );
      }

      if (coverPublisher) {
        docChildren.push(
          new Paragraph({
            alignment: coverAlign,
            spacing: { after: 200 },
            bidirectional: true,
            children: [
              new TextRun({
                text: `انتشارات / ناشر: ${coverPublisher}`,
                font: fontDef,
                size: 22,
                color: '64748B',
                rightToLeft: true,
              }),
            ],
          })
        );
      }

      if (coverNote) {
        docChildren.push(
          new Paragraph({
            alignment: coverAlign,
            spacing: { after: 600 },
            bidirectional: true,
            children: [
              new TextRun({
                text: coverNote,
                font: fontDef,
                size: 20,
                color: '94A3B8',
                italics: true,
                rightToLeft: true,
              }),
            ],
          })
        );
      }

      docChildren.push(new Paragraph({ pageBreakBefore: true, spacing: { before: 300 } }));
    }

    const paraAlignment = design.textAlignment === 'right' ? AlignmentType.START : AlignmentType.BOTH;
    let processedChunkCounter = 0;

    for (let chIdx = 0; chIdx < chapterSources.length; chIdx++) {
      const ch = chapterSources[chIdx];
      if (chIdx > 0) {
        if (design.continuousFlow === false) {
          docChildren.push(new Paragraph({ pageBreakBefore: true }));
        } else {
          docChildren.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 360, after: 220 },
              bidirectional: true,
              children: [
                new TextRun({
                  text: '✤ ───── ❦ ───── ✤',
                  font: fontDef,
                  size: 20,
                  color: accentColor,
                }),
              ],
            })
          );
        }
      }

      if (ch.title && ch.title.trim()) {
        docChildren.push(
          new Paragraph({
            heading: HeadingLevel.HEADING_1,
            alignment: AlignmentType.CENTER,
            spacing: { before: 460, after: 280 },
            bidirectional: true,
            children: [
              new TextRun({
                text: ch.title.trim(),
                font: fontDef,
                size: h1DocxSize,
                bold: true,
                color: h1Color,
                rightToLeft: true,
              }),
            ],
          })
        );
      }

      const totalChunksAll = Math.max(1, chapterSources.reduce((acc, c) => acc + c.chunkItems.length, 0));
      for (const item of ch.chunkItems) {
        const isCompactRef = item.isRef;
        processedChunkCounter++;
        // Cooperative yield every 8 chunks so Node event loop never stalls on 200-600+ page books
        if (processedChunkCounter % 8 === 0) {
          const pct = Math.min(82, 18 + Math.round((processedChunkCounter / totalChunksAll) * 64));
          onProgress?.(pct, `در حال پردازش بخش ${processedChunkCounter} از ${totalChunksAll}...`);
          await new Promise<void>(resolve => setImmediate(resolve));
        }

        const blocks = extractHtmlBlocks(item.html);
        for (const blk of blocks) {
          if (blk.kind === 'img' && blk.imageDataUrl) {
            try {
              const norm = await normalizeImageBufferForDocx(blk.imageDataUrl, { isCover: false });
              if (norm && norm.buffer && norm.buffer.length > 16) {
                const size = getProportionalDocxSize(norm.buffer);
                docChildren.push(
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    spacing: { before: 220, after: 220 },
                    children: [
                      new ImageRun({
                        data: norm.buffer,
                        transformation: size,
                        type: norm.type,
                      } as any),
                    ],
                  })
                );
              }
            } catch (imgErr: any) {
              console.warn('[DOCX ImageRun Skip]:', imgErr?.message || imgErr);
            }
            continue;
          }

          if (blk.kind === 'divider') {
            docChildren.push(
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 280, after: 280 },
                bidirectional: true,
                children: [
                  new TextRun({
                    text: '✤ ───── ❦ ───── ✤',
                    font: fontDef,
                    size: 20,
                    color: accentColor,
                  }),
                ],
              })
            );
            continue;
          }

          const innerHtml = blk.innerHtml || '';
          const plain = decodeHtmlEntities(innerHtml.replace(/<[^>]+>/g, '')).trim();
          if (!plain) continue;

          if (blk.kind === 'h1') {
            docChildren.push(
              new Paragraph({
                heading: HeadingLevel.HEADING_1,
                alignment: AlignmentType.CENTER,
                spacing: { before: isCompactRef ? 240 : 480, after: isCompactRef ? 120 : 260 },
                bidirectional: true,
                children: [
                  new TextRun({
                    text: plain,
                    font: fontDef,
                    size: isCompactRef ? Math.min(h1DocxSize, 32) : h1DocxSize,
                    bold: true,
                    color: h1Color,
                    rightToLeft: true,
                  }),
                ],
              })
            );
          } else if (blk.kind === 'h2') {
            docChildren.push(
              new Paragraph({
                heading: HeadingLevel.HEADING_2,
                alignment: AlignmentType.START,
                spacing: { before: isCompactRef ? 160 : 380, after: isCompactRef ? 80 : 180 },
                bidirectional: true,
                children: [
                  new TextRun({
                    text: plain,
                    font: fontDef,
                    size: isCompactRef ? Math.min(h2DocxSize, 26) : h2DocxSize,
                    bold: true,
                    color: h2Color,
                    rightToLeft: true,
                  }),
                ],
              })
            );
          } else if (blk.kind === 'h3') {
            docChildren.push(
              new Paragraph({
                heading: HeadingLevel.HEADING_3,
                alignment: AlignmentType.START,
                spacing: { before: isCompactRef ? 120 : 280, after: isCompactRef ? 60 : 140 },
                bidirectional: true,
                children: [
                  new TextRun({
                    text: plain,
                    font: fontDef,
                    size: isCompactRef ? Math.min(h3DocxSize, 22) : h3DocxSize,
                    bold: true,
                    color: h3Color,
                    rightToLeft: true,
                  }),
                ],
              })
            );
          } else if (blk.kind === 'blockquote') {
            docChildren.push(
              new Paragraph({
                alignment: AlignmentType.START,
                spacing: { before: 220, after: 220 },
                indent: { right: 640 },
                bidirectional: true,
                border: {
                  right: { color: h2Color, size: 24, style: BorderStyle.SINGLE },
                },
                children: [
                  new TextRun({
                    text: '« ',
                    font: fontDef,
                    size: 22,
                    color: h2Color,
                    rightToLeft: true,
                  }),
                  ...parseHtmlToTextRuns(innerHtml, textColor, bodyDocxSize),
                  new TextRun({
                    text: ' »',
                    font: fontDef,
                    size: 22,
                    color: h2Color,
                    rightToLeft: true,
                  }),
                ],
              })
            );
          } else if (blk.kind === 'footnote') {
            if (isCompactRef) {
              docChildren.push(
                new Paragraph({
                  alignment: AlignmentType.START,
                  spacing: { before: 0, after: 35, line: 235 },
                  bidirectional: true,
                  children: parseHtmlToTextRuns(innerHtml, textColor, 16),
                })
              );
            } else {
              docChildren.push(
                new Paragraph({
                  alignment: AlignmentType.START,
                  spacing: { before: 140, after: 140, line: 340 },
                  bidirectional: true,
                  border: {
                    top: { color: 'CBD5E1', size: 6, style: BorderStyle.DASHED },
                  },
                  children: parseHtmlToTextRuns(innerHtml, '475569', 20),
                })
              );
            }
          } else {
            const runs = parseHtmlToTextRuns(innerHtml, textColor, isCompactRef ? 16 : bodyDocxSize);
            if (runs.length > 0) {
              docChildren.push(
                new Paragraph({
                  alignment: isCompactRef ? AlignmentType.START : paraAlignment,
                  spacing: isCompactRef
                    ? { line: 235, before: 0, after: 35 }
                    : { line: pLineSpacing, before: pSpacingBefore, after: pSpacingAfter },
                  bidirectional: true,
                  children: runs,
                })
              );
            }
          }
        }
      }
    }

    if (docChildren.length === 0) {
      docChildren.push(
        new Paragraph({
          alignment: AlignmentType.START,
          bidirectional: true,
          children: [
            new TextRun({
              text: stripIllegalXmlChars(cleanTitle || 'کتاب ترجمه شده'),
              font: fontDef,
              size: bodyDocxSize,
              color: textColor,
              rightToLeft: true,
            }),
          ],
        })
      );
    }

    const topMarginMm =
      design.topMargin === 'compact'
        ? 12
        : design.topMargin === 'generous'
        ? 22
        : design.topMargin === 'extra_generous'
        ? 28
        : 16;
    const topMarginTwips = Math.round(topMarginMm * 56.7);
    const sideMarginMm = resolveSideMarginMm(design.customSideMarginMm, design.pageMargin);
    const sideMarginTwips = Math.round(sideMarginMm * 56.7);

    const doc = new Document({
      styles: {
        default: {
          document: {
            run: {
              font: fontDef,
              rightToLeft: true,
              size: bodyDocxSize,
              color: textColor,
            },
            paragraph: {
              alignment: AlignmentType.START,
              spacing: { line: pLineSpacing, after: pSpacingAfter },
            },
          },
        },
      },
      background: {
        color: pageBgColor,
      },
      sections: [
        ...(coverImageSection ? [coverImageSection] : []),
        {
          properties: {
            titlePage: showTitlePage,
            page: {
              size: { width: pageDims.widthTwips, height: pageDims.heightTwips },
              margin: {
                top: topMarginTwips,
                bottom: topMarginTwips,
                left: sideMarginTwips,
                right: sideMarginTwips,
              },
            },
          },
          headers:
            showHeader && headerText
              ? {
                  default: new Header({
                    children: [
                      new Paragraph({
                        alignment: AlignmentType.CENTER,
                        bidirectional: true,
                        spacing: { after: 120 },
                        border: {
                          bottom: {
                            color: headerFooterBorderColor,
                            space: 4,
                            style: BorderStyle.SINGLE,
                            size: 6,
                          },
                        },
                        children: [
                          new TextRun({
                            text: headerText,
                            font: fontDef,
                            size: 18,
                            color: headerColor,
                            rightToLeft: true,
                          }),
                        ],
                      }),
                    ],
                  }),
                }
              : undefined,
          footers:
            (showFooter && footerText) || showPageNumbers
              ? {
                  default: new Footer({
                    children: [
                      new Paragraph({
                        alignment: AlignmentType.CENTER,
                        bidirectional: true,
                        spacing: { before: 120 },
                        border: {
                          top: {
                            color: headerFooterBorderColor,
                            space: 4,
                            style: BorderStyle.SINGLE,
                            size: 6,
                          },
                        },
                        children: [
                          ...(footerText
                            ? [
                                new TextRun({
                                  text: showPageNumbers ? `${footerText} • صفحه ` : footerText,
                                  font: fontDef,
                                  size: 18,
                                  color: footerColor,
                                  rightToLeft: true,
                                }),
                              ]
                            : showPageNumbers
                            ? [
                                new TextRun({
                                  text: 'صفحه ',
                                  font: fontDef,
                                  size: 18,
                                  color: footerColor,
                                  rightToLeft: true,
                                }),
                              ]
                            : []),
                          ...(showPageNumbers
                            ? [
                                new TextRun({
                                  children: [PageNumber.CURRENT],
                                  font: fontDef,
                                  size: 18,
                                  color: footerColor,
                                  rightToLeft: true,
                                }),
                              ]
                            : []),
                        ],
                      }),
                    ],
                  }),
                }
              : undefined,
          children: docChildren,
        },
      ],
    });

    onProgress?.(88, 'در حال بسته‌بندی نهایی فایل Word (.docx)...');
    const buffer = await Packer.toBuffer(doc);
    const safeAsciiName = `book-${(bookId || 'export').replace(/[^a-zA-Z0-9_-]/g, '')}.docx`;
    onProgress?.(100, 'فایل Word آماده دانلود است.');

    return { buffer, cleanTitle, safeAsciiName };
}

// ==========================================
// Async Background DOCX Export Job Store
// Prevents Nginx/Cloudflare 60s HTTP timeout on heavy 150-1000+ page books
// ==========================================
interface DocxExportJob {
  id: string;
  userId: string;
  status: 'processing' | 'completed' | 'failed';
  progressPercent: number;
  message: string;
  error?: string;
  filePath?: string;
  cleanTitle?: string;
  safeAsciiName?: string;
  sizeBytes?: number;
  createdAt: number;
}

const DOCX_JOBS_DIR = path.join(os.tmpdir(), 'bt_docx_jobs');
const DOCX_JOB_TTL_MS = 20 * 60 * 1000;
const DOCX_JOB_ID_REGEX = /^[a-f0-9]{24,32}$/;

function ensureDocxJobsDir() {
  try {
    if (!fs.existsSync(DOCX_JOBS_DIR)) {
      fs.mkdirSync(DOCX_JOBS_DIR, { recursive: true });
    }
  } catch {}
}

function getDocxJobMetaPath(jobId: string): string {
  return path.join(DOCX_JOBS_DIR, `${jobId}.json`);
}

function writeDocxJobMeta(job: DocxExportJob) {
  try {
    ensureDocxJobsDir();
    const metaPath = getDocxJobMetaPath(job.id);
    const tmpPath = `${metaPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(job), 'utf8');
    fs.renameSync(tmpPath, metaPath);
  } catch (err) {
    console.warn('[DOCX Job Meta Write Warning]:', err);
  }
}

function readDocxJobMeta(jobId: string): DocxExportJob | null {
  try {
    const metaPath = getDocxJobMetaPath(jobId);
    if (!fs.existsSync(metaPath)) return null;
    const raw = fs.readFileSync(metaPath, 'utf8');
    return JSON.parse(raw) as DocxExportJob;
  } catch {
    return null;
  }
}

function cleanupExpiredDocxJobs() {
  try {
    ensureDocxJobsDir();
    const now = Date.now();
    const files = fs.readdirSync(DOCX_JOBS_DIR);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const metaPath = path.join(DOCX_JOBS_DIR, file);
      try {
        const job = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as DocxExportJob;
        if (now - (job.createdAt || 0) > DOCX_JOB_TTL_MS) {
          if (job.filePath && fs.existsSync(job.filePath)) {
            fs.unlinkSync(job.filePath);
          }
          fs.unlinkSync(metaPath);
        }
      } catch {
        try {
          const stat = fs.statSync(metaPath);
          if (now - stat.mtimeMs > DOCX_JOB_TTL_MS) fs.unlinkSync(metaPath);
        } catch {}
      }
    }
  } catch {}
}

export async function handleStartDocxExportJob(req: express.Request, res: express.Response) {
  try {
    cleanupExpiredDocxJobs();
    const reqUser = getRequestUser(req);
    const body = req.body || {};
    const bookId = typeof body.bookId === 'string' ? body.bookId.trim() : '';

    // Pre-validate ownership synchronously before spawning background build
    if (bookId && bookId !== 'placeholder_book' && !bookId.startsWith('sample_')) {
      const serverBook = db.getBookById(bookId);
      if (!serverBook) {
        return res.status(404).json({ error: 'کتاب مورد نظر یافت نشد.' });
      }
      const isStaffOrAdmin = reqUser && (reqUser.role === 'admin' || reqUser.role === 'staff');
      const isOwner = reqUser && serverBook.userId === reqUser.id;
      if (serverBook.userId && !isOwner && !isStaffOrAdmin) {
        return res.status(403).json({ error: 'شما اجازه خروجی گرفتن از این کتاب را ندارید.' });
      }
    }

    const jobId = crypto.randomBytes(16).toString('hex');
    const job: DocxExportJob = {
      id: jobId,
      userId: reqUser?.id || 'guest',
      status: 'processing',
      progressPercent: 2,
      message: 'در حال آماده‌سازی تولید فایل Word در سرور...',
      createdAt: Date.now(),
    };
    writeDocxJobMeta(job);

    // Run heavy DOCX generation asynchronously so HTTP response returns immediately (zero proxy timeout)
    setImmediate(async () => {
      try {
        let lastWrittenPct = -1;
        const result = await generateDocxBufferForRequest(body, reqUser, (pct, msg) => {
          job.progressPercent = pct;
          job.message = msg;
          if (pct - lastWrittenPct >= 5 || pct >= 85) {
            lastWrittenPct = pct;
            writeDocxJobMeta(job);
          }
        });
        ensureDocxJobsDir();
        const tmpFilePath = path.join(DOCX_JOBS_DIR, `${jobId}.docx`);
        fs.writeFileSync(tmpFilePath, result.buffer);
        job.filePath = tmpFilePath;
        job.cleanTitle = result.cleanTitle;
        job.safeAsciiName = result.safeAsciiName;
        job.sizeBytes = result.buffer.length;
        job.progressPercent = 100;
        job.message = 'فایل Word با موفقیت آماده شد.';
        job.status = 'completed';
        writeDocxJobMeta(job);
      } catch (err: any) {
        console.error(`[Export Docx Job ${jobId} Error]:`, err);
        job.status = 'failed';
        job.error = err?.message || 'خطا در ساخت فایل Word در سرور';
        job.message = job.error || 'خطا در ساخت فایل Word';
        writeDocxJobMeta(job);
      }
    });

    return res.status(202).json({
      success: true,
      jobId,
      status: job.status,
      progressPercent: job.progressPercent,
      message: job.message,
    });
  } catch (err: any) {
    console.error('[Start Docx Job Error]:', err);
    return res.status(500).json({ error: err?.message || 'خطا در شروع ساخت فایل Word' });
  }
}

export function handleGetDocxExportJobStatus(req: express.Request, res: express.Response) {
  const jobId = String(req.params.jobId || '');
  if (!DOCX_JOB_ID_REGEX.test(jobId)) {
    return res.status(400).json({ error: 'شناسه عملیات نامعتبر است.' });
  }
  const job = readDocxJobMeta(jobId);
  if (!job) {
    return res.status(404).json({ error: 'عملیات خروجی یافت نشد یا منقضی شده است.' });
  }
  const reqUser = getRequestUser(req);
  const isStaffOrAdmin = reqUser && (reqUser.role === 'admin' || reqUser.role === 'staff');
  if (job.userId !== 'guest' && (!reqUser || (reqUser.id !== job.userId && !isStaffOrAdmin))) {
    return res.status(403).json({ error: 'دسترسی غیرمجاز به عملیات خروجی.' });
  }

  return res.json({
    jobId: job.id,
    status: job.status,
    progressPercent: job.progressPercent,
    message: job.message,
    error: job.error,
    sizeBytes: job.sizeBytes,
    fileName: job.cleanTitle ? `${job.cleanTitle}.docx` : undefined,
  });
}

export function handleDownloadDocxExportJob(req: express.Request, res: express.Response) {
  req.setTimeout(0);
  res.setTimeout(0);

  const jobId = String(req.params.jobId || '');
  if (!DOCX_JOB_ID_REGEX.test(jobId)) {
    return res.status(400).json({ error: 'شناسه عملیات نامعتبر است.' });
  }
  const job = readDocxJobMeta(jobId);
  if (!job || job.status !== 'completed' || !job.filePath || !fs.existsSync(job.filePath)) {
    return res.status(404).json({ error: 'فایل Word آماده نشده یا منقضی شده است.' });
  }
  const reqUser = getRequestUser(req);
  const isStaffOrAdmin = reqUser && (reqUser.role === 'admin' || reqUser.role === 'staff');
  if (job.userId !== 'guest' && (!reqUser || (reqUser.id !== job.userId && !isStaffOrAdmin))) {
    return res.status(403).json({ error: 'دسترسی غیرمجاز به دانلود فایل.' });
  }

  let exactSize = job.sizeBytes || 0;
  try {
    exactSize = fs.statSync(job.filePath).size;
  } catch {}

  const isInlineFetch = req.query.inline === '1' || req.query.inline === 'true';
  const utf8FileName = encodeURIComponent(`${(job.cleanTitle || 'book').replace(/[\r\n"]/g, '')}.docx`);
  const safeAsciiName = (job.safeAsciiName || 'book-export.docx').replace(/[^a-zA-Z0-9._-]/g, '_');

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Accel-Buffering', 'no');

  if (isInlineFetch) {
    // Prevents browser download-manager extensions (e.g. IDM) from hijacking JS fetch() and causing "Failed to fetch"
    res.setHeader('Content-Type', 'application/octet-stream');
  } else {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${safeAsciiName}"; filename*=UTF-8''${utf8FileName}`);
  }
  if (exactSize > 0) {
    res.setHeader('Content-Length', String(exactSize));
  }

  const stream = fs.createReadStream(job.filePath);
  stream.on('error', (err) => {
    console.error('[Download Docx Job Stream Error]:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'خطا در ارسال فایل Word.' });
    } else {
      res.end();
    }
  });
  stream.pipe(res);
}

export async function handleExportDocxRequest(req: express.Request, res: express.Response) {
  try {
    req.setTimeout(300_000);
    res.setTimeout(300_000);
    const reqUser = getRequestUser(req);
    const result = await generateDocxBufferForRequest(req.body || {}, reqUser);
    const utf8FileName = encodeURIComponent(`${result.cleanTitle}.docx`);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${result.safeAsciiName}"; filename*=UTF-8''${utf8FileName}`);
    res.setHeader('Content-Length', String(result.buffer.length));
    return res.send(result.buffer);
  } catch (err: any) {
    console.error('[Export Docx Server Error]:', err);
    if (!res.headersSent) {
      const code = err instanceof DocxExportHttpError ? err.statusCode : 500;
      return res.status(code).json({ error: err?.message || 'خطا در ساخت فایل Word در سرور' });
    }
  }
}
