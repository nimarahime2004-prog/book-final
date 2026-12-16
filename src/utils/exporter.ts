import type {
  Document as DocumentType,
  Paragraph as ParagraphType,
  TextRun as TextRunType,
} from 'docx';
import { BookProject, BookChunk, BookDesignConfig } from '../types.ts';
import { BOOK_THEMES, DEFAULT_DESIGN_CONFIG } from '../constants/themes.ts';
import { resolveApiUrl } from './aiClient.ts';
import {
  cleanEmbeddedImageWrappers,
  stripDottedTocUnderlines,
  findRepeatedLogoImageSrcs,
  removeDisallowedImagesFromHtml,
  isReferenceOrBibliographyChunk,
  resolveSideMarginMm,
} from './bookContentRules.ts';

export { isReferenceOrBibliographyChunk };

/**
 * Clean chapter titles by removing artificial chunk suffixes like:
 * "(بخش 1)", "(بخش ۱)", "- بخش 1", "بخش 1", "[Part 1]", "(Part 1)", etc.
 */
export function cleanChapterTitle(title: any): string {
  if (!title) return 'فصل کتاب';
  const str = typeof title === 'string' ? title : String(title);
  try {
    let cleaned = str
      .replace(/\s*[\(\[\{]\s*بخش\s*[0-9۰-۹IVXLCDMivxlcdm]+\s*[\)\]\}]/gi, '')
      .replace(/\s*[-–—|:]\s*بخش\s*[0-9۰-۹IVXLCDMivxlcdm]+/gi, '')
      .replace(/\s+بخش\s+[0-9۰-۹IVXLCDMivxlcdm]+$/gi, '')
      .replace(/\s*[\(\[\{]\s*(?:Part|Section|Chunk)\s*[0-9۰-۹IVXLCDMivxlcdm]+\s*[\)\]\}]/gi, '')
      .replace(/\s*[-–—|:]\s*(?:Part|Section|Chunk)\s*[0-9۰-۹IVXLCDMivxlcdm]+/gi, '')
      .trim();

    return cleaned || 'فصل کتاب';
  } catch (e) {
    return str || 'فصل کتاب';
  }
}

/**
 * Splits run-on walls of text or blocks with breaks into elegant, distinct paragraphs.
 * Enforces strong readability, appropriate line-height, and generous margins between paragraphs.
 */
export function formatToDistinctParagraphs(html: string): string {
  if (!html || typeof html !== 'string' || !html.trim()) return '';

  try {
    let clean = sanitizeTranslatedHtml(html);

    // 1. Table of Contents Smart Separation
    // If text contains "فهرست مطالب" or "فهرست", extract title and separate items onto individual lines
    if (/فهرست مطالب|فهرست/i.test(clean)) {
      clean = clean.replace(/<p([^>]*)>\s*(?:#\s*)?(?:فهرست مطالب|فهرست)(?:[:：]|\s*<br\s*[\/]?>|\s*\n)?([\s\S]*?)<\/p>/gi, (_whole, _attrs, innerContent) => {
        let itemsHtml = '';
        const rawItems = innerContent
          .split(/<br\s*[\/]?>|\n|(?=[۰-۹0-9]+[-–.])/i)
          .map((s: string) => s.trim())
          .filter(Boolean);

        if (rawItems.length > 1) {
          itemsHtml = rawItems
            .map((item: string) => `<p style="line-height: 2.1; font-size: 13pt; margin-bottom: 10px; padding-bottom: 2px; text-align: right;">${item}</p>`)
            .join('\n');
        } else if (innerContent.trim()) {
          itemsHtml = `<p style="line-height: 2.1; font-size: 13pt; margin-bottom: 10px; padding-bottom: 2px; text-align: right;">${innerContent.trim()}</p>`;
        }
        return `<h1 style="color: #1a365d; font-size: 24pt; margin-bottom: 24px; text-align: center; font-weight: 800;">فهرست مطالب</h1>\n${itemsHtml}`;
      });
    }

    // 2. If text doesn't contain any <p>, <h1>, <h2> tags at all, wrap distinct blocks into <p>
    if (!/<(p|h[1-3]|blockquote|div)[\s>]/i.test(clean)) {
      const rawParagraphs = clean
        .split(/\n\s*\n/)
        .map(p => p.trim())
        .filter(Boolean);

      return rawParagraphs
        .map(p => {
          const lines = p.split('\n').map(l => l.trim()).filter(Boolean);
          if (lines.length >= 2 && lines.every(l => l.length < 85)) {
            return lines
              .map(l => `<p style="line-height: 2.1; font-size: 13pt; margin-bottom: 10px; padding-bottom: 2px; text-align: right;">${l}</p>`)
              .join('\n');
          }
          const textWithBreaks = p.replace(/\n/g, '<br/>');
          return `<p style="line-height: 2.2; font-size: 12.5pt; text-align: justify; margin-bottom: 24px;">${textWithBreaks}</p>`;
        })
        .join('\n\n');
    }

    // 3. If single <p> tags contain multiple consecutive <br><br> or linebreaks, break them into separate paragraphs
    clean = clean.replace(/<p([^>]*)>([\s\S]*?)<\/p>/gi, (match, attrs, content) => {
      // If the paragraph has <br> or multiple breaks, split into multiple <p>
      if (/<br\s*[\/]?>|\n/i.test(content)) {
        const parts = content
          .split(/<br\s*[\/]?>\s*<br\s*[\/]?>|\n\s*\n|<br\s*[\/]?>|\n/i)
          .map((part: string) => part.trim())
          .filter(Boolean);

        if (parts.length > 1) {
          const allShort = parts.every((p: string) => p.length < 90);
          return parts
            .map((part: string) => {
              if (allShort) {
                return `<p style="line-height: 2.1; font-size: 13pt; margin-bottom: 10px; padding-bottom: 2px; text-align: right;">${part}</p>`;
              }
              return `<p${attrs || ' style="line-height: 2.2; font-size: 12.5pt; text-align: justify; margin-bottom: 24px;"'}>${part}</p>`;
            })
            .join('\n\n');
        }
      }

      // Ensure margin-bottom is at least 24px in style attribute for clear separation
      if (!attrs.includes('margin-bottom')) {
        return `<p${attrs} style="margin-bottom: 24px; line-height: 2.2; font-size: 12.5pt; text-align: justify;">${content}</p>`;
      }
      return match;
    });

    return clean;
  } catch (e) {
    return html;
  }
}

/**
 * Strips raw URLs and ugly hyperlinks from book text.
 * Books should not contain printed raw URLs like https://... or giant links.
 * Descriptive anchor texts like <a href="...">متن</a> are retained as clean plain text.
 */
export function stripBookUrls(html: string): string {
  if (!html || typeof html !== 'string') return '';
  try {
    let cleaned = html;

    // 1. If anchor tag text itself is a URL, remove the whole anchor tag
    cleaned = cleaned.replace(/<a\s+[^>]*href=["'][^"']*["'][^>]*>\s*https?:\/\/[^\s<]+<\/a>/gi, '');
    cleaned = cleaned.replace(/<a\s+[^>]*href=["'][^"']*["'][^>]*>\s*www\.[^\s<]+<\/a>/gi, '');

    // 2. If anchor tag has descriptive text, keep only the descriptive text and drop the <a> link wrapper
    cleaned = cleaned.replace(/<a\s+[^>]*href=["'][^"']*["'][^>]*>([\s\S]*?)<\/a>/gi, '$1');

    // 3. Remove raw URLs in plain text: https://... or http://...
    cleaned = cleaned.replace(/https?:\/\/[^\s<>"'\)]+/gi, '');

    // 4. Remove www.... links in plain text
    cleaned = cleaned.replace(/(?:^|\s)(?:www\.)[a-z0-9\-]+(?:\.[a-z0-9\-]+)+(?:\/[^\s<>"'\)]*)?/gi, ' ');

    // 5. Clean up any leftover empty parentheses or brackets like () or [] or [ ]
    cleaned = cleaned.replace(/\(\s*\)/g, '');
    cleaned = cleaned.replace(/\[\s*\]/g, '');
    cleaned = cleaned.replace(/\s{2,}/g, ' ');

    return cleaned.trim();
  } catch (e) {
    return html;
  }
}

/**
 * Formats footnotes, endnotes, and references into distinct, publication-grade styling.
 * In `compactMode` (for end-of-book References / Bibliography / Notes sections), formats entries
 * densely so hundreds of citations take compact space instead of inflating into 50+ pages.
 */
export function formatFootnotesAndReferences(html: string, options?: { compactMode?: boolean }): string {
  if (!html || typeof html !== 'string') return '';
  try {
    let formatted = html;

    if (options?.compactMode) {
      // Collapse any previously rendered bloated .book-footnote boxes inside references into compact entries
      formatted = formatted.replace(
        /<div\b[^>]*class=["'][^"']*book-footnote[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi,
        (_m, inner: string) => `<p class="book-ref-entry">${inner.trim()}</p>`
      );

      // Strip inflated spacing / oversized font styles from reference paragraphs
      formatted = formatted.replace(/<p([^>]*)>/gi, (_m, attrs: string) => {
        const cleaned = attrs
          .replace(/(?:margin-bottom|margin-top|padding-bottom|padding-top|line-height|font-size)\s*:\s*[^;"]*;?/gi, '');
        return `<p${cleaned}>`;
      });

      formatted = formatted.replace(
        /<p([^>]*)>\s*(\[[0-9۰-۹IVXLCDMivxlcdm]+\]|\([0-9۰-۹IVXLCDMivxlcdm]+\)|(?:پانویس|پاورقی|پی‌نوشت|یادداشت)\s*[:：]|[0-9۰-۹]+\s*[-–.)]\s+)([\s\S]*?)<\/p>/gi,
        (_match, _attrs, num, content) => {
          return `<p class="book-ref-entry"><span class="book-ref-num">${num}</span> ${content}</p>`;
        }
      );
      return formatted;
    }

    // Standard in-body footnote box styling
    formatted = formatted.replace(
      /<p([^>]*)>\s*(\[[0-9۰-۹IVXLCDMivxlcdm]+\]|\([0-9۰-۹IVXLCDMivxlcdm]+\)|(?:پانویس|پاورقی|پی‌نوشت|یادداشت)\s*[:：]|[0-9۰-۹]+\s*[-–.)]\s+)([\s\S]*?)<\/p>/gi,
      (_match, _attrs, num, content) => {
        return `<div class="book-footnote"><span class="book-footnote-badge">${num}</span> <span class="book-footnote-text">${content}</span></div>`;
      }
    );

    return formatted;
  } catch (e) {
    return html;
  }
}

/**
 * Removes any artificial chunk headers injected by AI models into HTML, strips raw URLs,
 * strips dotted TOC underlines and dark pill image wrappers, and formats footnotes or compact references.
 */
export function sanitizeTranslatedHtml(
  html: string,
  sharedSeenImgSrcs?: Set<string>,
  options?: { compactReferences?: boolean; blockedImgSrcs?: Set<string> }
): string {
  if (!html || typeof html !== 'string') return '';
  try {
    // Strip ugly raw URLs, dark-card image wrappers, and dotted TOC underlines
    let sanitized = stripDottedTocUnderlines(cleanEmbeddedImageWrappers(stripBookUrls(html)));

    sanitized = sanitized
      .replace(/<span[^>]*style=["'][^"']*#(?:9b2c2c|c53030|e53e3e)[^"']*["'][^>]*>([^<]*)<\/span>/gi, '$1')
      .replace(/<span[^>]*class=["'][^"']*highlight[^"']*["'][^>]*>([^<]*)<\/span>/gi, '$1')
      .replace(/<h[1-3][^>]*>\s*مقدمه و بخش نخست\s*(?:\([^\)]*\))?\s*<\/h[1-3]>/gi, '')
      .replace(/<h[1-3][^>]*>[^<]*[\(\[\{]\s*بخش\s*[0-9۰-۹IVXLCDMivxlcdm]+\s*[\)\]\}][^<]*<\/h[1-3]>/gi, '')
      .replace(/<p[^>]*>\s*[\(\[\{]?\s*بخش\s*[0-9۰-۹IVXLCDMivxlcdm]+\s*[\)\]\}]?\s*<\/p>/gi, '')
      .replace(/(?:margin-right|margin-left|padding-right|padding-left|text-indent)\s*:\s*[^;"]+;?/gi, '')
      // Strip chatbot conversational remarks and meta-fillers (bounded quantifiers to prevent backtracking hangs)
      .replace(/(?:<p[^>]*>)?\s*(?:اگر|چنانچه|در\s+صورت\s+اینکه|در\s+صورتی\s+که|لطفاً|خواهشمند\s+است)\s+(?:متن\s+اصلی|متن\s+کتاب|پاراگراف‌ها|دیالوگ‌ها|ادامه\s+متن)[^<]{0,400}(?:ارائه\s+می‌?کنم|ترجمه\s+خواهم\s+کرد|ارسال\s+فرمایید|ارسال\s+کنید|در\s+اختیار\s+قرار\s+دهید|خدمت\s+شما\s+ارائه\s+می‌?گردد)[.!?؟\s]*(?:<\/p>)?/gi, '')
      .replace(/(?:<p[^>]*>)?\s*اگر\s+متن\s+اصلی\s*\([^\)]*\)\s*را\s+ارسال\s+کنید[^<]{0,300}(?:<\/p>)?/gi, '')
      .replace(/(?:<p[^>]*>)?\s*[^<]{0,200}رعایت\s+واژگان\s+تثبیت[^<]{0,200}پیوند\s+ریتمیک[^<]{0,120}(?:<\/p>)?/gi, '')
      .replace(/(?:<p[^>]*>)?\s*(?:لطفاً|خواهشمند\s+است)\s+متن\s+اصلی\s+را\s+ارسال\s+کنید[.!?؟\s]*(?:<\/p>)?/gi, '')
      .replace(/(?:<p[^>]*>)?\s*(?:Please provide the text|If you provide the text|Waiting for the text)[^<]{0,300}(?:<\/p>)?/gi, '')
      .trim();

    if (options?.blockedImgSrcs && options.blockedImgSrcs.size > 0 && sanitized.includes('<img')) {
      sanitized = removeDisallowedImagesFromHtml(sanitized, options.blockedImgSrcs);
    }

    // Fast & safe per-chunk image deduplication
    if (sanitized.includes('<img')) {
      const seenSrcs = sharedSeenImgSrcs || new Set<string>();
      sanitized = sanitized.replace(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi, (match, src) => {
        if (!src) return match;
        if (seenSrcs.has(src)) {
          return '';
        }
        seenSrcs.add(src);
        return match;
      });
      // Clean up empty figure or wrapper divs leftover after image removal
      sanitized = sanitized
        .replace(/<figure[^>]*>\s*<\/figure>/gi, '')
        .replace(/<div[^>]*class=["'][^"']*book-illustration-wrap[^"']*["'][^>]*>\s*<\/div>/gi, '');
    }

    // Format footnotes and references (compact mode for reference/bibliography sections)
    sanitized = formatFootnotesAndReferences(sanitized, { compactMode: options?.compactReferences });

    // Strip conflicting inline text-align on <p> tags so book alignment (justify / right) always applies cleanly
    sanitized = sanitized.replace(/<p\b([^>]*)>/gi, (_m, attrs: string) => {
      if (!attrs) return '<p>';
      const cleanedAttrs = attrs.replace(/text-align\s*:\s*(?:right|left|start|end|justify)\s*;?/gi, '');
      return `<p${cleanedAttrs}>`;
    });

    // If chunk has NO block tags at all (raw plain text / markdown lines), wrap into clean <p> paragraphs
    if (!/<(?:p|h[1-6]|div|blockquote|ul|ol|li|figure|section|article|table|hr)\b/i.test(sanitized)) {
      const rawBlocks = sanitized
        .split(/\r?\n\s*\r?\n|\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (rawBlocks.length > 0) {
        sanitized = rawBlocks.map((b) => `<p>${b}</p>`).join('\n');
      }
    } else {
      // Split <p> blocks containing <br> or blank lines into distinct <p> elements
      // (prevents glued lines AND fixes CSS justify which never justifies lines before <br>)
      sanitized = sanitized.replace(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi, (full, attrs: string, inner: string) => {
        if (!inner || !inner.trim()) return '';
        if (/<(?:img|figure|table|div|blockquote)\b/i.test(inner)) return full;

        let pieces: string[];
        if (/<br\s*\/?>|\r?\n\s*\r?\n/i.test(inner)) {
          pieces = inner
            .split(/<br\s*\/?>\s*<br\s*\/?>|<br\s*\/?>|\r?\n\s*\r?\n/gi)
            .map((s) => s.trim())
            .filter(Boolean);
        } else {
          pieces = [inner.trim()];
        }

        // Break abnormally long run-on wall-of-text paragraphs (> 650 plain chars, no complex inline tags)
        // cleanly at natural sentence boundaries so printed pages have proper Persian paragraph rhythm
        const finalPieces: string[] = [];
        for (const piece of pieces) {
          const plainLen = piece.replace(/<[^>]+>/g, '').trim().length;
          const hasInlineTags = /<[a-z][^>]*>/i.test(piece);
          if (plainLen > 650 && !hasInlineTags) {
            const sentences = piece.match(/[^.!?؟]+[.!?؟]+(?:\s+|$)|[^.!?؟]+$/g) || [piece];
            let acc = '';
            for (const sent of sentences) {
              const s = sent.trim();
              if (!s) continue;
              if (acc && acc.length + s.length > 420 && acc.length >= 220) {
                finalPieces.push(acc.trim());
                acc = s;
              } else {
                acc = acc ? `${acc} ${s}` : s;
              }
            }
            if (acc.trim()) finalPieces.push(acc.trim());
          } else {
            finalPieces.push(piece);
          }
        }

        if (finalPieces.length <= 1) {
          return `<p${attrs}>${finalPieces[0] || inner.trim()}</p>`;
        }
        return finalPieces.map((p) => `<p${attrs}>${p}</p>`).join('\n');
      });
    }

    return sanitized;
  } catch (e) {
    return html;
  }
}

/**
 * Converts formatted book HTML to clean plain text for easy manual editing.
 * Strips HTML markup while preserving paragraph breaks, headings, and quotes.
 */
export function htmlToPlainText(html: string): string {
  if (!html || typeof html !== 'string') return '';
  try {
    let clean = html;

    // Preserve image slots cleanly
    clean = clean.replace(/<figure[^>]*>[\s\S]*?<img[^>]*>[\s\S]*?<\/figure>|<div[^>]*class="[^"]*book-illustration-wrap[^"]*"[^>]*>[\s\S]*?<\/div>|<img[^>]*>/gi, '\n[[تصویر کتاب]]\n');
    clean = clean.replace(/(?:\[\[(?:تصویر کتاب|IMAGE_PRESERVED_SLOT_\d+)\]\]\s*){2,}/gi, '[[تصویر کتاب]]\n');

    // Replace block closures with double newlines
    clean = clean.replace(/<\/(p|h1|h2|h3|h4|blockquote|div)>/gi, '\n\n');
    clean = clean.replace(/<br\s*[\/]?>/gi, '\n');

    // Strip all other HTML tags
    clean = clean.replace(/<[^>]+>/g, '');

    // Decode common HTML entities
    clean = clean
      .replace(/&nbsp;/g, ' ')
      .replace(/&zwnj;/g, '\u200c')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");

    clean = clean.replace(/\n{3,}/g, '\n\n').trim();
    return clean;
  } catch (e) {
    return html.replace(/<[^>]+>/g, '');
  }
}

/**
 * Converts manually edited plain text back into standard publication-grade book HTML.
 * Formats paragraphs, detects headings, blockquotes, and restores preserved images.
 */
export function plainTextToHtml(plainText: string, originalHtml?: string): string {
  if (!plainText || !plainText.trim()) return '';

  // Extract distinct original high-res image blocks from originalHtml to prevent losing or duplicating images
  const originalImages: string[] = [];
  const seenOriginalFp = new Set<string>();
  if (originalHtml) {
    const imgMatches = originalHtml.match(/<div[^>]*class="[^"]*book-illustration-wrap[^"]*"[^>]*>[\s\S]*?<\/div>|<figure[^>]*>[\s\S]*?<\/figure>|<img[^>]*src=["']data:[^"']+["'][^>]*>/gi);
    if (imgMatches) {
      for (const m of imgMatches) {
        const fp = m.slice(0, 200);
        if (!seenOriginalFp.has(fp)) {
          seenOriginalFp.add(fp);
          originalImages.push(m);
        }
      }
    }
  }

  const blocks = plainText
    .split(/\n\s*\n/)
    .map(b => b.trim())
    .filter(Boolean);

  let imageIndex = 0;
  const htmlParts: string[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];

    // Check if block represents an image slot
    if (block.includes('[[تصویر کتاب]]') || block.includes('[[IMAGE_PRESERVED_SLOT_')) {
      if (imageIndex < originalImages.length) {
        htmlParts.push(originalImages[imageIndex]);
        imageIndex++;
      }
      continue;
    }

    // Fleuron and ornamental dividers (e.g. ✤ ── ❦ ── ✤)
    if (block.includes('❦') || block.includes('───') || block.startsWith('✤')) {
      htmlParts.push(`<div class="book-fleuron-divider" style="text-align: center; margin: 26px 0; font-size: 15pt; color: #b45309; letter-spacing: 5px;">✤ ───── ❦ ───── ✤</div>`);
      continue;
    }

    // Markdown-style Heading 1 or chapter title
    if (block.startsWith('# ')) {
      const headingText = block.replace(/^#\s*/, '').trim();
      htmlParts.push(`<h1 style="color: #1a365d; font-size: 24pt; margin-bottom: 22px; text-align: center;">${headingText}</h1>`);
    } else if (block.startsWith('## ')) {
      const headingText = block.replace(/^##\s*/, '').trim();
      htmlParts.push(`<h2 style="color: #2b6cb0; font-size: 18pt; margin-top: 28px; margin-bottom: 14px;">${headingText}</h2>`);
    } else if (block.startsWith('### ')) {
      const headingText = block.replace(/^###\s*/, '').trim();
      htmlParts.push(`<h3 style="color: #2c5282; font-size: 14pt; margin-top: 18px; margin-bottom: 10px;">${headingText}</h3>`);
    } else if (block.includes('💡') || block.includes('نکته کلیدی')) {
      // 💡 جعبه نکته کلیدی و خلاصه (Key Takeaway Box)
      const text = block.replace(/^[>*\s]*💡\s*(?:[*\s]*نکته کلیدی:?[*\s]*)?/i, '').trim();
      htmlParts.push(`
        <div class="book-callout book-callout-tip" style="background: #fffbeb; border-right: 4px solid #f59e0b; padding: 14px 18px; margin: 22px 0; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
          <div style="display: flex; align-items: center; gap: 8px; font-weight: 800; color: #b45309; margin-bottom: 6px; font-size: 11pt;">
            <span>💡</span>
            <span>نکته کلیدی و خلاصه فصل</span>
          </div>
          <p style="margin: 0; line-height: 2.0; font-size: 11.5pt; color: #78350f;">${text}</p>
        </div>
      `);
    } else if (block.includes('📜') || block.includes('نقل‌قول') || block.includes('نقل قول')) {
      // 📜 جعبه نقل قول زرین (Author / Golden Quote Box)
      const text = block.replace(/^[>*\s]*📜\s*(?:[*\s]*نقل‌?قول:?[*\s]*)?/i, '').trim();
      htmlParts.push(`
        <div class="book-callout book-callout-quote" style="background: #f0fdf4; border-right: 4px solid #10b981; padding: 14px 18px; margin: 22px 0; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
          <div style="display: flex; align-items: center; gap: 8px; font-weight: 800; color: #047857; margin-bottom: 6px; font-size: 11pt;">
            <span>📜</span>
            <span>کلام و نقل‌قول بزرگان</span>
          </div>
          <p style="margin: 0; line-height: 2.1; font-size: 12pt; color: #064e3b; font-style: italic;">«${text.replace(/^[«"]+|[»"]+$/g, '')}»</p>
        </div>
      `);
    } else if (block.includes('⚠️') || block.includes('توجه مهم') || block.includes('هشدار')) {
      // ⚠️ جعبه هشدار و توجه حساس (Warning Callout Box)
      const text = block.replace(/^[>*\s]*⚠️\s*(?:[*\s]*توجه مهم:?[*\s]*)?/i, '').trim();
      htmlParts.push(`
        <div class="book-callout book-callout-warning" style="background: #fef2f2; border-right: 4px solid #ef4444; padding: 14px 18px; margin: 22px 0; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
          <div style="display: flex; align-items: center; gap: 8px; font-weight: 800; color: #b91c1c; margin-bottom: 6px; font-size: 11pt;">
            <span>⚠️</span>
            <span>توجه مهم و تمایز مفهومی</span>
          </div>
          <p style="margin: 0; line-height: 2.0; font-size: 11.5pt; color: #7f1d1d;">${text}</p>
        </div>
      `);
    } else if (block.includes('❓') || block.includes('پرسش برای تامل') || block.includes('پرسش و تامل')) {
      // ❓ جعبه تامل و پرسش برای خواننده (Reflection / Study Box)
      const text = block.replace(/^[>*\s]*❓\s*(?:[*\s]*پرسش برای تامل:?[*\s]*)?/i, '').trim();
      htmlParts.push(`
        <div class="book-callout book-callout-question" style="background: #f0f9ff; border-right: 4px solid #0284c7; padding: 14px 18px; margin: 22px 0; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
          <div style="display: flex; align-items: center; gap: 8px; font-weight: 800; color: #0369a1; margin-bottom: 6px; font-size: 11pt;">
            <span>❓</span>
            <span>پرسش برای تامل و تمرین خواننده</span>
          </div>
          <p style="margin: 0; line-height: 2.0; font-size: 11.5pt; color: #0c4a6e;">${text}</p>
        </div>
      `);
    } else if (block.startsWith('[پانویس:') || block.startsWith('پانویس:')) {
      // 📝 یادداشت و پانویس استاندارد مترجم
      const text = block.replace(/^\[?پانویس:\s*|\]$/g, '').trim();
      htmlParts.push(`
        <div class="book-footnote" style="margin-top: 20px; padding-top: 10px; border-top: 1px dashed #cbd5e1; font-size: 9.5pt; color: #64748b; line-height: 1.8;">
          <strong style="color: #475569;">[پانویس مترجم]:</strong> ${text}
        </div>
      `);
    } else if (block.startsWith('> ') || block.startsWith('«')) {
      const quoteText = block.replace(/^>\s*/, '').trim();
      htmlParts.push(`<blockquote style="border-right: 4px solid #3182ce; padding: 12px 18px; margin: 18px 0; background: #f7fafc; color: #4a5568; font-style: italic;">${quoteText}</blockquote>`);
    } else if (/^(?:#\s*)?(?:فهرست مطالب|فهرست)(?:[:：]|\n|$)/i.test(block)) {
      // Dedicated Table of contents block
      const subLines = block.split('\n').map(l => l.trim()).filter(Boolean);
      const tocHeading = subLines[0].replace(/^#+\s*/, '').trim();
      htmlParts.push(`<h1 style="color: #1a365d; font-size: 24pt; margin-bottom: 24px; text-align: center; font-weight: 800;">${tocHeading}</h1>`);
      for (let s = 1; s < subLines.length; s++) {
        htmlParts.push(`<p style="line-height: 2.1; font-size: 13pt; margin-bottom: 10px; padding-bottom: 2px; text-align: right;">${subLines[s]}</p>`);
      }
    } else {
      const subLines = block.split('\n').map(l => l.trim()).filter(Boolean);
      // If block contains multiple short lines (TOC, poetry, headings, or list items)
      if (subLines.length >= 2 && subLines.every(l => l.length < 85)) {
        for (const line of subLines) {
          if (line.startsWith('# ')) {
            htmlParts.push(`<h1 style="color: #1a365d; font-size: 24pt; margin-bottom: 22px; text-align: center;">${line.replace(/^#\s*/, '')}</h1>`);
          } else if (line.startsWith('## ')) {
            htmlParts.push(`<h2 style="color: #2b6cb0; font-size: 18pt; margin-top: 28px; margin-bottom: 14px;">${line.replace(/^##\s*/, '')}</h2>`);
          } else if (line.startsWith('### ')) {
            htmlParts.push(`<h3 style="color: #2c5282; font-size: 14pt; margin-top: 18px; margin-bottom: 10px;">${line.replace(/^###\s*/, '')}</h3>`);
          } else {
            htmlParts.push(`<p style="line-height: 2.1; font-size: 13pt; margin-bottom: 10px; padding-bottom: 2px; text-align: right;">${line}</p>`);
          }
        }
      } else {
        // Standard publication body paragraphs split cleanly so line breaks never stretch under justify
        for (const subLine of subLines) {
          htmlParts.push(`<p style="line-height: 2.2; font-size: 12.5pt; margin-bottom: 24px;">${subLine}</p>`);
        }
      }
    }
  }

  // If there are remaining images not consumed, append them cleanly
  while (imageIndex < originalImages.length) {
    htmlParts.push(originalImages[imageIndex]);
    imageIndex++;
  }

  return htmlParts.join('\n');
}

/**
 * Retroactively recovers any <img> tags that existed in chunk.englishText
 * if they were dropped during AI translation, ensuring all original images transfer cleanly.
 */
export function recoverMissingChunkImages(englishText: string | undefined, translatedHtml: string): string {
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

export interface GroupedChapter {
  chapterKey: string;
  title: string;
  htmlContent: string;
  isReferenceSection?: boolean;
  sections?: Array<{ id: string; html: string; isReferenceSection?: boolean }>;
}

export function getDocxPageDimensions(trimSize?: string): {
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

/**
 * Detects an explicit cover image or an image-only cover page at the very start of the book,
 * returning the cover image data URL and cleaned chapters so it renders once as a full-page cover.
 */
export function extractLeadingCoverImageFromChapters(
  chapters: GroupedChapter[],
  explicitCoverImage?: string
): { coverImageSrc: string; chapters: GroupedChapter[] } {
  const manual = explicitCoverImage?.trim() || '';
  if (!Array.isArray(chapters) || chapters.length === 0) {
    return { coverImageSrc: manual, chapters: chapters || [] };
  }

  const firstCh = chapters[0];
  const firstHtml =
    Array.isArray(firstCh.sections) && firstCh.sections.length > 0
      ? firstCh.sections[0].html
      : firstCh.htmlContent || '';

  const imgRegex = /<img\b[^>]*\bsrc=["']((?:data:image\/|\/api\/book-assets\/)[^"']+)["'][^>]*>/i;
  const firstImgMatch = imgRegex.exec(firstHtml);
  const firstImgSrc = firstImgMatch ? firstImgMatch[1] : '';

  const stripNonProse = (h: string) =>
    h
      .replace(/<figcaption[^>]*>[\s\S]*?<\/figcaption>/gi, ' ')
      .replace(/<img[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&\w+;/g, ' ')
      .trim();

  const wordsCount = stripNonProse(firstHtml).split(/\s+/).filter(Boolean).length;

  const isLeadingCoverOnly = Boolean(firstImgSrc) && wordsCount <= 12;
  const resolvedCover = manual || (isLeadingCoverOnly ? firstImgSrc : '');

  const shouldStripFirstImg =
    Boolean(firstImgSrc) &&
    ((manual && firstImgSrc === manual && wordsCount <= 12) || (!manual && isLeadingCoverOnly));

  if (!shouldStripFirstImg) {
    return { coverImageSrc: resolvedCover, chapters };
  }

  const stripExactImage = (h: string) =>
    h
      .replace(/<figure[^>]*>[\s\S]*?<\/figure>/gi, (fig) =>
        fig.includes(firstImgSrc) ? '' : fig
      )
      .replace(/<div[^>]*class=["'][^"']*book-illustration-wrap[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, (wrap) =>
        wrap.includes(firstImgSrc) ? '' : wrap
      )
      .replace(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi, (tag, s) =>
        s === firstImgSrc ? '' : tag
      )
      .trim();

  const nextChapters = [...chapters];
  if (Array.isArray(firstCh.sections) && firstCh.sections.length > 0) {
    const cleanedSec0Html = stripExactImage(firstCh.sections[0].html);
    const remainingSec0Words = stripNonProse(cleanedSec0Html).split(/\s+/).filter(Boolean).length;
    const nextSections =
      remainingSec0Words === 0 && !cleanedSec0Html.includes('<img')
        ? firstCh.sections.slice(1)
        : [{ ...firstCh.sections[0], html: cleanedSec0Html }, ...firstCh.sections.slice(1)];

    if (nextSections.length === 0) {
      nextChapters.shift();
    } else {
      nextChapters[0] = {
        ...firstCh,
        sections: nextSections,
        htmlContent: firstCh.htmlContent ? stripExactImage(firstCh.htmlContent) : firstCh.htmlContent,
      };
    }
  } else {
    const cleanedHtml = stripExactImage(firstCh.htmlContent || '');
    const remainingWords = stripNonProse(cleanedHtml).split(/\s+/).filter(Boolean).length;
    if (remainingWords === 0 && !cleanedHtml.includes('<img')) {
      nextChapters.shift();
    } else {
      nextChapters[0] = { ...firstCh, htmlContent: cleanedHtml };
    }
  }

  return { coverImageSrc: resolvedCover, chapters: nextChapters };
}

/**
 * Groups consecutive chunks belonging to the same chapter into one continuous chapter flow.
 * Deduplicates images across the entire book in O(N) without re-running heavy regexes on concatenated mega-strings.
 */
export function groupChunksIntoChapters(
  chunks: BookChunk[],
  excludedChunkIds?: string[],
  pageRange?: { start?: number; end?: number }
): GroupedChapter[] {
  const excludedSet = new Set(excludedChunkIds || []);
  let sourceChunks = chunks || [];
  if (pageRange && (Number(pageRange.start) > 0 || Number(pageRange.end) > 0)) {
    const startIdx = Math.max(0, (Number(pageRange.start) || 1) - 1);
    const endIdx = Number(pageRange.end) > 0 ? Math.min(sourceChunks.length, Number(pageRange.end)) : sourceChunks.length;
    sourceChunks = sourceChunks.slice(startIdx, endIdx);
  }

  const validChunks = sourceChunks.filter(c =>
    c &&
    !c.isExcludedFromBook &&
    !excludedSet.has(c.id) &&
    c.translatedHtml &&
    c.translatedHtml.trim().length > 0
  );
  if (validChunks.length === 0) return [];

  // Detect repeated publisher logos / tiny repeated icons across >= 3 chunks
  const repeatedLogos =
    validChunks.length >= 3
      ? findRepeatedLogoImageSrcs(
          validChunks.map((c) => c.translatedHtml || c.englishText || ''),
          3
        )
      : undefined;

  // Check if chunks are primarily page-based (imported from PDF pages like "صفحه 1", "صفحه 2")
  const pageChunkCount = validChunks.filter(c => /^(صفحه|page)\s*\d+/i.test(c.chapterTitle?.trim() || '')).length;
  const isPageBased = pageChunkCount >= Math.min(2, validChunks.length);

  const chapters: GroupedChapter[] = [];
  let currentChapter: GroupedChapter | null = null;
  let inTrailingRefFlow = false;

  for (let i = 0; i < validChunks.length; i++) {
    const chunk = validChunks[i];
    const rawTitle = chunk.chapterTitle || 'فصل کتاب';
    const cleanedTitle = cleanChapterTitle(rawTitle);
    const isRefChunk = isReferenceOrBibliographyChunk(chunk) || (inTrailingRefFlow && i > validChunks.length * 0.65);
    if (isRefChunk && i > validChunks.length * 0.65) {
      inTrailingRefFlow = true;
    }

    const recoveredHtml = recoverMissingChunkImages(chunk.englishText, chunk.translatedHtml || '');
    const sanitizedChunkHtml = sanitizeTranslatedHtml(recoveredHtml, new Set<string>(), {
      compactReferences: isRefChunk,
      blockedImgSrcs: repeatedLogos,
    });
    if (!sanitizedChunkHtml) continue;

    const isThisChunkPage = /^(صفحه|page)\s*\d+/i.test(cleanedTitle);

    const chapterKey = isPageBased
      ? (isThisChunkPage ? (isRefChunk ? 'continuous_book_references' : 'continuous_book_stream') : cleanedTitle)
      : (chunk.chapterNumber ? `ch_${chunk.chapterNumber}` : cleanedTitle);

    const chapterTitle = (isPageBased && isThisChunkPage) ? '' : cleanedTitle;
    const sectionItem = { id: chunk.id || `sec_${i}`, html: sanitizedChunkHtml, isReferenceSection: isRefChunk };

    if (!currentChapter || currentChapter.chapterKey !== chapterKey) {
      currentChapter = {
        chapterKey,
        title: chapterTitle,
        htmlContent: sanitizedChunkHtml,
        isReferenceSection: isRefChunk,
        sections: [sectionItem],
      };
      chapters.push(currentChapter);
    } else {
      currentChapter.sections!.push(sectionItem);
      currentChapter.htmlContent += `\n${sanitizedChunkHtml}`;
      if (isRefChunk) currentChapter.isReferenceSection = true;
    }
  }

  return chapters;
}

/**
 * Cooperative async version of groupChunksIntoChapters for 100-500+ page print preparation.
 * Yields to the browser main thread every 15 chunks so Chrome never pops "Page Unresponsive",
 * and omits mega-string concatenation when only `sections` are needed for incremental DOM rendering.
 */
export async function prepareChaptersForPrintAsync(
  chunks: BookChunk[],
  options?: {
    excludedChunkIds?: string[];
    pageRange?: { start?: number; end?: number };
    onProgress?: (processed: number, total: number) => void;
  }
): Promise<GroupedChapter[]> {
  const excludedSet = new Set(options?.excludedChunkIds || []);
  let sourceChunks = chunks || [];
  if (options?.pageRange && (Number(options.pageRange.start) > 0 || Number(options.pageRange.end) > 0)) {
    const startIdx = Math.max(0, (Number(options.pageRange.start) || 1) - 1);
    const endIdx = Number(options.pageRange.end) > 0 ? Math.min(sourceChunks.length, Number(options.pageRange.end)) : sourceChunks.length;
    sourceChunks = sourceChunks.slice(startIdx, endIdx);
  }

  const validChunks = sourceChunks.filter(c =>
    c &&
    !c.isExcludedFromBook &&
    !excludedSet.has(c.id) &&
    c.translatedHtml &&
    c.translatedHtml.trim().length > 0
  );
  if (validChunks.length === 0) return [];

  const repeatedLogos =
    validChunks.length >= 3
      ? findRepeatedLogoImageSrcs(
          validChunks.map((c) => c.translatedHtml || c.englishText || ''),
          3
        )
      : undefined;

  const pageChunkCount = validChunks.filter(c => /^(صفحه|page)\s*\d+/i.test(c.chapterTitle?.trim() || '')).length;
  const isPageBased = pageChunkCount >= Math.min(2, validChunks.length);

  const chapters: GroupedChapter[] = [];
  let currentChapter: GroupedChapter | null = null;
  let inTrailingRefFlow = false;

  for (let i = 0; i < validChunks.length; i++) {
    if (i > 0 && i % 15 === 0) {
      options?.onProgress?.(i, validChunks.length);
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    const chunk = validChunks[i];
    const rawTitle = chunk.chapterTitle || 'فصل کتاب';
    const cleanedTitle = cleanChapterTitle(rawTitle);
    const isRefChunk = isReferenceOrBibliographyChunk(chunk) || (inTrailingRefFlow && i > validChunks.length * 0.65);
    if (isRefChunk && i > validChunks.length * 0.65) {
      inTrailingRefFlow = true;
    }

    const recoveredHtml = recoverMissingChunkImages(chunk.englishText, chunk.translatedHtml || '');
    const sanitizedChunkHtml = sanitizeTranslatedHtml(recoveredHtml, new Set<string>(), {
      compactReferences: isRefChunk,
      blockedImgSrcs: repeatedLogos,
    });
    if (!sanitizedChunkHtml) continue;

    const isThisChunkPage = /^(صفحه|page)\s*\d+/i.test(cleanedTitle);
    const chapterKey = isPageBased
      ? (isThisChunkPage ? (isRefChunk ? 'continuous_book_references' : 'continuous_book_stream') : cleanedTitle)
      : (chunk.chapterNumber ? `ch_${chunk.chapterNumber}` : cleanedTitle);

    const chapterTitle = (isPageBased && isThisChunkPage) ? '' : cleanedTitle;
    const sectionItem = { id: chunk.id || `sec_${i}`, html: sanitizedChunkHtml, isReferenceSection: isRefChunk };

    if (!currentChapter || currentChapter.chapterKey !== chapterKey) {
      currentChapter = {
        chapterKey,
        title: chapterTitle,
        htmlContent: '', // Kept empty during print to avoid duplicating mega-MB strings in memory
        isReferenceSection: isRefChunk,
        sections: [sectionItem],
      };
      chapters.push(currentChapter);
    } else {
      currentChapter.sections!.push(sectionItem);
      if (isRefChunk) currentChapter.isReferenceSection = true;
    }
  }

  options?.onProgress?.(validChunks.length, validChunks.length);
  return chapters;
}

/**
 * Standardize font names for Microsoft Word.
 * Removes suffixes like "Medium", "Bold" so Word matches the exact Windows font family registry name.
 */
export function cleanFontFamily(fontName: string = 'Vazirmatn'): string {
  if (!fontName) return 'Vazirmatn';
  const cleaned = fontName.replace(/\s+(Medium|Regular|Bold|Light|SemiBold|Black)$/i, '').trim();
  return cleaned || 'Vazirmatn';
}

/**
 * Generates Word multi-script font definition with Complex Script (cs) support.
 * For Persian & Arabic, Word relies strictly on w:cs font mapping.
 */
export function createFontDef(fontName: string = 'Vazirmatn') {
  const family = cleanFontFamily(fontName);
  return {
    name: family,
    cs: family,       // Complex Script for Persian characters
    ascii: family,    // Latin text, numbers, punctuation
    hAnsi: family,
    eastAsia: family,
  };
}

/**
 * Convert base64 data URL to Uint8Array for docx ImageRun in browser.
 * Safe from string limits and memory crashes.
 */
function base64ToUint8Array(base64: string): Uint8Array {
  try {
    const cleanBase64 = base64.replace(/[^A-Za-z0-9+/=]/g, '');
    const binaryString = atob(cleanBase64);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes;
  } catch (e) {
    console.warn('Failed to convert base64 image data to Uint8Array:', e);
    return new Uint8Array(0);
  }
}

/**
 * Parse HTML content into styled TextRun objects preserving color highlights and weights.
 */
export function parseHtmlToTextRuns(html: string, fontName: string = 'Vazirmatn', TextRunClass?: any): any[] {
  const runs: any[] = [];
  const fontDef = createFontDef(fontName);
  const makeRun = (opts: any) => TextRunClass ? new TextRunClass(opts) : opts;

  const regex = /<span style="[^"]*#9b2c2c[^"]*"[^>]*>([\s\S]*?)<\/span>|<b[^>]*>([\s\S]*?)<\/b>|<strong[^>]*>([\s\S]*?)<\/strong>|<i[^>]*>([\s\S]*?)<\/i>|<em[^>]*>([\s\S]*?)<\/em>|([^<]+)/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    if (match[1]) {
      // Glossary term treated with standard body styling (no crimson highlight)
      runs.push(
        makeRun({
          text: match[1].replace(/<[^>]+>/g, ''),
          font: fontDef,
          size: 24, // 12pt
          color: '2D3748',
          rightToLeft: true,
        })
      );
    } else if (match[2] || match[3]) {
      // Bold text
      runs.push(
        makeRun({
          text: (match[2] || match[3]).replace(/<[^>]+>/g, ''),
          font: fontDef,
          size: 24,
          bold: true,
          color: '2D3748',
          rightToLeft: true,
        })
      );
    } else if (match[4] || match[5]) {
      // Italic text
      runs.push(
        makeRun({
          text: (match[4] || match[5]).replace(/<[^>]+>/g, ''),
          font: fontDef,
          size: 24,
          italics: true,
          color: '4A5568',
          rightToLeft: true,
        })
      );
    } else if (match[6] && match[6].length > 0) {
      runs.push(
        makeRun({
          text: match[6],
          font: fontDef,
          size: 24,
          color: '2D3748',
          rightToLeft: true,
        })
      );
    }
  }

  if (runs.length === 0) {
    runs.push(
      makeRun({
        text: html.replace(/<[^>]+>/g, '').trim(),
        font: fontDef,
        size: 24,
        color: '2D3748',
        rightToLeft: true,
      })
    );
  }

  return runs;
}

/**
 * Builds a complete Word (.docx) document object with Persian typography and RTL formatting.
 */
export async function buildClientDocxDocument(project: BookProject): Promise<DocumentType> {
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
  } = docx;

  const design: BookDesignConfig = {
    ...DEFAULT_DESIGN_CONFIG,
    ...(project.designConfig || {}),
  };

  const fontFamily = cleanFontFamily(design.fontFamily || 'Vazirmatn');
  const fontDef = createFontDef(fontFamily);

  const activeTheme = BOOK_THEMES[design.themeId] || BOOK_THEMES.spiritual;
  const customColors = design.customColors || {};
  const h1Color = (customColors.heading1Color || activeTheme.headingColor || '1A365D').replace('#', '').toUpperCase();
  const h2Color = (customColors.heading2Color || activeTheme.accentColor || '2B6CB0').replace('#', '').toUpperCase();
  const h3Color = (customColors.heading3Color || '2C5282').replace('#', '').toUpperCase();
  const headerColor = (customColors.headerColor || '718096').replace('#', '').toUpperCase();
  const footerColor = (customColors.footerColor || '718096').replace('#', '').toUpperCase();
  const textColor = (customColors.textColor || activeTheme.textColor || '2D3748').replace('#', '').toUpperCase();
  const pageBgColor = (customColors.pageBgColor || activeTheme.pageBgColor || 'FBF6EA').replace('#', '').toUpperCase();
  const headerFooterBorderColor = (customColors.borderColor || activeTheme.borderColor || 'CBD5E1').replace('#', '').toUpperCase();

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

  // Strictly respect empty header/footer — never inject unsolicited domain names or branding
  const headerParts = [design.headerText?.trim(), design.websiteUrl?.trim()].filter(Boolean) as string[];
  const showHeader = design.showHeader === true && headerParts.length > 0;
  const headerText = showHeader ? headerParts.join(' • ') : '';

  const footerParts = [design.footerText?.trim(), design.brandName?.trim()].filter(Boolean) as string[];
  const showFooter = design.showFooter === true && footerParts.length > 0;
  const footerText = showFooter ? footerParts.join(' • ') : '';
  const showPageNumbers = design.showPageNumbers !== false;

  const rawChapters = groupChunksIntoChapters(project.chunks, project.designConfig?.excludedChunkIds);
  const { coverImageSrc, chapters: groupedChapters } = extractLeadingCoverImageFromChapters(
    rawChapters,
    design.coverPage?.coverImage
  );
  const pageDims = getDocxPageDimensions(design.trimSize);

  let coverImageSection: any = null;
  if (coverImageSrc) {
    const commaIdx = coverImageSrc.indexOf(',');
    if (commaIdx !== -1) {
      try {
        const base64Data = coverImageSrc.slice(commaIdx + 1).replace(/\s+/g, '');
        const coverBuf = base64ToUint8Array(base64Data);
        if (coverBuf.length > 16) {
          const isJpg = coverImageSrc.includes('image/jpeg') || coverImageSrc.includes('image/jpg');
          const isGif = coverImageSrc.includes('image/gif');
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
                    data: coverBuf,
                    transformation: { width: pageDims.widthPx, height: pageDims.heightPx },
                    type: isJpg ? 'jpg' : isGif ? 'gif' : 'png',
                  } as any),
                ],
              }),
            ],
          };
        }
      } catch (coverErr) {
        console.warn('Could not build full-page cover image section in client docx:', coverErr);
      }
    }
  }

  const docChildren: ParagraphType[] = [];
  const showTitlePage =
    design.showCoverPage !== false &&
    (!coverImageSrc || design.coverPage?.showTitlePageAfterCoverImage !== false);

  // Title Page (Cover / First Page) — auto-include Persian Title, English/Original Title, and Author
  const cover = design.coverPage;
  const coverTitle = cover?.title?.trim() || project.title?.trim() || project.originalTitle?.trim() || 'کتاب ترجمه شده';
  const coverTitleSize = Math.round((cover?.titleSize || 28) * 2);
  const coverTitleColor = cover?.titleColor ? cover.titleColor.replace(/^#/, '') : h1Color;
  const rawOrigTitle = project.originalTitle?.trim() || '';
  const cleanOrigTitle =
    rawOrigTitle && rawOrigTitle !== coverTitle && rawOrigTitle !== 'Untitled Book' && rawOrigTitle !== 'New Book'
      ? rawOrigTitle
      : '';
  const coverSubtitle = cover?.subtitle?.trim() || cleanOrigTitle;
  const coverSubtitleSize = Math.round((cover?.subtitleSize || 14) * 2);
  const coverAuthor = cover?.author?.trim() || project.author?.trim() || '';
  const coverAuthorSize = Math.round((cover?.authorSize || 14) * 2);
  const rawTranslator = project.translator?.trim() || '';
  const cleanTranslator =
    rawTranslator && rawTranslator !== 'سامانه هوشمند ترجمه کتاب' && rawTranslator !== 'سامانه ترجمه'
      ? rawTranslator
      : '';
  const coverTranslator = cover?.translator?.trim() || cleanTranslator;
  const coverPublisher = cover?.publisher?.trim() || design.brandName?.trim() || '';
  const coverNote = cover?.note?.trim() || '';
  const coverShowMotif = cover?.showMotif !== false;
  const coverShowDivider = cover?.showDivider !== false;
  const coverAlign = (cover?.layout === 'right_aligned' || cover?.layout === 'right') ? AlignmentType.START : AlignmentType.CENTER;

  if (showTitlePage) {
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
            color: 'B45309',
            rightToLeft: true,
          }),
        ],
      })
    );
  }

  docChildren.push(
    new Paragraph({
      alignment: coverAlign,
      spacing: { before: coverShowMotif ? 300 : 2000, after: 300 },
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
            font: fontDef,
            size: coverSubtitleSize,
            color: '64748B',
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
            size: 20,
            color: 'D97706',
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
            color: '4A5568',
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
        spacing: { after: 300 },
        bidirectional: true,
        children: [
          new TextRun({
            text: `ترجمه و ویرایش: ${coverTranslator}`,
            font: fontDef,
            size: 24, // 12pt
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
            text: `ناشر: ${coverPublisher}`,
            font: fontDef,
            size: 22, // 11pt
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
            size: 20, // 10pt
            color: '94A3B8',
            italics: true,
            rightToLeft: true,
          }),
        ],
      })
    );
  }

    // Page break after title page
    docChildren.push(
      new Paragraph({
        pageBreakBefore: true,
        spacing: { before: 400 },
      })
    );
  }

  // Chapters & paragraphs grouped seamlessly by genuine chapter

  for (let chIdx = 0; chIdx < groupedChapters.length; chIdx++) {
    const ch = groupedChapters[chIdx];
    // Yield to the browser UI thread every 4 chapters to keep the browser responsive
    if (chIdx > 0 && chIdx % 4 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    if (chIdx > 0) {
      if (design.continuousFlow === false) {
        docChildren.push(new Paragraph({ pageBreakBefore: true }));
      } else {
        // Continuous Flow: Elegant ornamental divider instead of blank page
        docChildren.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 400, after: 240 },
            bidirectional: true,
            children: [
              new TextRun({
                text: '✤ ───── ❦ ───── ✤',
                font: fontDef,
                size: 20,
                color: 'b45309',
              }),
            ],
          })
        );
      }
    }

    const html = ch.htmlContent || '';
    const blockRegex = /<(h[1-3]|p|blockquote|div|figure)[^>]*>([\s\S]*?)<\/\1>|<img\b[^>]*\bsrc=["'](data:[^"']+)["'][^>]*>/gi;
    let match;
    let foundAny = false;

    while ((match = blockRegex.exec(html)) !== null) {
      foundAny = true;

      // Standalone Image
      if (match[3]) {
        const dataUrl = match[3];
        const commaIdx = dataUrl.indexOf(',');
        if (commaIdx !== -1) {
          try {
            const base64Data = dataUrl.slice(commaIdx + 1).replace(/\s+/g, '');
            const imgBuffer = base64ToUint8Array(base64Data);
            const isJpg = dataUrl.includes('image/jpeg') || dataUrl.includes('image/jpg');
            const isGif = dataUrl.includes('image/gif');
            docChildren.push(
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 240, after: 240 },
                children: [
                  new ImageRun({
                    data: imgBuffer,
                    transformation: {
                      width: 440,
                      height: 280,
                    },
                    type: isJpg ? 'jpg' : isGif ? 'gif' : 'png',
                  } as any),
                ],
              })
            );
          } catch (imgErr) {
            console.warn('Could not add image to docx:', imgErr);
          }
        }
        continue;
      }

      const tag = match[1].toLowerCase();
      const innerHtml = match[2];

      // Embedded image within block
      const embeddedImgRegex = /<img\b[^>]*\bsrc=["'](data:[^"']+)["'][^>]*>/gi;
      let imgMatch;
      while ((imgMatch = embeddedImgRegex.exec(innerHtml)) !== null) {
        try {
          const dataUrl = imgMatch[1];
          const commaIdx = dataUrl.indexOf(',');
          if (commaIdx !== -1) {
            const base64Data = dataUrl.slice(commaIdx + 1).replace(/\s+/g, '');
            const imgBuffer = base64ToUint8Array(base64Data);
            const isJpg = dataUrl.includes('image/jpeg') || dataUrl.includes('image/jpg');
            docChildren.push(
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 240, after: 240 },
                children: [
                  new ImageRun({
                    data: imgBuffer,
                    transformation: {
                      width: 440,
                      height: 280,
                    },
                    type: isJpg ? 'jpg' : 'png',
                  } as any),
                ],
              })
            );
          }
        } catch (imgErr) {
          console.warn('Could not add embedded image to docx:', imgErr);
        }
      }

      const cleanHtmlNoImg = innerHtml.replace(/<img[^>]*>/gi, '');
      const plainText = cleanHtmlNoImg.replace(/<[^>]+>/g, '').trim();
      if (!plainText) continue;

      const h1DocxSize = Math.round((design.heading1Size || 22) * 2);
      const h2DocxSize = Math.round((design.heading2Size || 17) * 2);
      const h3DocxSize = Math.round((design.heading3Size || 14) * 2);

      if (tag === 'h1') {
        docChildren.push(
          new Paragraph({
            heading: HeadingLevel.HEADING_1,
            alignment: AlignmentType.CENTER,
            spacing: { before: 500, after: 300 },
            bidirectional: true,
            children: [
              new TextRun({
                text: plainText,
                font: fontDef,
                size: h1DocxSize,
                bold: true,
                color: h1Color,
                rightToLeft: true,
              }),
            ],
          })
        );
      } else if (tag === 'h2') {
        // Sub-heading / Sub-menu H2 with custom h2Color
        docChildren.push(
          new Paragraph({
            heading: HeadingLevel.HEADING_2,
            alignment: AlignmentType.START,
            spacing: { before: 400, after: 200 },
            bidirectional: true,
            children: [
              new TextRun({
                text: plainText,
                font: fontDef,
                size: h2DocxSize,
                bold: true,
                color: h2Color,
                rightToLeft: true,
              }),
            ],
          })
        );
      } else if (tag === 'h3') {
        docChildren.push(
          new Paragraph({
            heading: HeadingLevel.HEADING_3,
            alignment: AlignmentType.START,
            spacing: { before: 300, after: 150 },
            bidirectional: true,
            children: [
              new TextRun({
                text: plainText,
                font: fontDef,
                size: h3DocxSize,
                bold: true,
                color: h3Color,
                rightToLeft: true,
              }),
            ],
          })
        );
      } else if (tag === 'blockquote') {
        docChildren.push(
          new Paragraph({
            alignment: AlignmentType.START,
            spacing: { before: 240, after: 240 },
            indent: { right: 720 },
            bidirectional: true,
            border: {
              right: {
                color: h2Color || '3182CE',
                size: 24,
                style: BorderStyle.SINGLE,
              },
            },
            children: [
              new TextRun({
                text: '« ',
                font: fontDef,
                size: 22,
                color: h2Color || '3182CE',
                rightToLeft: true,
              }),
              ...parseHtmlToTextRuns(innerHtml, fontFamily, TextRun),
              new TextRun({
                text: ' »',
                font: fontDef,
                size: 22,
                color: h2Color || '3182CE',
                rightToLeft: true,
              }),
            ],
          })
        );
      } else {
        // Justified body paragraphs (last line automatically right-aligned in Word BOTH; split <br/> so lines before break never stretch)
        const paraAlignment = design.textAlignment === 'right' ? AlignmentType.START : AlignmentType.BOTH;
        const subParas = innerHtml
          .split(/<br\s*\/?>/gi)
          .map(s => s.trim())
          .filter(s => s.replace(/<[^>]+>/g, '').trim().length > 0);
        const partsToEmit = subParas.length > 0 ? subParas : [innerHtml];
        for (const subHtml of partsToEmit) {
          docChildren.push(
            new Paragraph({
              alignment: paraAlignment,
              spacing: { line: pLineSpacing, before: pSpacingBefore, after: pSpacingAfter },
              bidirectional: true,
              children: parseHtmlToTextRuns(subHtml, fontFamily, TextRun),
            })
          );
        }
      }
    }

    if (!foundAny) {
      const lines = html.replace(/<[^>]+>/g, '').split('\n').map(l => l.trim()).filter(Boolean);
      const paraAlignment = design.textAlignment === 'right' ? AlignmentType.START : AlignmentType.BOTH;
      lines.forEach(line => {
        docChildren.push(
          new Paragraph({
            alignment: paraAlignment,
            spacing: { line: 360, after: 200 },
            bidirectional: true,
            children: [
              new TextRun({
                text: line,
                font: fontDef,
                size: 24,
                rightToLeft: true,
              }),
            ],
          })
        );
      });
    }
  }

  const themeKey = (design.themeId || 'spiritual') as keyof typeof BOOK_THEMES;
  const theme = BOOK_THEMES[themeKey] || BOOK_THEMES.spiritual;

  const sideMarginTwips = Math.round(resolveSideMarginMm(design.customSideMarginMm, design.pageMargin) * 56.7);
  const topBottomTwips = design.topMargin === 'compact' ? 720 : design.topMargin === 'generous' ? 1250 : design.topMargin === 'extra_generous' ? 1580 : 960;

  return new Document({
    styles: {
      default: {
        document: {
          run: {
            font: fontDef,
            rightToLeft: true,
            size: 24, // 12pt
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
              top: topBottomTwips,
              bottom: topBottomTwips,
              left: sideMarginTwips,
              right: sideMarginTwips,
            },
          },
        },
        headers: showHeader && headerText ? {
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
                    size: 18, // 9pt
                    color: headerColor,
                    rightToLeft: true,
                  }),
                ],
              }),
            ],
          }),
        } : undefined,
        footers: ((showFooter && footerText) || showPageNumbers) ? {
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
                  ...(footerText ? [
                    new TextRun({
                      text: showPageNumbers ? `${footerText} • صفحه ` : footerText,
                      font: fontDef,
                      size: 18,
                      color: footerColor,
                      rightToLeft: true,
                    }),
                  ] : (showPageNumbers ? [
                    new TextRun({
                      text: 'صفحه ',
                      font: fontDef,
                      size: 18,
                      color: footerColor,
                      rightToLeft: true,
                    }),
                  ] : [])),
                  ...(showPageNumbers ? [
                    new TextRun({
                      children: [PageNumber.CURRENT],
                      font: fontDef,
                      size: 18,
                      color: footerColor,
                      rightToLeft: true,
                    }),
                  ] : []),
                ],
              }),
            ],
          }),
        } : undefined,
        children: docChildren,
      },
    ],
  });
}

export interface DocxExportOptions {
  useAdminCopy?: boolean;
  pageRange?: { start?: number; end?: number };
  forceInline?: boolean;
  onProgress?: (percent: number, message: string) => void;
}

/**
 * Downloads high-fidelity Persian DOCX file.
 * Uses async background job generation (`/api/export/docx/start` -> poll -> download) so even 200-1000+ page
 * illustrated books NEVER trigger Nginx/Cloudflare 60-second HTTP timeouts or 413 payload errors.
 */
export async function downloadDocx(project: BookProject, options?: DocxExportOptions): Promise<boolean> {
  const hasServerBookId = Boolean(
    project.id &&
      project.id !== 'placeholder_book' &&
      !project.id.startsWith('sample_')
  );

  const validChunks = (project.chunks || [])
    .filter(c => c && c.translatedHtml && c.translatedHtml.trim().length > 0 && !c.isExcludedFromBook);

  // Only fail early for local/sample books; for server-saved books always let the server read chunks from DB
  if (validChunks.length === 0 && !hasServerBookId) {
    throw new Error('هیچ بخش ترجمه‌شده‌ای برای خروجی Word وجود ندارد.');
  }

  const token =
    typeof window !== 'undefined' ? localStorage.getItem('auth_token') || '' : '';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const triggerBlobDownload = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.title || project.originalTitle || 'book-translated'}.docx`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };

  // Ensure designConfig never carries a multi-MB base64 coverImage into the DOCX export POST payload (prevents Nginx 413)
  let slimDesignConfig = project.designConfig ? { ...project.designConfig } : undefined;
  const rawCoverImg = slimDesignConfig?.coverPage?.coverImage;
  if (typeof rawCoverImg === 'string' && rawCoverImg.startsWith('data:image/') && rawCoverImg.length > 60_000) {
    let uploadedCoverUrl = '';
    if (token) {
      try {
        options?.onProgress?.(3, 'در حال بارگذاری بهینه تصویر جلد...');
        const upRes = await fetch(resolveApiUrl('/api/book-assets/upload'), {
          method: 'POST',
          headers,
          body: JSON.stringify({ dataUrl: rawCoverImg }),
        });
        if (upRes.ok) {
          const upData = await upRes.json().catch(() => ({}));
          if (upData?.url) uploadedCoverUrl = upData.url;
        }
      } catch {
        // ignore upload failure and omit oversized base64 so server falls back to saved cover
      }
    }
    slimDesignConfig = {
      ...slimDesignConfig!,
      coverPage: {
        ...(slimDesignConfig!.coverPage || {}),
        coverImage: uploadedCoverUrl || undefined,
      },
    };
  }

  let lastServerError = '';

  // 1. Primary Path: Async Background Server DOCX Job (zero Nginx 60s timeout & zero 413 payload limit!)
  if (hasServerBookId && !options?.forceInline) {
    const jobPayload = {
      bookId: project.id,
      title: project.title || project.originalTitle || 'کتاب ترجمه شده',
      author: project.author,
      translator: project.translator || '',
      originalTitle: project.originalTitle,
      designConfig: slimDesignConfig,
      useAdminCopy: Boolean(options?.useAdminCopy),
      pageRange: options?.pageRange,
    };

    try {
      options?.onProgress?.(5, 'در حال ارسال درخواست تولید فایل Word به سرور...');
      const startRes = await fetch(resolveApiUrl('/api/export/docx/start'), {
        method: 'POST',
        headers,
        body: JSON.stringify(jobPayload),
      });

      const startContentType = startRes.headers.get('content-type') || '';
      if (startRes.ok && startContentType.includes('application/json')) {
        const startData = await startRes.json();
        const jobId = startData?.jobId as string;

        if (jobId) {
          // Poll job status until completed or failed (up to 6 minutes for huge books)
          const pollStartedAt = Date.now();
          let consecutivePollErrors = 0;
          let fallbackToDirect = false;

          while (Date.now() - pollStartedAt < 360_000) {
            await new Promise((r) => setTimeout(r, 1100));
            let statusRes: Response;
            try {
              statusRes = await fetch(resolveApiUrl(`/api/export/docx/status/${jobId}`), {
                headers: token ? { Authorization: `Bearer ${token}`, Accept: 'application/json' } : { Accept: 'application/json' },
              });
            } catch {
              consecutivePollErrors++;
              if (consecutivePollErrors >= 4) {
                fallbackToDirect = true;
                break;
              }
              continue;
            }

            const statusCt = statusRes.headers.get('content-type') || '';
            if (statusRes.status === 404 || statusRes.status === 401 || statusRes.status === 403) {
              // Job not found on server (e.g. old route or restart) -> break immediately to direct fallback!
              fallbackToDirect = true;
              break;
            }
            if (!statusRes.ok || !statusCt.includes('application/json')) {
              consecutivePollErrors++;
              if (consecutivePollErrors >= 4) {
                fallbackToDirect = true;
                break;
              }
              continue;
            }
            consecutivePollErrors = 0;

            const statusData = await statusRes.json();
            if (typeof statusData.progressPercent === 'number') {
              options?.onProgress?.(statusData.progressPercent, statusData.message || 'در حال تولید فایل Word...');
            }
            if (statusData.status === 'completed') {
              options?.onProgress?.(98, 'در حال دریافت فایل نهایی Word...');
              const nativeDlUrl = resolveApiUrl(
                `/api/export/docx/download/${jobId}${token ? `?token=${encodeURIComponent(token)}` : ''}`
              );
              const inlineFetchUrl = resolveApiUrl(
                `/api/export/docx/download/${jobId}?inline=1${token ? `&token=${encodeURIComponent(token)}` : ''}`
              );

              const triggerNativeStreamingDownload = () => {
                const a = document.createElement('a');
                a.href = nativeDlUrl;
                a.download = `${project.title || project.originalTitle || 'book-translated'}.docx`;
                a.rel = 'noopener';
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
                setTimeout(() => a.remove(), 3000);
              };

              // For very large files (> 12MB), stream natively straight to browser Downloads so RAM/fetch never drops
              if (typeof statusData.sizeBytes === 'number' && statusData.sizeBytes > 12 * 1024 * 1024) {
                triggerNativeStreamingDownload();
                options?.onProgress?.(100, 'دانلود فایل Word در مرورگر آغاز شد.');
                return true;
              }

              try {
                const dlRes = await fetch(inlineFetchUrl, {
                  headers: token ? { Authorization: `Bearer ${token}` } : {},
                });
                const dlCt = dlRes.headers.get('content-type') || '';
                if (dlRes.ok && !dlCt.includes('text/html') && !dlCt.includes('application/json')) {
                  const blob = await dlRes.blob();
                  if (blob && blob.size > 100) {
                    const typedBlob = new Blob([blob], {
                      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                    });
                    options?.onProgress?.(100, 'فایل Word با موفقیت دانلود شد.');
                    triggerBlobDownload(typedBlob);
                    return true;
                  }
                }
              } catch (dlErr) {
                // If fetch() was intercepted by IDM or reset by proxy ("Failed to fetch"), stream natively via <a>!
                console.warn('Inline DOCX fetch interrupted, switching to native streaming download:', dlErr);
                triggerNativeStreamingDownload();
                options?.onProgress?.(100, 'دانلود فایل Word در مرورگر آغاز شد.');
                return true;
              }

              // Fallback to native streaming download when file is already confirmed ready on disk
              triggerNativeStreamingDownload();
              options?.onProgress?.(100, 'دانلود فایل Word در مرورگر آغاز شد.');
              return true;
            }
            if (statusData.status === 'failed') {
              throw new Error(statusData.error || statusData.message || 'خطا در تولید فایل Word در سرور.');
            }
          }

          if (!fallbackToDirect) {
            throw new Error('زمان تولید فایل Word بسیار طولانی شد. لطفاً کتاب را در دو بازه صفحه‌ای ذخیره کنید.');
          }
        }
      } else if (startRes.status === 403 || startRes.status === 401) {
        const errJson = startContentType.includes('application/json') ? await startRes.json().catch(() => ({})) : {};
        throw new Error(errJson.error || 'دسترسی به خروجی این کتاب مجاز نیست.');
      }

      // Direct fallback if async job endpoint was unavailable or interrupted
      options?.onProgress?.(35, 'در حال تولید مستقیم فایل Word از سرور...');
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 180000);
      const res = await fetch(resolveApiUrl('/api/export/docx'), {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify(jobPayload),
      });
      clearTimeout(timeoutId);

      const contentType = res.headers.get('content-type') || '';
      if (res.ok && !contentType.includes('text/html') && !contentType.includes('application/json')) {
        const blob = await res.blob();
        if (blob && blob.size > 100) {
          options?.onProgress?.(100, 'فایل Word با موفقیت دانلود شد.');
          triggerBlobDownload(blob);
          return true;
        }
      }

      const errText = await res.text().catch(() => '');
      if (errText && !errText.trim().startsWith('<')) {
        try {
          const parsed = JSON.parse(errText);
          lastServerError = parsed.error || `خطای سرور (${res.status})`;
        } catch {
          lastServerError = `خطای سرور (${res.status})`;
        }
      } else {
        lastServerError = `پاسخ نامعتبر از سرور (${res.status})`;
      }

      if (res.status !== 404 && res.status !== 400 && res.status >= 400 && res.status < 500) {
        throw new Error(lastServerError);
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        lastServerError = 'زمان ساخت فایل Word در سرور به پایان رسید. پیشنهاد می‌شود کتاب را در دو بازه صفحه‌ای ذخیره کنید.';
      } else if (err?.message && !lastServerError) {
        lastServerError = err.message;
      }
      console.warn('Server docx request failed:', lastServerError);
    }
  }

  // 2. Inline Server Upload Path (only if size is safe < 6MB, e.g. unsaved samples/admin copy)
  if (validChunks.length > 0 && (!hasServerBookId || options?.forceInline || lastServerError)) {
    const groupedChapters = groupChunksIntoChapters(
      project.chunks,
      project.designConfig?.excludedChunkIds,
      options?.pageRange
    );
    const totalInlineChars = groupedChapters.reduce((sum, ch) => sum + (ch.htmlContent?.length || 0), 0);

    if (groupedChapters.length > 0 && totalInlineChars < 6_000_000) {
      try {
        const res = await fetch(resolveApiUrl('/api/export/docx'), {
          method: 'POST',
          headers,
          body: JSON.stringify({
            title: project.title || project.originalTitle || 'کتاب ترجمه شده',
            author: project.author,
            translator: project.translator || '',
            originalTitle: project.originalTitle,
            chapters: groupedChapters.map(ch => ({
              title: ch.title,
              htmlContent: ch.htmlContent,
            })),
            designConfig: project.designConfig,
          }),
        });

        const contentType = res.headers.get('content-type') || '';
        if (res.ok && !contentType.includes('text/html') && !contentType.includes('application/json')) {
          const blob = await res.blob();
          if (blob && blob.size > 100) {
            triggerBlobDownload(blob);
            return true;
          }
        }
      } catch (inlineErr: any) {
        console.warn('Inline server docx upload failed:', inlineErr?.message);
      }
    }
  }

  // 3. Safe Client Fallback (ONLY for small/medium books <= 40 chunks & < 3MB so Chrome NEVER crashes on >100-page books!)
  const totalClientChars = validChunks.reduce((sum, c) => sum + (c.translatedHtml?.length || 0), 0);
  if (validChunks.length > 0 && validChunks.length <= 40 && totalClientChars < 3_000_000) {
    try {
      const docx = await import('docx');
      const doc = await buildClientDocxDocument(project);
      const blob = await docx.Packer.toBlob(doc);
      triggerBlobDownload(blob);
      return true;
    } catch (clientErr: any) {
      console.error('Client docx generation failed:', clientErr);
    }
  }

  throw new Error(
    lastServerError ||
      'خطا در تولید فایل Word برای کتاب حجیم. لطفاً اتصال سرور را بررسی کنید یا از بخش «بازه صفحات» کتاب را در چند بخش خروجی بگیرید.'
  );
}

/**
 * Downloads Word-compatible HTML format (.doc) with extensive Microsoft Word bidi styling.
 */
export function downloadWordHtml(project: BookProject) {
  const design: BookDesignConfig = {
    ...DEFAULT_DESIGN_CONFIG,
    ...(project.designConfig || {}),
  };

  const fontFamily = cleanFontFamily(design.fontFamily || 'Vazirmatn');
  const theme = BOOK_THEMES[design.themeId] || BOOK_THEMES.spiritual;
  const customColors = design.customColors || {};
  const bgColor = customColors.pageBgColor || theme.pageBgColor || '#fbf6ea';
  const headingColor = customColors.heading1Color || theme.headingColor || '#1a365d';
  const h2Color = customColors.heading2Color || theme.accentColor || '#2b6cb0';
  const h3Color = customColors.heading3Color || '#2c5282';
  const headerColor = customColors.headerColor || '#718096';
  const footerColor = customColors.footerColor || '#718096';
  const textColor = customColors.textColor || theme.textColor || '#2d3748';
  const borderColor = customColors.borderColor || theme.borderColor || '#cbd5e1';
  const headerParts = [design.headerText?.trim(), design.websiteUrl?.trim()].filter(Boolean) as string[];
  const effectiveHeader = design.showHeader && headerParts.length > 0 ? headerParts.join(' • ') : '';
  const footerParts = [design.footerText?.trim(), design.brandName?.trim()].filter(Boolean) as string[];
  const effectiveFooter = design.showFooter && footerParts.length > 0 ? footerParts.join(' • ') : '';

  const pMarginBottom =
    design.paragraphSpacing === 'generous'
      ? '36px'
      : design.paragraphSpacing === 'relaxed'
      ? '30px'
      : design.paragraphSpacing === 'compact'
      ? '16px'
      : '24px';

  const rawHtmlChapters = groupChunksIntoChapters(project.chunks, project.designConfig?.excludedChunkIds);
  const { coverImageSrc: wordCoverImg, chapters: groupedChapters } = extractLeadingCoverImageFromChapters(
    rawHtmlChapters,
    design.coverPage?.coverImage
  );
  const isWordJustified = design.textAlignment !== 'right';

  const chaptersHtml = groupedChapters
    .map((ch, idx) => `
      ${idx > 0 && design.continuousFlow !== false ? '<div style="text-align: center; margin: 36px 0; font-size: 14pt; color: #b45309;">✤ ───── ❦ ───── ✤</div>' : ''}
      <div style="${idx > 0 && design.continuousFlow === false ? 'page-break-before: always; ' : ''}margin-top: 30px;">
        ${effectiveHeader ? `
        <div style="border-bottom: 1px solid ${borderColor}; padding-bottom: 6px; margin-bottom: 24px; font-size: 9pt; color: ${headerColor}; text-align: center;">
          <span>${effectiveHeader}</span>
        </div>` : ''}
        <div style="margin-top: 10px;">${ch.htmlContent}</div>
        ${effectiveFooter ? `
        <div style="border-top: 1px solid ${borderColor}; padding-top: 6px; margin-top: 35px; font-size: 9pt; color: ${footerColor}; text-align: center;">
          ${effectiveFooter}
        </div>` : ''}
      </div>
    `)
    .join('\n');

  const coverMainTitle = design.coverPage?.title?.trim() || project.title?.trim() || project.originalTitle?.trim() || 'کتاب ترجمه شده';
  const rawOrigTitle = project.originalTitle?.trim() || '';
  const coverSubTitle = design.coverPage?.subtitle?.trim() || (rawOrigTitle && rawOrigTitle !== coverMainTitle && rawOrigTitle !== 'Untitled Book' && rawOrigTitle !== 'New Book' ? rawOrigTitle : '');
  const isLatinWordSub = /[A-Za-z]/.test(coverSubTitle) && !/[\u0600-\u06FF]/.test(coverSubTitle);
  const coverAuthorName = design.coverPage?.author?.trim() || (project.author && project.author !== 'نامشخص' ? project.author.trim() : '');
  const rawTrans = project.translator?.trim() || '';
  const coverTranslatorName = design.coverPage?.translator?.trim() || (rawTrans && rawTrans !== 'سامانه هوشمند ترجمه کتاب' && rawTrans !== 'سامانه ترجمه' ? rawTrans : '');

  const fullWordHtml = `
  <html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'>
  <head>
    <meta charset="utf-8">
    <title>${coverMainTitle}</title>
    <!--[if gte mso 9]>
    <xml>
      <w:WordDocument>
        <w:View>Print</w:View>
        <w:Zoom>100</w:Zoom>
        <w:DoNotOptimizeForBrowser/>
      </w:WordDocument>
    </xml>
    <![endif]-->
    <style>
      body {
        font-family: '${fontFamily}', 'Vazirmatn', 'B Nazanin', 'B Mitra', 'IRANSans', 'Tahoma', 'Arial', sans-serif;
        mso-ascii-font-family: '${fontFamily}';
        mso-hansi-font-family: '${fontFamily}';
        mso-bidi-font-family: '${fontFamily}';
        direction: rtl;
        text-align: right;
        margin: 40px;
        background-color: ${bgColor};
        color: ${textColor};
      }
      p, div, span, h1, h2, h3, blockquote {
        font-family: '${fontFamily}', 'Vazirmatn', 'B Nazanin', 'B Mitra', 'Tahoma', sans-serif;
        mso-bidi-font-family: '${fontFamily}';
        mso-ascii-font-family: '${fontFamily}';
      }
      h1 { color: ${headingColor}; font-size: 22pt; margin-bottom: 20px; text-align: center; font-weight: bold; }
      h2 { color: ${h2Color}; font-size: 17pt; margin-top: 24px; margin-bottom: 12px; text-align: right; font-weight: bold; }
      h3 { color: ${h3Color}; font-size: 14pt; margin-top: 18px; margin-bottom: 10px; text-align: right; font-weight: bold; }
      p { line-height: 2.0; font-size: 12.5pt; text-align: ${isWordJustified ? 'justify' : 'right'}; text-align-last: right; margin-bottom: ${pMarginBottom}; }
      blockquote { border-right: 4px solid ${h2Color}; padding: 12px 18px; margin: 18px 0; background: #f7fafc; color: #4a5568; font-style: italic; }
      span.highlight { color: inherit; font-weight: 600; }
      img, .book-embedded-image { max-width: 85%; height: auto; display: block; margin: 18px auto; border-radius: 8px; }
      .book-illustration-wrap { text-align: center; margin: 20px 0; }
    </style>
  </head>
  <body>
    ${wordCoverImg ? `<div style="text-align: center; page-break-after: always; margin: 0;"><img src="${wordCoverImg}" style="width: 100%; max-width: 100%; height: auto; margin: 0; border-radius: 0;" /></div>` : ''}
    <div style="text-align: center; margin-top: 80px; margin-bottom: 100px; page-break-after: always;">
      <h1 style="text-align: center;">${coverMainTitle}</h1>
      ${coverSubTitle ? `<p dir="${isLatinWordSub ? 'ltr' : 'rtl'}" style="text-align: center; text-align-last: center; font-size: 14pt; color: #64748b;">${coverSubTitle}</p>` : ''}
      ${coverAuthorName ? `<p style="text-align: center; text-align-last: center; font-size: 14pt; color: #4a5568;">نویسنده: ${coverAuthorName}</p>` : ''}
      ${coverTranslatorName ? `<p style="text-align: center; text-align-last: center; font-size: 12pt; color: ${footerColor}; font-style: italic;">مترجم: ${coverTranslatorName}</p>` : ''}
    </div>
    ${chaptersHtml}
  </body>
  </html>`;

  const blob = new Blob(['\ufeff', fullWordHtml], { type: 'application/msword' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${project.title || project.originalTitle || 'book-translated'}.doc`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadStyledHtml(project: BookProject) {
  const design: BookDesignConfig = {
    ...DEFAULT_DESIGN_CONFIG,
    ...(project.designConfig || {}),
  };
  const theme = BOOK_THEMES[design.themeId] || BOOK_THEMES.spiritual;
  const pageBg = design.customColors?.pageBgColor || theme.pageBgColor || '#ffffff';
  const rawHtmlChapters = groupChunksIntoChapters(project.chunks, project.designConfig?.excludedChunkIds);
  const { coverImageSrc, chapters: groupedChapters } = extractLeadingCoverImageFromChapters(
    rawHtmlChapters,
    design.coverPage?.coverImage
  );
  const content = groupedChapters
    .map(ch => `
      <section class="chapter-section" style="margin-bottom: 50px; border-bottom: 1px solid #e2e8f0; padding-bottom: 30px;">
        ${ch.title ? `<h2 class="chapter-title" style="color: #1a365d; font-size: 20pt; text-align: center; margin-bottom: 25px;">${ch.title}</h2>` : ''}
        ${ch.htmlContent}
      </section>
    `)
    .join('\n');

  const mainTitle = project.title?.trim() || project.originalTitle?.trim() || 'کتاب ترجمه شده';
  const rawOrigTitle = project.originalTitle?.trim() || '';
  const subTitle = rawOrigTitle && rawOrigTitle !== mainTitle && rawOrigTitle !== 'Untitled Book' && rawOrigTitle !== 'New Book' ? rawOrigTitle : '';
  const isLatinSub = /[A-Za-z]/.test(subTitle) && !/[\u0600-\u06FF]/.test(subTitle);
  const rawTrans = project.translator?.trim() || '';
  const cleanTranslator = rawTrans && rawTrans !== 'سامانه هوشمند ترجمه کتاب' && rawTrans !== 'سامانه ترجمه' ? rawTrans : '';

  const htmlDoc = `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="UTF-8">
  <title>${mainTitle}</title>
  <style>
    body {
      font-family: 'Vazirmatn', sans-serif;
      direction: rtl;
      text-align: right;
      background: ${pageBg};
      color: #1e293b;
      margin: 0;
      padding: 40px 20px;
    }
    .book-container {
      max-width: 820px;
      margin: 0 auto;
      background: ${pageBg};
      padding: 60px 50px;
      border-radius: 12px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.06);
    }
    .book-header {
      text-align: center;
      border-bottom: 2px solid #e2e8f0;
      padding-bottom: 40px;
      margin-bottom: 50px;
    }
    h1 { color: #1a365d; font-size: 26pt; margin-bottom: 15px; text-align: center; }
    h2 { color: #2b6cb0; font-size: 18pt; margin-top: 25px; margin-bottom: 12px; text-align: right; }
    h3 { color: #2c5282; font-size: 14pt; margin-top: 15px; margin-bottom: 8px; text-align: right; }
    p { line-height: 1.95; font-size: 12.5pt; text-align: ${design.textAlignment === 'right' ? 'right' : 'justify'}; text-align-last: right; margin-bottom: 16px; color: #334155; }
    blockquote { border-right: 4px solid #3182ce; padding: 12px 20px; margin: 18px 0; background: #f0f7ff; color: #1e293b; font-style: italic; border-radius: 0 8px 8px 0; }
  </style>
</head>
<body>
  <div class="book-container">
    ${coverImageSrc ? `<div style="margin-bottom: 36px; text-align: center;"><img src="${coverImageSrc}" style="width: 100%; height: auto; border-radius: 8px; display: block;" /></div>` : ''}
    <div class="book-header">
      <h1>${mainTitle}</h1>
      ${subTitle ? `<p dir="${isLatinSub ? 'ltr' : 'rtl'}" style="font-size: 15px; color: #64748b; text-align: center; text-align-last: center; margin: 6px 0;">${subTitle}</p>` : ''}
      ${project.author && project.author !== 'نامشخص' ? `<p style="font-size: 16px; color: #64748b; text-align: center; text-align-last: center; margin: 8px 0;">نویسنده: ${project.author}</p>` : ''}
      ${cleanTranslator ? `<p style="font-size: 14px; color: #94a3b8; font-style: italic; text-align: center; text-align-last: center; margin: 5px 0;">مترجم: ${cleanTranslator}</p>` : ''}
    </div>
    <div class="book-content">
      ${content}
    </div>
  </div>
</body>
</html>`;

  const blob = new Blob([htmlDoc], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${project.title || project.originalTitle || 'book-translated'}.html`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadPlainText(project: BookProject) {
  const mainTitle = project.title?.trim() || project.originalTitle?.trim() || 'کتاب ترجمه شده';
  const rawOrigTitle = project.originalTitle?.trim() || '';
  const subTitle = rawOrigTitle && rawOrigTitle !== mainTitle && rawOrigTitle !== 'Untitled Book' && rawOrigTitle !== 'New Book' ? rawOrigTitle : '';
  const rawTrans = project.translator?.trim() || '';
  const cleanTranslator = rawTrans && rawTrans !== 'سامانه هوشمند ترجمه کتاب' && rawTrans !== 'سامانه ترجمه' ? rawTrans : '';

  let plain = `# ${mainTitle}\n`;
  if (subTitle) plain += `${subTitle}\n`;
  if (project.author) plain += `نویسنده: ${project.author}\n`;
  if (cleanTranslator) plain += `مترجم: ${cleanTranslator}\n`;
  plain += `\n=========================================\n\n`;

  const groupedChapters = groupChunksIntoChapters(project.chunks, project.designConfig?.excludedChunkIds);
  groupedChapters.forEach(ch => {
    plain += `## ${ch.title}\n\n`;
    const textOnly = (ch.htmlContent || '')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<\/h[1-6]>/gi, '\n\n')
      .replace(/<\/blockquote>/gi, '\n\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    plain += `${textOnly}\n\n-----------------------------------------\n\n`;
  });

  const blob = new Blob([plain], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${project.title || project.originalTitle || 'book-translated'}.txt`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function exportProjectJson(project: BookProject) {
  const jsonStr = JSON.stringify(project, null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${project.title || project.originalTitle || 'project'}-backup.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
