import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isStandardBookImageDimensions,
  isUniformFlatImageStats,
  findRepeatedLogoImageSrcs,
  cleanEmbeddedImageWrappers,
  stripDottedTocUnderlines,
  removeDisallowedImagesFromHtml,
  isReferenceOrBibliographyChunk,
  resolveSideMarginMm,
} from './bookContentRules';
import {
  sanitizeTranslatedHtml,
  groupChunksIntoChapters,
} from './exporter';
import type { BookChunk } from '../types';

test('isStandardBookImageDimensions rejects narrow pills, small icons/dots, and keeps genuine illustrations', () => {
  assert.equal(isStandardBookImageDimensions(28, 200), false);
  assert.equal(isStandardBookImageDimensions(40, 40), false);
  assert.equal(isStandardBookImageDimensions(90, 90), false);
  assert.equal(isStandardBookImageDimensions(600, 30), false);
  assert.equal(isStandardBookImageDimensions(100, 100), false); // area 10000 < 12000
  assert.equal(isStandardBookImageDimensions(320, 240), true);
  assert.equal(isStandardBookImageDimensions(800, 600), true);
});

test('isUniformFlatImageStats rejects solid white/grey bars and keeps photographic variance', () => {
  assert.equal(
    isUniformFlatImageStats([
      { mean: 248, stdev: 2.1 },
      { mean: 248, stdev: 2.2 },
      { mean: 249, stdev: 2.0 },
    ]),
    true
  );
  assert.equal(
    isUniformFlatImageStats([
      { mean: 140, stdev: 3.1 },
      { mean: 145, stdev: 2.9 },
      { mean: 150, stdev: 3.2 },
    ]),
    true
  );
  assert.equal(
    isUniformFlatImageStats([
      { mean: 120, stdev: 42.5 },
      { mean: 118, stdev: 41.0 },
      { mean: 115, stdev: 39.8 },
    ]),
    false
  );
});

test('findRepeatedLogoImageSrcs and removeDisallowedImagesFromHtml remove repeating logos while preserving unique figures', () => {
  const logoSrc = '/api/book-assets/book1/logo_dot.png';
  const illusSrc = '/api/book-assets/book1/figure_plate_1.jpg';
  const pages = [
    `<p>صفحه ۱</p><figure><img src="${logoSrc}" alt="logo"/></figure>`,
    `<p>صفحه ۲</p><div class="book-illustration-wrap"><img src="${logoSrc}"/></div>`,
    `<p>صفحه ۳</p><figure><img src="${logoSrc}"/><img src="${illusSrc}" alt="نمودار"/></figure>`,
  ];

  const repeated = findRepeatedLogoImageSrcs(pages, 3);
  assert.equal(repeated.has(logoSrc), true);
  assert.equal(repeated.has(illusSrc), false);

  const cleanedPage3 = removeDisallowedImagesFromHtml(pages[2], repeated);
  assert.equal(cleanedPage3.includes(logoSrc), false);
  assert.equal(cleanedPage3.includes(illusSrc), true);
});

test('cleanEmbeddedImageWrappers removes slate dark pill box styles around illustrations', () => {
  const html = `<figure class="book-illustration-figure"><div class="inline-block p-2 rounded-2xl bg-slate-900/40 border border-slate-700/60 shadow-lg"><img src="/api/book-assets/b1/img.jpg" class="book-embedded-image rounded-2xl shadow-lg" /></div></figure>`;
  const cleaned = cleanEmbeddedImageWrappers(html);
  assert.equal(cleaned.includes('bg-slate-900/40'), false);
  assert.equal(cleaned.includes('rounded-2xl'), false);
  assert.equal(cleaned.includes('/api/book-assets/b1/img.jpg'), true);
});

test('stripDottedTocUnderlines and sanitizeTranslatedHtml remove dotted underlines under TOC lines', () => {
  const tocHtml = `<h1>فهرست مطالب</h1><p style="line-height: 2.1; font-size: 13pt; border-bottom: 1px dotted #cbd5e1; text-align: right;">فصل اول: آغاز ........... ۱۲</p>`;
  const stripped = stripDottedTocUnderlines(tocHtml);
  assert.equal(/dotted/i.test(stripped), false);

  const sanitized = sanitizeTranslatedHtml(tocHtml);
  assert.equal(/dotted/i.test(sanitized), false);
  assert.equal(sanitized.includes('فصل اول: آغاز'), true);
});

test('isReferenceOrBibliographyChunk and groupChunksIntoChapters compactly format bibliography entries without giant footnote boxes', () => {
  const refHtml = `<h2>منابع و مآخذ (References)</h2>
    <p>[1] Icke, D. The Perception Deception, 2013.</p>
    <p>[2] Sheldrake, R. Science Set Free, London Press, 2012.</p>
    <div class="book-footnote" style="margin-top: 20px; border-top: 1px dashed #cbd5e1;">پاورقی تست</div>`;

  assert.equal(isReferenceOrBibliographyChunk({ chapterTitle: 'منابع و مآخذ', translatedHtml: refHtml }), true);

  const chunks: BookChunk[] = [
    {
      id: 'c1',
      chunkNumber: 1,
      chapterNumber: 1,
      chapterTitle: 'فصل اول',
      englishText: 'Chapter 1 content',
      translatedHtml: '<p>متن عادی فصل اول کتاب است.</p>',
      wordCount: 5,
      estimatedTokens: 20,
      status: 'completed',
    },
    {
      id: 'c2',
      chunkNumber: 2,
      chapterNumber: 2,
      chapterTitle: 'منابع و مآخذ',
      englishText: 'References',
      translatedHtml: refHtml,
      wordCount: 25,
      estimatedTokens: 80,
      status: 'completed',
    },
  ];

  const grouped = groupChunksIntoChapters(chunks);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].isReferenceSection, false);
  assert.equal(grouped[1].isReferenceSection, true);
  assert.equal(grouped[1].htmlContent.includes('book-ref-entry'), true);
  assert.equal(grouped[1].htmlContent.includes('book-footnote'), false);
});

test('resolveSideMarginMm clamps manual side margins between 3mm and 25mm in 0.5mm increments', () => {
  assert.equal(resolveSideMarginMm(undefined, 'compact'), 4);
  assert.equal(resolveSideMarginMm(undefined, 'normal'), 7);
  assert.equal(resolveSideMarginMm(undefined, 'generous'), 14);
  assert.equal(resolveSideMarginMm(1.5, 'normal'), 3);
  assert.equal(resolveSideMarginMm(35, 'normal'), 25);
  assert.equal(resolveSideMarginMm(6.3, 'normal'), 6.5);
  assert.equal(resolveSideMarginMm(9, 'normal'), 9);
});
