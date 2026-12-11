import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { fingerprint, sourceBlock } from './types';
import type { BlockMeta, SourceBlock, TranslationEntry } from './types';

interface AstNode {
  type: string;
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

export interface MarkdownGroup extends SourceBlock {
  from: number;
  sourceTo: number;
  to: number;
  entry?: TranslationEntry;
  translationFrom?: number;
}
export interface TextRange { from: number; to: number }
export interface ParsedMarkdown { groups: MarkdownGroup[]; unmanaged: TextRange[] }

/** Visible source prose only: saved translations, code and attachment paths
 * must not make a foreign-language note look like its translated version. */
export function sourceLanguageParagraphs(text: string, parsed = parseMarkdown(text)): string[] {
  return [
    ...parsed.groups.map(group => ({ from: group.from, text: group.text })),
    ...parsed.unmanaged.map(range => ({ from: range.from, text: text.slice(range.from, range.to) })),
  ].sort((a, b) => a.from - b.from).flatMap(block => protectMarkdown(block.text.replace(/(!?)\[\[([^\]\n]+)\]\]/g, (raw, embed: string, link: string) => embed ? raw : link.split('|').at(-1)!)).text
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
  const frontmatterEnd = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text)?.[0].length ?? 0;
  let heading = '';
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]; const raw = text.slice(start(node), end(node));
    if (start(node) < frontmatterEnd) continue;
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
      if (['paragraph', 'heading', 'list', 'blockquote', 'table'].includes(node.type) && hasProse(raw)) unmanaged.push({ from: start(node), to: end(node) });
    }
  }
  return { groups, unmanaged };
}

export function prepareMarkdownUpdate(text: string) {
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  if (parseCompanion(text)) return { text, changes };
  const { unmanaged } = parseMarkdown(text);
  for (const range of unmanaged) {
    const header = `${SOURCE}${JSON.stringify({ version: 1, id: crypto.randomUUID() })} -->`;
    // Anchor insertions before the preceding line break where possible. A
    // viewport at the original line start must map past its new metadata.
    const precedingBreak = range.from > 0 && text[range.from - 1] === '\n';
    const from = range.from - (precedingBreak ? 1 : 0);
    changes.push({ from, to: from, insert: precedingBreak ? `\n${header}` : `${header}\n` }, { from: range.to, to: range.to, insert: `\n${SOURCE_END}` });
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
export function translationMarkup(entry: TranslationEntry): string {
  const body = entry.translation.trim().split(/\r?\n/).map(line => `> ${line}`).join('\n');
  return `${TRANSLATION}${JSON.stringify(entry.meta)} -->\n> [!readacross]\n${body}\n\n${TRANSLATION_END}`;
}
export function makeEntry(block: SourceBlock, translation: string, language: string, model: string, configuration?: string): TranslationEntry {
  translation = stripTranslationLinks(translation);
  return { original: block.text, translation: translation.trim(), meta: { version: 1, id: block.id, sourceHash: block.sourceHash, generatedHash: fingerprint(translation.trim()), language, model, locator: block.locator, configuration, created: new Date().toISOString() } };
}
export function writeTranslation(text: string, block: SourceBlock, translated: string, language: string, model: string, forceHash?: string, configuration?: string): { text: string; result: 'saved' | 'stale' | 'manual'; previous?: string } {
  const group = parseMarkdown(text).groups.find(g => g.id === block.id);
  if (!group || group.sourceHash !== block.sourceHash) return { text, result: 'stale' };
  if (group.entry && isManual(group.entry) && fingerprint(group.entry.translation) !== forceHash) return { text, result: 'manual', previous: group.entry.translation };
  const markup = translationMarkup(makeEntry(block, translated, language, model, configuration));
  return { text: text.slice(0, group.sourceTo) + `\n\n${markup}` + text.slice(group.to), result: 'saved' };
}
export function translationRanges(text: string): TextRange[] {
  try { return parseMarkdown(text).groups.flatMap(g => g.translationFrom === undefined ? [] : [{ from: g.translationFrom, to: g.to }]); }
  catch { return []; } // Damaged markup stays visible so it can be repaired.
}
export function livePreviewRanges(text: string, hideTranslations: boolean): TextRange[] {
  try {
    const ranges: TextRange[] = [];
    if (parseCompanion(text)) ranges.push({ from: 0, to: text.indexOf('\n') + 1 });
    for (const group of parseMarkdown(text).groups) {
      ranges.push({ from: group.from, to: text.indexOf('\n', group.from) + 1 }, { from: group.sourceTo - SOURCE_END.length, to: group.sourceTo });
      if (group.translationFrom !== undefined) {
        if (hideTranslations) ranges.push({ from: group.translationFrom, to: group.to });
        else ranges.push({ from: group.translationFrom, to: text.indexOf('\n', group.translationFrom) + 1 }, { from: group.to - TRANSLATION_END.length, to: group.to });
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
    if (['code', 'inlineCode', 'html', 'definition', 'image', 'imageReference', 'break'].includes(node.type)) { add(start(node), end(node)); return; }
    // Container prefixes may start after quote markers, so a line-start regex
    // alone misses headings and list items nested inside blockquotes.
    if (['heading', 'listItem'].includes(node.type)) {
      const prefix = /^(?:#{1,6}[ \t]+|(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)/.exec(text.slice(start(node), end(node)));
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
    /\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\n])+\$/g,
    /\]\([^\n]*?\)/g, /\]\[[^\]\n]*\]/g, /\[\^[^\]\n]+\]/g,
    /\[![\w-]+\][+-]?/g, /https?:\/\/[^\s<>]+/g, /(?:^|\s)#[\p{L}\p{N}_/-]+/gu,
    /^[ \t]*(?:#{1,6}[ \t]+|(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|(?:>[ \t]*)+)/gm,
    /\^[a-zA-Z0-9-]+(?=\s*$)/gm, /\|/g,
    /^(?:[ \t]*---[ \t]*\r?\n)[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/g,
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
      if (['link', 'linkReference'].includes(node.type) && node.children?.length) {
        const first = node.children[0]; const last = node.children.at(-1)!;
        if (first.position && last.position) edits.push({ ...range, replacement: text.slice(start(first), end(last)) });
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
export function validateStructure(original: string, translation: string) {
  const shape = (node: AstNode): unknown => [node.type, ...(node.children?.map(shape) ?? [])];
  if (JSON.stringify(shape(ast(stripEmbeds(original)))) !== JSON.stringify(shape(ast(stripEmbeds(translation))))) throw new Error('译文改变了 Markdown 结构，已保留原文并停止保存此块。');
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
