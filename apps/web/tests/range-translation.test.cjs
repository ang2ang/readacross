const test = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('zustand');
const loadSource = require('./load-source.cjs');

const policy = loadSource()('../src/reading/policy.ts');
const {
  compareCfi,
  locatorOverlapsViewport,
  chunkBudgetForProvider,
  splitTextIntoChunks,
  translationKey,
} = policy;
const { parsePageRange, formatPageRange, PageRangeError, resolveChapterRangeSelection } = loadSource()('../src/reading/range.ts');
const { flattenToc, resolveSectionEndAnchor, groupSemanticBlocks } = loadSource()('../src/reading/epub-extract.ts');
const { buildReadingMarkdown } = loadSource()('../src/reading/markdown.ts');

// ---------- Page range parsing & formatting ----------

test('parsePageRange parses single pages, ranges, mixed delimiters, and deduplicates/sorts', () => {
  assert.deepEqual(parsePageRange('3', 10), [3]);
  assert.deepEqual(parsePageRange('2-5', 10), [2, 3, 4, 5]);
  assert.deepEqual(parsePageRange('8, 2–4， 3-5, 1—2', 10), [1, 2, 3, 4, 5, 8]);
  assert.equal(formatPageRange([1, 2, 3, 5, 7, 8, 10]), '1-3, 5, 7-8, 10');
  assert.equal(formatPageRange([]), '');
});

test('parsePageRange rejects invalid inputs with structured PageRangeError keys', () => {
  assert.throws(() => parsePageRange('', 10), err => err instanceof PageRangeError && err.key === 'Enter page numbers such as 1-5 or 1, 3-5.');
  assert.throws(() => parsePageRange('1-3', 0), err => err instanceof PageRangeError && err.key === 'This PDF has no readable pages.');
  assert.throws(() => parsePageRange('abc', 10), err => err instanceof PageRangeError && err.key === 'Use page numbers like 1, 1-5, or 1, 3-5.');
  assert.throws(
    () => parsePageRange('5-3', 10),
    err => err instanceof PageRangeError && err.key === 'Page numbers must be between 1 and {total}.' && err.values.total === 10
  );
  assert.throws(
    () => parsePageRange('1-12', 10),
    err => err instanceof PageRangeError && err.key === 'Page numbers must be between 1 and {total}.' && err.values.total === 10
  );
  assert.throws(
    () => parsePageRange('0-2', 10),
    err => err instanceof PageRangeError && err.key === 'Page numbers must be between 1 and {total}.'
  );
});

test('resolveChapterRangeSelection respects the changed bound instead of swapping start and end', () => {
  // Default 15-15 -> changing start to 19 moves range to 19-19 (NOT 15-19)
  assert.deepEqual(resolveChapterRangeSelection([15], 'start', 19), [19, 19]);
  // Existing 15-22 -> narrowing start to 19 preserves valid end -> 19-22
  assert.deepEqual(resolveChapterRangeSelection([15, 16, 17, 18, 19, 20, 21, 22], 'start', 19), [19, 22]);
  // Default 15-15 -> moving start earlier to 12 keeps valid end -> 12-15
  assert.deepEqual(resolveChapterRangeSelection([15], 'start', 12), [12, 15]);
  // Default 15-15 -> changing end to 19 expands to 15-19
  assert.deepEqual(resolveChapterRangeSelection([15], 'end', 19), [15, 19]);
  // Existing 15-19 -> changing end earlier to 10 collapses to 10-10 (NOT 10-15)
  assert.deepEqual(resolveChapterRangeSelection([15, 16, 17, 18, 19], 'end', 10), [10, 10]);
  // Non-contiguous or empty -> collapses to [value, value]
  assert.deepEqual(resolveChapterRangeSelection([2, 5], 'start', 8), [8, 8]);
  assert.deepEqual(resolveChapterRangeSelection([], 'end', 4), [4, 4]);
});

// ---------- Adaptive model chunking ----------

test('chunkBudgetForProvider uses tighter budgets for local models than cloud models', () => {
  const local = chunkBudgetForProvider('local');
  const cloud = chunkBudgetForProvider('openai');
  assert.deepEqual(local, { targetChars: 450, maxChars: 700, pdfSubChunkThreshold: 900 });
  assert.deepEqual(cloud, { targetChars: 900, maxChars: 1500, pdfSubChunkThreshold: Number.POSITIVE_INFINITY });
});

test('splitTextIntoChunks splits dense paragraphs and oversized sentences cleanly within maxChars', () => {
  const short = 'A short paragraph.';
  assert.deepEqual(splitTextIntoChunks(short, 450, 700), [short]);

  const multiPara = [
    'First paragraph '.repeat(25).trim(),
    'Second paragraph '.repeat(25).trim(),
    'Third paragraph '.repeat(25).trim(),
  ].join('\n\n');
  const chunks = splitTextIntoChunks(multiPara, 450, 700);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every(chunk => chunk.length <= 700));

  const longCjk = '这是一段没有换行的中文长句，用于验证小模型场景下的自动切分稳定性。'.repeat(30);
  const cjkChunks = splitTextIntoChunks(longCjk, 450, 700);
  assert.ok(cjkChunks.length >= 2);
  assert.ok(cjkChunks.every(chunk => chunk.length <= 700));
  assert.equal(cjkChunks.join(''), longCjk);

  // Never split mid-name on initials like "K. Eric Drexler" or "Mark S. Miller".
  const withInitials = `${'Intro sentence for padding. '.repeat(20)}In this paper, I unpack K. Eric Drexler's framework with Mark S. Miller and Dr. Alan Turing.`;
  const initialChunks = splitTextIntoChunks(withInitials, 450, 700);
  assert.ok(initialChunks.some(chunk => chunk.includes("K. Eric Drexler's framework with Mark S. Miller and Dr. Alan Turing.")));
});

// ---------- EPUB TOC flattening, anchor slicing, semantic grouping ----------

test('flattenToc flattens nested TOC items and decodes percent-encoded anchors', () => {
  const spineMap = { 'ch1.xhtml': 0, 'ch2.xhtml': 1 };
  const items = flattenToc([
    {
      label: '  Chapter 1  ',
      href: 'ch1.xhtml#sec%201',
      subitems: [
        { label: 'Section 1.1', href: 'ch1.xhtml#sub-1' },
        { label: 'Missing', href: 'missing.xhtml' },
      ],
    },
    { label: 'Chapter 2', href: 'ch2.xhtml' },
  ], href => {
    const key = href.split('#')[0];
    return Object.hasOwn(spineMap, key) ? spineMap[key] : null;
  });

  assert.equal(items.length, 3);
  assert.equal(items[0].label, 'Chapter 1');
  assert.equal(items[0].depth, 0);
  assert.equal(items[0].anchorId, 'sec 1');
  assert.equal(items[1].depth, 1);
  assert.equal(items[1].anchorId, 'sub-1');
  assert.equal(items[2].sectionIndex, 1);
  assert.equal(items[2].anchorId, null);
});

test('resolveSectionEndAnchor prevents duplicate translation when both parent and child are selected', () => {
  const outline = [
    { id: 'toc-0', label: 'Ch 1', href: 'ch1.xhtml#c1', depth: 0, sectionIndex: 0, anchorId: 'c1' },
    { id: 'toc-1', label: 'Ch 1.1', href: 'ch1.xhtml#c1-1', depth: 1, sectionIndex: 0, anchorId: 'c1-1' },
    { id: 'toc-2', label: 'Ch 1.2', href: 'ch1.xhtml#c1-2', depth: 1, sectionIndex: 0, anchorId: 'c1-2' },
    { id: 'toc-3', label: 'Ch 2', href: 'ch1.xhtml#c2', depth: 0, sectionIndex: 0, anchorId: 'c2' },
  ];

  // Parent selected alone -> includes subitems, stops at sibling Ch 2
  assert.equal(resolveSectionEndAnchor(outline, 0, new Set(['toc-0'])), 'c2');
  // Parent + child 1.1 selected -> parent stops at c1-1 so child is not duplicated
  assert.equal(resolveSectionEndAnchor(outline, 0, new Set(['toc-0', 'toc-1'])), 'c1-1');
  // Child 1.1 stops at sibling child 1.2
  assert.equal(resolveSectionEndAnchor(outline, 1, new Set(['toc-0', 'toc-1'])), 'c1-2');
  // Last item in spine section has no end anchor
  assert.equal(resolveSectionEndAnchor(outline, 3, new Set(['toc-3'])), null);
});

test('groupSemanticBlocks groups paragraphs, breaks on headings, and respects local vs cloud budgets', () => {
  const blocks = [
    { text: 'Chapter Title', isHeading: true, startNode: 'h1', endNode: 'h1' },
    { text: 'Alpha '.repeat(40).trim(), isHeading: false, startNode: 'p1', endNode: 'p1' },
    { text: 'Beta '.repeat(40).trim(), isHeading: false, startNode: 'p2', endNode: 'p2' },
    { text: 'Subheading', isHeading: true, startNode: 'h2', endNode: 'h2' },
    { text: 'Gamma '.repeat(40).trim(), isHeading: false, startNode: 'p3', endNode: 'p3' },
  ];

  const cloudChunks = groupSemanticBlocks(blocks, 900, 1500);
  // Heading 'Subheading' starts a new chunk because buffer already has body text
  assert.equal(cloudChunks.length, 2);
  assert.equal(cloudChunks[0].startNode, 'h1');
  assert.equal(cloudChunks[0].endNode, 'p2');
  assert.equal(cloudChunks[1].startNode, 'h2');
  assert.equal(cloudChunks[1].endNode, 'p3');

  const localChunks = groupSemanticBlocks(blocks, 450, 700);
  assert.ok(localChunks.length >= 2);
  assert.ok(localChunks.every(chunk => chunk.text.length <= 700));
});

// ---------- CFI comparison & zoom-invariant viewport overlap ----------

test('compareCfi compares multi-step spine and node paths numerically', () => {
  assert.ok(compareCfi('epubcfi(/6/4!/4/2/1:0)', 'epubcfi(/6/4!/4/10/1:0)') < 0);
  assert.ok(compareCfi('epubcfi(/6/2!/4/2/1:0)', 'epubcfi(/6/10!/4/2/1:0)') < 0);
  assert.ok(compareCfi('epubcfi(/6/4!/4/2/1:5)', 'epubcfi(/6/4!/4/2/1:20)') < 0);
  assert.equal(compareCfi('epubcfi(/6/4!/4/2/1:0)', 'epubcfi(/6/4!/4/2/1:0)'), 0);
});

test('locatorOverlapsViewport stays aligned across EPUB zoom reflows (100% / 130% / 70%) and PDF pages', () => {
  // Three semantic blocks in spine section 2 (/6/6!)
  const chunk1 = { type: 'epub', section: 2, cfi: 'epubcfi(/6/6!/4/2/1:0)', endCfi: 'epubcfi(/6/6!/4/6/1:40)' };
  const chunk2 = { type: 'epub', section: 2, cfi: 'epubcfi(/6/6!/4/8/1:0)', endCfi: 'epubcfi(/6/6!/4/12/1:40)' };
  const chunk3 = { type: 'epub', section: 2, cfi: 'epubcfi(/6/6!/4/14/1:0)', endCfi: 'epubcfi(/6/6!/4/18/1:40)' };

  // 100% font size: viewport shows paragraphs 2..10 -> overlaps chunk1 & chunk2, not chunk3
  const vp100 = { type: 'epub', section: 2, cfi: 'epubcfi(/6/6!/4/2/1:10)', endCfi: 'epubcfi(/6/6!/4/10/1:20)' };
  assert.equal(locatorOverlapsViewport(chunk1, vp100), true);
  assert.equal(locatorOverlapsViewport(chunk2, vp100), true);
  assert.equal(locatorOverlapsViewport(chunk3, vp100), false);

  // Zoom IN (130%): viewport shrinks to paragraphs 4..6 -> overlaps ONLY chunk1
  const vp130 = { type: 'epub', section: 2, cfi: 'epubcfi(/6/6!/4/4/1:0)', endCfi: 'epubcfi(/6/6!/4/6/1:10)' };
  assert.equal(locatorOverlapsViewport(chunk1, vp130), true);
  assert.equal(locatorOverlapsViewport(chunk2, vp130), false);
  assert.equal(locatorOverlapsViewport(chunk3, vp130), false);

  // Zoom OUT (70%): viewport expands to paragraphs 2..16 -> overlaps ALL three chunks
  const vp70 = { type: 'epub', section: 2, cfi: 'epubcfi(/6/6!/4/2/1:0)', endCfi: 'epubcfi(/6/6!/4/16/1:10)' };
  assert.equal(locatorOverlapsViewport(chunk1, vp70), true);
  assert.equal(locatorOverlapsViewport(chunk2, vp70), true);
  assert.equal(locatorOverlapsViewport(chunk3, vp70), true);

  // Different section never matches
  const otherSection = { type: 'epub', section: 3, cfi: 'epubcfi(/6/8!/4/2/1:0)', endCfi: 'epubcfi(/6/8!/4/6/1:10)' };
  assert.equal(locatorOverlapsViewport(chunk1, otherSection), false);

  // PDF matching
  assert.equal(locatorOverlapsViewport({ type: 'pdf', page: 4 }, { type: 'pdf', page: 4 }), true);
  assert.equal(locatorOverlapsViewport({ type: 'pdf', page: 4 }, { type: 'pdf', page: 5 }), false);
});

// ---------- Markdown export with chapter scope ----------

test('buildReadingMarkdown merges chapter slices into one chapter heading and detail entry with translations only', () => {
  const config = {
    provider: 'local', model: 'translategemma:4b', targetLanguage: '简体中文',
    promptStyle: 'General', temperature: 0.7, systemPrompt: 'Translate', endpointHash: 'local',
  };
  const note = buildReadingMarkdown('book.epub', 'EPUB', [
    {
      id: 'b', documentId: 'doc-1', originalText: 'ORIGINAL SECOND MUST NOT EXPORT', translation: '第二段',
      createdAt: '2026-01-01T00:00:02.000Z', scope: 'chapter', label: 'Chapter 1 (2/2)',
      locator: { type: 'epub', section: 0, cfi: 'epubcfi(/6/4!/4/10/1:0)', endCfi: 'epubcfi(/6/4!/4/12/1:10)' },
      settings: config,
    },
    {
      id: 'a', documentId: 'doc-1', originalText: 'ORIGINAL FIRST MUST NOT EXPORT', translation: '第一段',
      createdAt: '2026-01-01T00:00:01.000Z', scope: 'chapter', label: 'Chapter 1 (1/2)',
      locator: { type: 'epub', section: 0, cfi: 'epubcfi(/6/4!/4/2/1:0)', endCfi: 'epubcfi(/6/4!/4/6/1:10)' },
      settings: config,
    },
    {
      id: 'c', documentId: 'doc-1', originalText: 'ORIGINAL CH2 MUST NOT EXPORT', translation: '第二章正文',
      createdAt: '2026-01-01T00:00:03.000Z', scope: 'chapter', label: 'Chapter 2 (1/1)',
      locator: { type: 'epub', section: 1, cfi: 'epubcfi(/6/6!/4/2/1:0)', endCfi: 'epubcfi(/6/6!/4/4/1:10)' },
      settings: config,
    },
  ], 'doc-1');

  // Grouped by chapter (no slice suffixes like (1/2) or (2/2))
  assert.ok(note.markdown.includes('## Chapter 1\n\n第一段\n\n第二段'));
  assert.ok(note.markdown.includes('## Chapter 2\n\n第二章正文'));
  assert.ok(!note.markdown.includes('(1/2)'));
  assert.ok(!note.markdown.includes('(2/2)'));
  assert.ok(!note.markdown.includes('ORIGINAL'));

  // Translation details also collapsed per chapter with combined start -> end CFI range
  const detailsSection = note.markdown.split('## Translation details')[1];
  assert.ok(detailsSection.includes('1. **Chapter 1**'));
  assert.ok(detailsSection.includes('2. **Chapter 2**'));
  assert.ok(!detailsSection.includes('3. '));
  assert.ok(detailsSection.includes('epubcfi(/6/4!/4/2/1:0) → epubcfi(/6/4!/4/12/1:10)'));

  // PDF pages use clean Page N headings without Whole page noise
  const pdfNote = buildReadingMarkdown('paper.pdf', 'PDF', [
    {
      id: 'p1', documentId: 'doc-pdf', originalText: 'RAW PDF SOURCE', translation: '第一页译文',
      createdAt: '2026-01-01T00:00:01.000Z', scope: 'page',
      locator: { type: 'pdf', page: 1 }, settings: config,
    },
  ], 'doc-pdf');
  assert.ok(pdfNote.markdown.includes('## Page 1\n\n第一页译文'));
  assert.ok(!pdfNote.markdown.includes('Whole page'));
  assert.ok(!pdfNote.markdown.includes('RAW PDF SOURCE'));
});

// ---------- useTranslationJobStore scheduler & lifecycle tests ----------

function createJobHarness(options = {}) {
  const translateCalls = [];
  const translateImpl = options.translateText || (async (text, opts) => {
    translateCalls.push({ text, opts });
    const out = `[TR] ${text.slice(0, 40)}`;
    opts.onStream?.(out);
    return out;
  });

  const useReadingStore = create((set, get) => ({
    revision: 1,
    ready: true,
    document: { id: 'doc-1', name: 'sample.pdf', type: 'pdf' },
    entries: options.initialEntries || [],
    unsavedEntries: [],
    viewport: { type: 'pdf', page: 1 },
    outline: { type: 'pdf', totalPages: 5, currentPage: 1 },
    bridge: {
      readUnits: options.readUnits || (async selection => {
        if (selection.type !== 'pdf') return [];
        return selection.pages.map(page => ({
          key: `pdf-page-${page}`,
          label: `Page ${page}`,
          scope: 'page',
          text: `Content of page ${page}`,
          locator: { type: 'pdf', page },
          empty: false,
        }));
      }),
    },
    addEntry: async (entry, revision) => {
      if (get().revision !== revision) return false;
      set(state => ({
        entries: [...state.entries.filter(item => item.id !== entry.id), entry],
        unsavedEntries: state.unsavedEntries.filter(id => id !== entry.id),
      }));
      return true;
    },
    setViewport: viewport => set({ viewport }),
    bumpRevision: docId => set(state => ({
      revision: state.revision + 1,
      document: docId ? { id: docId, name: `${docId}.pdf`, type: 'pdf' } : null,
      entries: [],
      unsavedEntries: [],
    })),
  }));

  const useSettingsStore = create(() => ({
    provider: options.provider || 'openai',
    apiKey: options.apiKey ?? 'sk-test',
    baseUrl: options.baseUrl ?? 'https://api.example.com/v1',
    model: options.model ?? 'gpt-4o-mini',
    targetLanguage: '简体中文',
    promptStyle: 'General',
    temperature: 0.7,
    getActiveCustomPrompt: () => undefined,
  }));

  const loader = loadSource({
    '@readacross/core': {
      buildSystemPrompt: () => 'SYSTEM_PROMPT',
      translateText: async (text, opts) => translateImpl(text, opts),
    },
    './useReadingStore': { useReadingStore },
    './useSettingsStore': { useSettingsStore },
  });

  const { useTranslationJobStore } = loader('../src/store/useTranslationJobStore.ts');
  return { useTranslationJobStore, useReadingStore, useSettingsStore, translateCalls };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('background job skips cached & empty units, translates remaining, and ignores viewport flips', async () => {
  const settingsSnapshot = {
    provider: 'openai', model: 'gpt-4o-mini', targetLanguage: '简体中文',
    promptStyle: 'General', temperature: 0.7, systemPrompt: 'SYSTEM_PROMPT',
    endpointHash: await policy.digest('https://api.example.com/v1'),
  };
  const page1Key = await translationKey('doc-1', 'page', 'Content of page 1', { type: 'pdf', page: 1 }, settingsSnapshot);

  const harness = createJobHarness({
    initialEntries: [{
      id: page1Key, documentId: 'doc-1', originalText: 'Content of page 1',
      translation: '第 1 页已有译文', createdAt: '2026-01-01T00:00:00.000Z',
      scope: 'page', locator: { type: 'pdf', page: 1 }, settings: settingsSnapshot,
    }],
    readUnits: async () => [
      { key: 'p1', label: 'Page 1', scope: 'page', text: 'Content of page 1', locator: { type: 'pdf', page: 1 } },
      { key: 'p2', label: 'Page 2', scope: 'page', text: '   ', locator: { type: 'pdf', page: 2 }, empty: true },
      { key: 'p3', label: 'Page 3', scope: 'page', text: 'Content of page 3', locator: { type: 'pdf', page: 3 } },
      { key: 'p4', label: 'Page 4', scope: 'page', text: 'Content of page 4', locator: { type: 'pdf', page: 4 } },
    ],
    translateText: async (text, opts) => {
      harness.translateCalls.push({ text, opts });
      // Simulate user flipping pages mid-translation
      harness.useReadingStore.getState().setViewport({ type: 'pdf', page: 5 });
      await new Promise(resolve => setTimeout(resolve, 15));
      opts.onStream?.(`TR:${text}`);
      return `TR:${text}`;
    },
  });

  await harness.useTranslationJobStore.getState().startRangeJob({ type: 'pdf', pages: [1, 2, 3, 4] });
  await waitFor(() => harness.useTranslationJobStore.getState().status === 'done');

  const state = harness.useTranslationJobStore.getState();
  assert.deepEqual(state.items.map(i => i.status), ['cached', 'skipped', 'done', 'done']);
  assert.equal(harness.translateCalls.length, 2);
  assert.equal(harness.useReadingStore.getState().entries.length, 3);
});

test('document revision switch aborts active background job and blocks late writes', async () => {
  let activeSignal = null;
  let releaseTranslate;
  const harness = createJobHarness({
    translateText: async (text, opts) => {
      activeSignal = opts.signal;
      await new Promise(resolve => { releaseTranslate = resolve; });
      return `LATE:${text}`;
    },
  });

  await harness.useTranslationJobStore.getState().startRangeJob({ type: 'pdf', pages: [1, 2] });
  await waitFor(() => activeSignal !== null);
  assert.equal(activeSignal.aborted, false);

  // Switch document -> bumps revision
  harness.useReadingStore.getState().bumpRevision('doc-2');
  assert.equal(activeSignal.aborted, true);
  assert.equal(harness.useTranslationJobStore.getState().status, 'idle');
  assert.equal(harness.useTranslationJobStore.getState().revision, 2);

  // Even if the stale promise resolves late, doc-2 stays clean
  releaseTranslate();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(harness.useReadingStore.getState().entries.length, 0);
});

test('pause aborts active unit immediately (including dense PDF sub-chunks), resume continues, and stopBatch keeps saved entries', async () => {
  const calls = [];
  const harness = createJobHarness({
    provider: 'local',
    apiKey: '',
    baseUrl: 'http://localhost:11434/v1',
    model: 'translategemma:4b',
    readUnits: async () => [
      { key: 'p1', label: 'Page 1', scope: 'page', text: 'Short page 1', locator: { type: 'pdf', page: 1 } },
      {
        key: 'p2', label: 'Page 2', scope: 'page',
        text: Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1}: ${'Dense PDF sentence. '.repeat(12)}`).join('\n\n'),
        locator: { type: 'pdf', page: 2 },
      },
      { key: 'p3', label: 'Page 3', scope: 'page', text: 'Short page 3', locator: { type: 'pdf', page: 3 } },
    ],
    translateText: async (text, opts) => {
      const entry = { text, signal: opts.signal, resolve: null };
      calls.push(entry);
      return await new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        entry.resolve = () => resolve(`DONE:${text.slice(0, 12)}`);
      });
    },
  });

  await harness.useTranslationJobStore.getState().startRangeJob({ type: 'pdf', pages: [1, 2, 3] });
  await waitFor(() => calls.length === 1);

  // Complete page 1
  calls[0].resolve();
  await waitFor(() => calls.length === 2);
  assert.equal(harness.useReadingStore.getState().entries.length, 1);

  // Page 2 starts sub-chunk 1 -> click Pause immediately!
  harness.useTranslationJobStore.getState().pause();
  assert.equal(harness.useTranslationJobStore.getState().status, 'paused');
  assert.equal(calls[1].signal.aborted, true, 'Pause must abort active fetch immediately');
  assert.equal(harness.useTranslationJobStore.getState().activeDraft, null);
  assert.equal(harness.useTranslationJobStore.getState().items[1].status, 'queued');

  // Verify no further sub-chunks of page 2 are dispatched while paused
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(calls.length, 2);

  // Resume restarts page 2 cleanly
  harness.useTranslationJobStore.getState().resume();
  await waitFor(() => calls.length === 3);

  // Stop aborts immediately and retains saved page 1
  harness.useTranslationJobStore.getState().stopBatch();
  await waitFor(() => harness.useTranslationJobStore.getState().status === 'stopped');
  assert.equal(calls[2].signal.aborted, true);
  assert.equal(harness.useReadingStore.getState().entries.length, 1);
  assert.equal(harness.useTranslationJobStore.getState().items[1].status, 'queued');
});

test('single-item failure isolates error, continues batch, and retryFailed retries only failed items', async () => {
  let failPage2 = true;
  const calledTexts = [];
  const harness = createJobHarness({
    translateText: async text => {
      calledTexts.push(text);
      if (text.includes('page 2') && failPage2) throw new Error('Network glitch');
      return `OK:${text}`;
    },
  });

  await harness.useTranslationJobStore.getState().startRangeJob({ type: 'pdf', pages: [1, 2, 3] });
  await waitFor(() => harness.useTranslationJobStore.getState().status === 'done');

  let items = harness.useTranslationJobStore.getState().items;
  assert.deepEqual(items.map(i => i.status), ['done', 'failed', 'done']);
  assert.equal(items[1].error, 'Network glitch');
  assert.equal(calledTexts.length, 3);

  // Retry failed -> only page 2 runs
  failPage2 = false;
  harness.useTranslationJobStore.getState().retryFailed();
  await waitFor(() => harness.useTranslationJobStore.getState().status === 'done');

  items = harness.useTranslationJobStore.getState().items;
  assert.deepEqual(items.map(i => i.status), ['done', 'done', 'done']);
  assert.equal(calledTexts.length, 4);
  assert.ok(calledTexts[3].includes('page 2'));
});

test('auth errors (401/403) stop remaining batch immediately', async () => {
  const called = [];
  const harness = createJobHarness({
    translateText: async text => {
      called.push(text);
      throw new Error('401 Unauthorized: invalid API key');
    },
  });

  await harness.useTranslationJobStore.getState().startRangeJob({ type: 'pdf', pages: [1, 2, 3] });
  await waitFor(() => harness.useTranslationJobStore.getState().status === 'stopped');

  assert.equal(called.length, 1);
  assert.equal(harness.useTranslationJobStore.getState().items[0].status, 'failed');
  assert.equal(harness.useTranslationJobStore.getState().items[1].status, 'queued');
  assert.match(harness.useTranslationJobStore.getState().error, /401/);
});

test('priority translation jumps ahead of queued batch items and returns cached items immediately', async () => {
  const order = [];
  let releaseFirst;
  const harness = createJobHarness({
    translateText: async text => {
      order.push(text);
      if (text === 'Content of page 1') {
        await new Promise(resolve => { releaseFirst = resolve; });
      }
      return `TR:${text}`;
    },
  });

  await harness.useTranslationJobStore.getState().startRangeJob({ type: 'pdf', pages: [1, 2] });
  await waitFor(() => Boolean(releaseFirst));

  // Queue priority selection while page 1 is running
  const priorityPromise = harness.useTranslationJobStore.getState().runPriority({
    scope: 'selection',
    text: 'Urgent selection',
    locator: { type: 'pdf', page: 5, quote: 'Urgent selection' },
  });
  await waitFor(() => harness.useTranslationJobStore.getState().priorityQueued === 1);

  // Release page 1 -> priority task must run BEFORE page 2
  releaseFirst();
  const priorityResult = await priorityPromise;
  assert.equal(priorityResult.kind, 'done');
  await waitFor(() => harness.useTranslationJobStore.getState().status === 'done');

  assert.deepEqual(order, ['Content of page 1', 'Urgent selection', 'Content of page 2']);

  // Second call for the exact same selection returns cached immediately
  const cachedResult = await harness.useTranslationJobStore.getState().runPriority({
    scope: 'selection',
    text: 'Urgent selection',
    locator: { type: 'pdf', page: 5, quote: 'Urgent selection' },
  });
  assert.equal(cachedResult.kind, 'cached');
  assert.equal(order.length, 3);
});

test('stopPriority cancels only the interactive priority task without stopping the background batch', async () => {
  const gates = {};
  const harness = createJobHarness({
    translateText: async (text, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      gates[text] = () => resolve(`OK:${text}`);
    }),
  });

  await harness.useTranslationJobStore.getState().startRangeJob({ type: 'pdf', pages: [1, 2] });
  await waitFor(() => Boolean(gates['Content of page 1']));

  const priorityPromise = harness.useTranslationJobStore.getState().runPriority({
    scope: 'selection',
    text: 'Cancel me',
    locator: { type: 'pdf', page: 1, quote: 'Cancel me' },
  });
  await waitFor(() => harness.useTranslationJobStore.getState().priorityQueued === 1);

  // Finish page 1 -> priority starts
  gates['Content of page 1']();
  await waitFor(() => Boolean(gates['Cancel me']));

  // Stop only priority -> batch automatically continues to page 2!
  harness.useTranslationJobStore.getState().stopPriority();
  const res = await priorityPromise;
  assert.equal(res.kind, 'aborted');

  await waitFor(() => Boolean(gates['Content of page 2']));
  gates['Content of page 2']();
  await waitFor(() => harness.useTranslationJobStore.getState().status === 'done');
  assert.deepEqual(harness.useTranslationJobStore.getState().items.map(i => i.status), ['done', 'done']);
});

test('local provider transparently sub-chunks dense PDF pages (>900 chars) into one saved record', async () => {
  const densePage = Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1}: ${'Dense academic text content. '.repeat(9)}`).join('\n\n');
  assert.ok(densePage.length > 1000);

  // Local provider -> splits internally into multiple requests, saves ONE page record
  const localCalls = [];
  const localHarness = createJobHarness({
    provider: 'local',
    apiKey: '',
    baseUrl: 'http://localhost:11434/v1',
    model: 'translategemma:4b',
    readUnits: async () => [{
      key: 'pdf-page-1', label: 'Page 1', scope: 'page', text: densePage, locator: { type: 'pdf', page: 1 },
    }],
    translateText: async (text, opts) => {
      localCalls.push(text);
      const out = `[PART ${localCalls.length}]`;
      opts.onStream?.(out);
      return out;
    },
  });

  await localHarness.useTranslationJobStore.getState().startRangeJob({ type: 'pdf', pages: [1] });
  await waitFor(() => localHarness.useTranslationJobStore.getState().status === 'done');

  assert.ok(localCalls.length >= 2, 'Expected dense PDF page to be sub-chunked for local provider');
  assert.ok(localCalls.every(piece => piece.length <= 700));
  const localEntries = localHarness.useReadingStore.getState().entries;
  assert.equal(localEntries.length, 1);
  assert.equal(localEntries[0].scope, 'page');
  assert.equal(localEntries[0].translation, localCalls.map((_, idx) => `[PART ${idx + 1}]`).join('\n\n'));

  // Cloud provider -> sends the exact same dense PDF page in ONE request
  const cloudCalls = [];
  const cloudHarness = createJobHarness({
    provider: 'openai',
    readUnits: async () => [{
      key: 'pdf-page-1', label: 'Page 1', scope: 'page', text: densePage, locator: { type: 'pdf', page: 1 },
    }],
    translateText: async text => {
      cloudCalls.push(text);
      return '[WHOLE PAGE]';
    },
  });

  await cloudHarness.useTranslationJobStore.getState().startRangeJob({ type: 'pdf', pages: [1] });
  await waitFor(() => cloudHarness.useTranslationJobStore.getState().status === 'done');
  assert.equal(cloudCalls.length, 1);
});

test('transient 429 rate-limit error retries automatically and succeeds', async () => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 1, ...args);
  try {
    let attempts = 0;
    const harness = createJobHarness({
      translateText: async () => {
        attempts++;
        if (attempts < 3) throw new Error('429 Too Many Requests');
        return 'Recovered translation';
      },
    });
    await harness.useTranslationJobStore.getState().startRangeJob({ type: 'pdf', pages: [1] });
    await waitFor(() => harness.useTranslationJobStore.getState().status === 'done');
    assert.equal(attempts, 3);
    assert.equal(harness.useTranslationJobStore.getState().items[0].status, 'done');
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});
