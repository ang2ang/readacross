import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { fingerprint, sourceBlock } from './types';
import type { BlockMeta, SourceBlock, StoredBlockTranslation, TranslationEntry } from './types';

interface AstNode {
  type: string;
  depth?: number;
  ordered?: boolean;
  url?: string;
  identifier?: string;
  children?: AstNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}
const SOURCE = '<!-- readacross:source ';
const SOURCE_END = '<!-- /readacross:source -->';
const TRANSLATION = '<!-- readacross:translation ';
const TRANSLATION_END = '<!-- /readacross:translation -->';
const ast = (text: string): AstNode => fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as AstNode;
const start = (node: AstNode) => node.position?.start.offset ?? 0;
const end = (node: AstNode) => node.position?.end.offset ?? 0;
const unpad = (text: string) => text.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
const TRANSLATABLE_TYPES = new Set(['paragraph', 'heading', 'list', 'blockquote', 'table', 'footnoteDefinition']);

export function frontmatterEnd(text: string): number {
  const empty = /^---[ \t]*\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (empty) return empty[0].length;
  const yaml = /^---[ \t]*\r?\n(?![ \t]*\r?\n)[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  return yaml?.[0].length ?? 0;
}

export interface MarkdownGroup extends SourceBlock {
  from: number;
  sourceTo: number;
  to: number;
  entry?: TranslationEntry;
  translationFrom?: number;
}
export interface ExtractedBlock extends SourceBlock {
  from: number;
  to: number;
  lineStart: number;
  lineEnd: number;
}
export interface TextRange { from: number; to: number }
export interface ParsedMarkdown { groups: MarkdownGroup[]; unmanaged: TextRange[] }

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineAtOffset(starts: number[], offset: number): number {
  let low = 0; let high = starts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid] <= offset) low = mid + 1;
    else high = mid - 1;
  }
  return Math.max(0, high);
}

/**
 * Extract translatable root blocks directly from clean Markdown without
 * modifying the document. IDs are content-addressed so inserting or editing
 * unrelated paragraphs preserves all existing cached translations.
 */
export function extractBlocks(text: string): ExtractedBlock[] {
  const nodes = ast(text).children ?? [];
  const fmEnd = frontmatterEnd(text);
  const lineStarts = buildLineStarts(text);
  const blocks: ExtractedBlock[] = [];
  const occurrences = new Map<string, number>();
  let heading = '';
  for (const node of nodes) {
    const from = start(node);
    const to = end(node);
    if (from < fmEnd || to <= from) continue;
    const raw = text.slice(from, to);
    if (node.type === 'heading') heading = raw.replace(/^#+\s*/, '').slice(0, 400);
    if (!TRANSLATABLE_TYPES.has(node.type) || !hasProse(raw)) continue;
    const hash = fingerprint(raw);
    const count = (occurrences.get(hash) ?? 0) + 1;
    occurrences.set(hash, count);
    const id = count === 1 ? `b-${hash}` : `b-${hash}-${count}`;
    blocks.push({
      ...sourceBlock(raw, { type: 'markdown' }, heading, id),
      from,
      to,
      lineStart: lineAtOffset(lineStarts, from),
      lineEnd: lineAtOffset(lineStarts, Math.max(from, to - 1)),
    });
  }
  return blocks;
}

export function hasLegacyMarkers(text: string): boolean {
  return text.includes(SOURCE) || text.includes(TRANSLATION) || text.includes(SOURCE_END) || text.includes(TRANSLATION_END);
}

/**
 * Strip legacy inline ReadAcross comments and translation callouts to restore
 * the original clean Markdown, while exporting any existing translations for
 * seamless migration into the non-invasive sidecar store.
 */
export function stripLegacyMarkers(text: string): { cleanText: string; importedEntries: StoredBlockTranslation[]; recoveredFromDamage: boolean } {
  if (!hasLegacyMarkers(text)) return { cleanText: text, importedEntries: [], recoveredFromDamage: false };
  try {
    const parsed = parseMarkdown(text);
    const legacyEntries: Array<{ sourceHash: string; entry: TranslationEntry }> = [];
    let cleanText = text;
    for (const group of [...parsed.groups].reverse()) {
      cleanText = cleanText.slice(0, group.from) + group.text + cleanText.slice(group.to);
      if (group.entry) legacyEntries.unshift({ sourceHash: group.sourceHash, entry: group.entry });
    }
    const blocks = extractBlocks(cleanText);
    const importedEntries: StoredBlockTranslation[] = [];
    const usedBlocks = new Set<string>();
    for (const { sourceHash, entry } of legacyEntries) {
      const target = blocks.find(block => block.sourceHash === sourceHash && !usedBlocks.has(block.id));
      if (!target) continue;
      usedBlocks.add(target.id);
      importedEntries.push({
        id: target.id,
        sourceHash: target.sourceHash,
        translation: entry.translation,
        language: entry.meta.language,
        model: entry.meta.model,
        configuration: entry.meta.configuration,
        created: entry.meta.created,
        manual: isManual(entry),
      });
    }
    return { cleanText, importedEntries, recoveredFromDamage: false };
  } catch {
    // Damaged legacy markers: strip control comments and readacross callout
    // blocks safely while preserving all user-authored text.
    const cleanText = text
      .replace(/\r?\n*<!-- readacross:translation [^\n]*? -->\r?\n> \[!readacross\][^\n]*(?:\r?\n>[^\n]*)*\r?\n*<!-- \/readacross:translation -->/g, '')
      .replace(/^<!-- readacross:(?:source|translation) [^\n]*? -->\r?\n?/gm, '')
      .replace(/\r?\n?<!-- \/(?:readacross:source|readacross:translation) -->/g, '')
      .replace(/\n{3,}/g, '\n\n');
    return { cleanText, importedEntries: [], recoveredFromDamage: true };
  }
}

/** Build a standalone bilingual Markdown copy without mutating the source note. */
export function exportBilingualMarkdown(
  text: string,
  lookup: (block: ExtractedBlock) => StoredBlockTranslation | undefined,
): string {
  const blocks = extractBlocks(text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let output = text;
  for (const block of [...blocks].reverse()) {
    const entry = lookup(block);
    if (!entry?.translation.trim()) continue;
    const quoted = entry.translation.trim().split(/\r?\n/).map(line => `> ${line}`).join(eol);
    output = output.slice(0, block.to) + `${eol}${eol}> [!readacross]${eol}${quoted}` + output.slice(block.to);
  }
  return output;
}

/** Visible source prose only: saved translations, code and attachment paths
 * must not make a foreign-language note look like its translated version. */
export function sourceLanguageParagraphs(text: string, parsed?: ParsedMarkdown): string[] {
  const rawBlocks = hasLegacyMarkers(text)
    ? (() => {
        const p = parsed ?? parseMarkdown(text);
        return [
          ...p.groups.map(group => ({ from: group.from, text: group.text })),
          ...p.unmanaged.map(range => ({ from: range.from, text: text.slice(range.from, range.to) })),
        ].sort((a, b) => a.from - b.from);
      })()
    : extractBlocks(text).map(block => ({ from: block.from, text: block.text }));
  return rawBlocks.flatMap(block => protectMarkdown(block.text.replace(/(!?)\[\[([^\]\n]+)\]\]/g, (raw, embed: string, link: string) => embed ? raw : link.split('|').at(-1)!)).text
    .replace(/⟪RA\d+⟫/g, ' ').replace(/\bwww\.[^\s<>]+/gi, ' ').split(/\n+/).map(line => line.trim()).filter(Boolean));
}

/** Resolve the reference under the cursor, including captions and reference links. */
export function attachmentReferenceAt(text: string, offset: number): string | undefined {
  const root = ast(text); const excluded: TextRange[] = []; let found: string | undefined;
  const definitions = new Map((root.children ?? []).filter(node => node.type === 'definition' && node.identifier && node.url).map(node => [node.identifier!.toLowerCase(), node.url!]));
  const visit = (node: AstNode) => {
    if (['code', 'inlineCode', 'html'].includes(node.type)) { excluded.push({ from: start(node), to: end(node) }); return; }
    if (offset >= start(node) && offset <= end(node)) {
      if (node.type === 'image') found = node.url;
      if (node.type === 'imageReference' && node.identifier) found = definitions.get(node.identifier.toLowerCase());
    }
    node.children?.forEach(visit);
  };
  visit(root);
  if (found) return found;
  for (const match of text.matchAll(/!\[\[([^\]\n]+)\]\]/g)) {
    if (offset >= match.index && offset <= match.index + match[0].length && !excluded.some(range => match.index >= range.from && match.index < range.to)) return match[1].split('|')[0];
  }
}

function parseComment<T>(text: string, prefix: string): T {
  if (!text.startsWith(prefix) || !text.endsWith(' -->')) throw new Error('ReadAcross 标记不完整，请在源码模式检查对应区块。');
  try { return JSON.parse(text.slice(prefix.length, -4)) as T; }
  catch { throw new Error('ReadAcross 标记无法解析；原文和译文已保留，请先修复标记。'); }
}

export function parseMarkdown(text: string): ParsedMarkdown {
  const nodes = ast(text).children ?? [];
  const groups: MarkdownGroup[] = [];
  const unmanaged: TextRange[] = [];
  const seen = new Set<string>();
  const fmEnd = frontmatterEnd(text);
  let heading = '';
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]; const raw = text.slice(start(node), end(node));
    if (start(node) < fmEnd) continue;
    if (node.type === 'html' && raw.startsWith(SOURCE)) {
      const meta = parseComment<{ version: number; id: string }>(raw, SOURCE);
      if (meta.version !== 1 || typeof meta.id !== 'string' || !/^[\w-]+$/.test(meta.id) || seen.has(meta.id)) throw new Error('ReadAcross 块版本不支持或 ID 重复，请先检查笔记。');
      seen.add(meta.id);
      const opening = node;
      let close = i + 1;
      while (close < nodes.length && !(nodes[close].type === 'html' && text.slice(start(nodes[close]), end(nodes[close])) === SOURCE_END)) {
        if (nodes[close].type === 'html' && text.slice(start(nodes[close]), end(nodes[close])).startsWith(SOURCE)) throw new Error('ReadAcross 原文标记发生嵌套，请先检查笔记。');
        close++;
      }
      if (close === nodes.length) throw new Error('ReadAcross 原文结束标记丢失，已停止写入。');
      const original = unpad(text.slice(end(opening), start(nodes[close])));
      const group: MarkdownGroup = { ...sourceBlock(original, { type: 'markdown' }, heading, meta.id), from: start(opening), sourceTo: end(nodes[close]), to: end(nodes[close]) };
      i = close;
      const next = nodes[i + 1];
      if (next?.type === 'html' && text.slice(start(next), end(next)).startsWith(TRANSLATION)) {
        const tm = parseComment<BlockMeta>(text.slice(start(next), end(next)), TRANSLATION);
        if (tm.version !== 1 || tm.id !== meta.id || typeof tm.generatedHash !== 'string' || typeof tm.sourceHash !== 'string') throw new Error('ReadAcross 译文与原文无法配对，已停止写入。');
        let tc = i + 2;
        while (tc < nodes.length && !(nodes[tc].type === 'html' && text.slice(start(nodes[tc]), end(nodes[tc])) === TRANSLATION_END)) tc++;
        if (tc === nodes.length) throw new Error('ReadAcross 译文结束标记丢失，已停止写入。');
        const body = unpad(text.slice(end(next), start(nodes[tc]))).trimEnd();
        if (!/^> \[!readacross\]/.test(body)) throw new Error('ReadAcross 译文块格式已变化，请在源码模式检查。');
        const lines = body.split(/\r?\n/).slice(1);
        if (lines.some(line => !/^>/.test(line))) throw new Error('ReadAcross 译文块边界已变化，已停止写入。');
        const translation = lines.map(line => line.replace(/^> ?/, '')).join('\n').trim();
        group.entry = { meta: tm, original, translation };
        group.locator = tm.locator;
        group.translationFrom = start(next); group.to = end(nodes[tc]); i = tc;
      }
      if (/^#{1,6}\s/.test(original)) heading = original.replace(/^#+\s*/, '').slice(0, 400);
      group.context = heading;
      groups.push(group);
    } else if (node.type === 'html' && (raw.startsWith(TRANSLATION) || raw === SOURCE_END || raw === TRANSLATION_END)) {
      throw new Error('发现未配对的 ReadAcross 标记，已停止写入。');
    } else {
      if (node.type === 'heading') heading = raw.replace(/^#+\s*/, '').slice(0, 400);
      // Only root blocks are wrapped: lists/tables are never interrupted by comments.
      if (TRANSLATABLE_TYPES.has(node.type) && hasProse(raw)) unmanaged.push({ from: start(node), to: end(node) });
    }
  }
  return { groups, unmanaged };
}

export function prepareMarkdownUpdate(text: string) {
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  if (parseCompanion(text)) return { text, changes };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const { unmanaged } = parseMarkdown(text);
  for (const range of unmanaged) {
    const header = `${SOURCE}${JSON.stringify({ version: 1, id: crypto.randomUUID() })} -->`;
    // Anchor insertions before the preceding line break where possible. A
    // viewport at the original line start must map past its new metadata.
    const precedingBreak = range.from > 0 && text[range.from - 1] === '\n';
    const breakLen = precedingBreak ? (range.from > 1 && text[range.from - 2] === '\r' ? 2 : 1) : 0;
    const from = range.from - breakLen;
    changes.push(
      { from, to: from, insert: precedingBreak ? `${eol}${header}` : `${header}${eol}` },
      { from: range.to, to: range.to, insert: `${eol}${SOURCE_END}` },
    );
  }
  let output = text;
  for (const change of [...changes].reverse()) output = output.slice(0, change.from) + change.insert + output.slice(change.to);
  return { text: output, changes };
}
export function prepareMarkdown(text: string): string { return prepareMarkdownUpdate(text).text; }

export function isManual(entry: TranslationEntry): boolean { return fingerprint(entry.translation.trim()) !== entry.meta.generatedHash; }
export function needsTranslation(group: SourceBlock & { entry?: TranslationEntry }, language: string, model: string, configuration?: string): boolean {
  return !group.entry || group.entry.meta.sourceHash !== group.sourceHash || group.entry.meta.language !== language || group.entry.meta.model !== model || (configuration !== undefined && group.entry.meta.configuration !== configuration);
}
export function translationMarkup(entry: TranslationEntry, eol = '\n'): string {
  const body = entry.translation.trim().split(/\r?\n/).map(line => `> ${line}`).join(eol);
  return `${TRANSLATION}${JSON.stringify(entry.meta)} -->${eol}> [!readacross]${eol}${body}${eol}${eol}${TRANSLATION_END}`;
}
export function makeEntry(block: SourceBlock, translation: string, language: string, model: string, configuration?: string): TranslationEntry {
  translation = stripTranslationLinks(translation);
  return { original: block.text, translation: translation.trim(), meta: { version: 1, id: block.id, sourceHash: block.sourceHash, generatedHash: fingerprint(translation.trim()), language, model, locator: block.locator, configuration, created: new Date().toISOString() } };
}
export function writeTranslation(text: string, block: SourceBlock, translated: string, language: string, model: string, forceHash?: string, configuration?: string): { text: string; result: 'saved' | 'stale' | 'manual'; previous?: string } {
  const group = parseMarkdown(text).groups.find(g => g.id === block.id);
  if (!group || group.sourceHash !== block.sourceHash) return { text, result: 'stale' };
  if (group.entry && isManual(group.entry) && fingerprint(group.entry.translation) !== forceHash) return { text, result: 'manual', previous: group.entry.translation };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const markup = translationMarkup(makeEntry(block, translated, language, model, configuration), eol);
  return { text: text.slice(0, group.sourceTo) + `${eol}${eol}${markup}` + text.slice(group.to), result: 'saved' };
}
export function translationRanges(text: string): TextRange[] {
  try { return parseMarkdown(text).groups.flatMap(g => g.translationFrom === undefined ? [] : [{ from: g.translationFrom, to: g.to }]); }
  catch { return []; } // Damaged markup stays visible so it can be repaired.
}
function consumePrecedingLineBreaks(text: string, offset: number, max = 1): number {
  let pos = offset;
  let count = 0;
  while (count < max && pos > 0 && text[pos - 1] === '\n') {
    pos -= (pos > 1 && text[pos - 2] === '\r') ? 2 : 1;
    count++;
  }
  return pos;
}
function lineEndAfter(text: string, offset: number): number {
  const nl = text.indexOf('\n', offset);
  return nl < 0 ? text.length : nl + 1;
}
/**
 * Legacy Live Preview hiding ranges. Consumes the newlines injected by the
 * plugin's own comments and translation wrapper so hiding translations restores
 * original line spacing instead of leaving multiple blank lines.
 */
export function livePreviewRanges(text: string, hideTranslations: boolean): TextRange[] {
  try {
    const ranges: TextRange[] = [];
    if (parseCompanion(text)) ranges.push({ from: 0, to: lineEndAfter(text, 0) });
    for (const group of parseMarkdown(text).groups) {
      ranges.push({ from: group.from, to: lineEndAfter(text, group.from) });
      const sourceEndStart = consumePrecedingLineBreaks(text, group.sourceTo - SOURCE_END.length, 1);
      if (group.translationFrom !== undefined) {
        if (hideTranslations) {
          ranges.push({ from: sourceEndStart, to: group.to });
        } else {
          ranges.push({ from: sourceEndStart, to: group.sourceTo });
          ranges.push({ from: group.translationFrom, to: lineEndAfter(text, group.translationFrom) });
          const transEndStart = consumePrecedingLineBreaks(text, group.to - TRANSLATION_END.length, 2);
          ranges.push({ from: transEndStart, to: group.to });
        }
      } else {
        ranges.push({ from: sourceEndStart, to: group.sourceTo });
      }
    }
    return ranges.filter(range => range.to > range.from).sort((a, b) => a.from - b.from);
  } catch { return []; }
}

export function hasProse(text: string): boolean {
  return /\p{L}/u.test(protectMarkdown(text).text.replace(/⟪RA\d+⟫/g, '').replace(/^[\s#>*|\d.\-+]+$/gm, ''));
}

export interface ProtectedText { text: string; restore: (translated: string) => string }
export function protectMarkdown(text: string): ProtectedText {
  const ranges: TextRange[] = [];
  const add = (from: number, to: number) => { if (to > from) ranges.push({ from, to }); };
  const visit = (node: AstNode) => {
    if (['code', 'inlineCode', 'html', 'definition', 'image', 'imageReference', 'break', 'thematicBreak'].includes(node.type)) { add(start(node), end(node)); return; }
    // Container prefixes may start after quote/list markers, so a line-start
    // regex alone misses nested headings, list items, or quotes inside lists.
    if (['heading', 'listItem'].includes(node.type)) {
      const slice = text.slice(start(node), end(node));
      const prefix = /^(?:#{1,6}[ \t]+|(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)/.exec(slice);
      if (prefix) add(start(node), start(node) + prefix[0].length);
      if (node.type === 'heading' && !prefix) {
        // Setext heading underline (=== or ---)
        const underline = /\r?\n[ \t]*(?:=+|-+)[ \t]*$/.exec(slice);
        if (underline) add(start(node) + underline.index, end(node));
      }
    }
    if (node.type === 'blockquote') {
      const slice = text.slice(start(node), end(node));
      const prefix = /^(?:>[ \t]*)+/.exec(slice);
      if (prefix) add(start(node), start(node) + prefix[0].length);
    }
    if (node.type === 'footnoteDefinition') {
      const slice = text.slice(start(node), end(node));
      const prefix = /^\[\^[^\]\n]+\]:[ \t]*/.exec(slice);
      if (prefix) add(start(node), start(node) + prefix[0].length);
    }
    if (['strong', 'emphasis', 'delete', 'link', 'linkReference'].includes(node.type) && node.children?.length) {
      add(start(node), start(node.children[0]));
      add(end(node.children[node.children.length - 1]), end(node));
    }
    node.children?.forEach(visit);
  };
  visit(ast(text));
  // Obsidian-specific syntax and structural markers are protected before translation.
  const patterns = [
    /⟪RA\d+⟫/g,
    /!?\[\[[\s\S]*?\]\]/g, /%%[\s\S]*?%%/g,
    /\$\$[\s\S]*?\$\$|(?<!\\)\$(?!\s)(?:\\.|[^$\n])+?(?<!\s)\$(?!\d)/g,
    /\\[\\`*_{}[\]()#+\-.!|>~]/g,
    /\]\([^\n]*?\)/g, /\]\[[^\]\n]*\]/g, /\[\^[^\]\n]+\]/g,
    /\[![\w-]+(?:\|[^\]\n]*)?\][+-]?/g,
    /<https?:\/\/[^>\s]+>|<[^@\s<>]+@[^@\s<>]+>|https?:\/\/[^\s<>]+|\bwww\.[^\s<>()]+|\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g,
    /(?:^|\s)#[\p{L}\p{N}_/-]+/gu,
    /^[ \t]*(?:#{1,6}[ \t]+|(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|(?:>[ \t]*)+)/gm,
    /\^[a-zA-Z0-9-]+(?=\s*$)/gm, /\|/g,
    /^(?:[ \t]*---[ \t]*\r?\n)(?![ \t]*\r?\n)[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/g,
    /^[ \t]*\|?[ :|-]+\|[ :|\-]*$/gm,
  ];
  for (const pattern of patterns) for (const m of text.matchAll(pattern)) add(m.index, m.index + m[0].length);
  ranges.sort((a, b) => a.from - b.from || b.to - a.to);
  const merged: TextRange[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.from < last.to) last.to = Math.max(last.to, range.to);
    else merged.push({ ...range });
  }
  const values: string[] = []; let protectedText = ''; let pos = 0;
  for (const range of merged) {
    protectedText += text.slice(pos, range.from) + `⟪RA${values.length}⟫`;
    values.push(text.slice(range.from, range.to)); pos = range.to;
  }
  protectedText += text.slice(pos);
  return { text: protectedText, restore(translated) {
    const actual = [...translated.matchAll(/⟪RA\d+⟫/g)].map(m => m[0]);
    const expected = values.map((_, i) => `⟪RA${i}⟫`);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('模型改变了受保护标记，译文未保存。');
    if (/<!--\s*\/?readacross:|\[!readacross\]/i.test(translated)) throw new Error('模型输出包含插件控制标记，译文未保存。');
    return translated.replace(/⟪RA(\d+)⟫/g, (_, n: string) => values[Number(n)]);
  } };
}

/**
 * Fix CommonMark flanking delimiter failures when emphasis/strong/delete wraps
 * CJK text or punctuation without surrounding spaces (e.g. `个**“词”**插`,
 * `**句末。**后文`, or intraword `阅读_斜体_文字`). Code spans/fences are untouched.
 */
export function normalizeCjkEmphasis(text: string): string {
  const codeRanges: TextRange[] = [];
  const visit = (node: AstNode) => {
    if (['code', 'inlineCode', 'html'].includes(node.type)) { codeRanges.push({ from: start(node), to: end(node) }); return; }
    node.children?.forEach(visit);
  };
  visit(ast(text));
  const processSegment = (segment: string): string => {
    // 1. Convert intraword underscores around CJK/non-identifier text into `*`
    //    (CommonMark forbids intraword `_` emphasis like `阅读_斜体_文字`).
    let out = segment.replace(/(?<=[\p{L}\p{N}])_([^_\n]+?)_(?=[\p{L}\p{N}])/gu, (raw, inner: string) => {
      // Preserve ASCII snake_case identifiers like `foo_bar_baz`.
      if (/^[A-Za-z0-9]+$/.test(inner)) return raw;
      return `*${inner}*`;
    });
    // 2. Ensure `**...**`, `*...*`, `~~...~~` flanked by punctuation inside and
    //    word/CJK characters outside parse reliably under CommonMark.
    const fixDelim = (input: string, delim: string, pattern: RegExp): string => input.replace(pattern, (raw, before: string, inner: string, after: string) => {
      if (!inner.trim()) return raw;
      const openNeedsSpace = before && /[\p{L}\p{N}]/u.test(before) && /^[\p{P}\p{S}]/u.test(inner);
      const closeNeedsSpace = after && /[\p{L}\p{N}]/u.test(after) && /[\p{P}\p{S}]$/u.test(inner);
      if (!openNeedsSpace && !closeNeedsSpace) return raw;
      return `${before}${openNeedsSpace ? ' ' : ''}${delim}${inner}${delim}${closeNeedsSpace ? ' ' : ''}${after}`;
    });
    out = fixDelim(out, '**', /(^|[\s\S])(?<!\*)\*\*([^*\n]+?)\*\*(?!\*)($|[\s\S])/g);
    out = fixDelim(out, '~~', /(^|[\s\S])(?<!~)~~([^~\n]+?)~~(?!~)($|[\s\S])/g);
    out = fixDelim(out, '*', /(^|[\s\S])(?<!\*)\*([^*\n]+?)\*(?!\*)($|[\s\S])/g);
    return out;
  };
  if (!codeRanges.length) return processSegment(text);
  let out = ''; let pos = 0;
  for (const range of codeRanges.sort((a, b) => a.from - b.from)) {
    if (range.from > pos) out += processSegment(text.slice(pos, range.from));
    out += text.slice(range.from, range.to);
    pos = Math.max(pos, range.to);
  }
  if (pos < text.length) out += processSegment(text.slice(pos));
  return out;
}

export function stripEmbeds(text: string): string {
  const ranges: TextRange[] = []; const excluded: TextRange[] = [];
  const visit = (node: AstNode) => {
    if (['code', 'inlineCode', 'html'].includes(node.type)) { excluded.push({ from: start(node), to: end(node) }); return; }
    if (['image', 'imageReference'].includes(node.type)) { ranges.push({ from: start(node), to: end(node) }); return; }
    node.children?.forEach(visit);
  };
  visit(ast(text));
  for (const match of text.matchAll(/!\[\[[\s\S]*?\]\]/g)) if (!excluded.some(range => match.index >= range.from && match.index < range.to)) ranges.push({ from: match.index, to: match.index + match[0].length });
  ranges.sort((a, b) => a.from - b.from || b.to - a.to);
  const merged: TextRange[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.from < last.to) last.to = Math.max(last.to, range.to); else merged.push({ ...range });
  }
  let output = text;
  for (const range of merged.reverse()) output = output.slice(0, range.from) + output.slice(range.to);
  return output;
}

/** Keep readable labels and their formatting; navigation belongs to the source. */
export function stripTranslationLinks(text: string): string {
  const edits: (TextRange & { replacement: string })[] = [];
  const excluded: TextRange[] = [];
  const visit = (node: AstNode) => {
    if (['link', 'linkReference', 'definition', 'code', 'inlineCode', 'html', 'image', 'imageReference'].includes(node.type)) {
      const range = { from: start(node), to: end(node) };
      // GFM can synthesize autolinks without source positions. Their visible
      // URL stays plain text here; the reading postprocessor removes navigation.
      if (range.to <= range.from) return;
      excluded.push(range);
      if (['link', 'linkReference'].includes(node.type)) {
        if (node.children?.length) {
          const first = node.children[0]; const last = node.children.at(-1)!;
          if (first.position && last.position) edits.push({ ...range, replacement: text.slice(start(first), end(last)) });
        } else {
          // Empty link left behind after stripping a linked image/badge `[![...](img)](url)`.
          edits.push({ ...range, replacement: '' });
        }
      } else if (node.type === 'definition' || (node.type === 'html' && /^<\/?a(?:\s[^>]*|\s*)>$/i.test(text.slice(range.from, range.to)))) edits.push({ ...range, replacement: '' });
      return;
    }
    node.children?.forEach(visit);
  };
  visit(ast(text));
  const add = (from: number, to: number, replacement: string) => {
    if (excluded.some(range => from < range.to && to > range.from) || (from > 0 && /[!\\]/.test(text[from - 1]))) return;
    edits.push({ from, to, replacement }); excluded.push({ from, to });
  };
  for (const match of text.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
    const [target, ...alias] = match[1].split('|');
    add(match.index, match.index + match[0].length, alias.length ? alias.join('|') : target);
  }
  // A reference definition can live outside the translated structural block.
  for (const match of text.matchAll(/\[([^\]\n]+)\]\[[^\]\n]*\]/g)) add(match.index, match.index + match[0].length, match[1]);
  let output = text;
  for (const edit of edits.sort((a, b) => b.from - a.from)) output = output.slice(0, edit.from) + edit.replacement + output.slice(edit.to);
  return output;
}

/**
 * Validate structural and formatting integrity without rejecting natural target
 * language word-order changes (such as leading/trailing `text` leaf nodes
 * shifting around `strong`/`emphasis`/`link` nodes).
 */
export function validateStructure(original: string, translation: string) {
  if (/⟪RA\d+⟫/.test(translation)) throw new Error('译文包含未还原的占位符，未保存此块。');
  if (/<!--\s*\/?readacross:|\[!readacross\]/i.test(translation)) throw new Error('译文包含插件控制标记，未保存此块。');
  const shape = (node: AstNode): unknown => {
    const kids = (node.children ?? []).filter(child => child.type !== 'text').map(shape);
    const label = node.type === 'heading' ? `heading:${node.depth ?? 1}` : node.type;
    return kids.length ? [label, ...kids] : [label];
  };
  if (JSON.stringify(shape(ast(stripEmbeds(original)))) !== JSON.stringify(shape(ast(stripEmbeds(translation))))) {
    throw new Error('译文改变了 Markdown 结构，已保留原文并停止保存此块。');
  }
}

/**
 * Flatten inline Markdown syntax (links, bold/italic markers, escapes) into
 * clean readable prose while keeping block prefixes and inline code intact.
 * Used as the Tier-3 resilient fallback for small local translation models.
 */
export function flattenInlineForPlainTranslation(line: string): string {
  return stripTranslationLinks(stripEmbeds(line))
    .replace(/\\[\\`*_{}[\]()#+\-.!|>~]/g, match => match.slice(1))
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/__([^_\n]+?)__/g, '$1')
    .replace(/~~([^~\n]+?)~~/g, '$1')
    .replace(/(^|[^\w*])\*([^*\n]+?)\*(?=[^\w*]|$)/g, '$1$2')
    .replace(/(^|\s)_([^_\n]+?)_(?=\s|[.,;:!?)]|$)/g, '$1$2')
    .replace(/\^[a-zA-Z0-9-]+(?=\s*$)/g, '')
    .trim();
}

export function companionHeader(id: string, source: string, hash: string): string {
  return `<!-- readacross:attachment ${JSON.stringify({ version: 1, id, source, fingerprint: hash })} -->\n\n# 翻译阅读\n\n来源：[[${source}]]\n`;
}
export function parseCompanion(text: string): { version: number; id: string; source: string; fingerprint: string } | null {
  const first = text.split(/\r?\n/)[0];
  if (!first.startsWith('<!-- readacross:attachment ')) return null;
  try {
    const meta = parseComment<{ version: number; id: string; source: string; fingerprint: string }>(first, '<!-- readacross:attachment ');
    return meta.version === 1 && typeof meta.id === 'string' && typeof meta.source === 'string' && typeof meta.fingerprint === 'string' ? meta : null;
  } catch { return null; }
}
export function renameCompanionSource(text: string, before: string, after: string): string {
  const meta = parseCompanion(text); if (!meta || meta.source !== before) return text;
  const line = text.indexOf('\n');
  return companionHeader(meta.id, after, meta.fingerprint).split('\n')[0]
    + text.slice(line).split(`[[${before}]]`).join(`[[${after}]]`).split(`[[${before}#page=`).join(`[[${after}#page=`);
}
export function appendAttachmentBlock(text: string, block: SourceBlock): string {
  const source = parseCompanion(text)?.source;
  const page = block.locator.type === 'pdf' ? `\n\n## 第 ${block.locator.page} 页\n${source ? `\n[[${source}#page=${block.locator.page}|回查第 ${block.locator.page} 页]]\n` : ''}` : '\n';
  const marker = `${SOURCE}${JSON.stringify({ version: 1, id: block.id })} -->`;
  return text.trimEnd() + `${page}\n${marker}\n${block.text}\n${SOURCE_END}\n`;
}
