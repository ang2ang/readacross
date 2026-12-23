import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
const m = await import(pathToFileURL(process.env.READACROSS_TEST_MODULE).href);
const settings = () => ({ ...m.DEFAULT_SETTINGS, model: 'test', tokenizer: 'estimate' });
const task = () => ({ id: 'task', path: 'note.md', status: 'running', total: 0, saved: 0, failed: 0, errors: [] });
const prepared = text => m.prepareMarkdown(text);
const first = text => m.parseMarkdown(text).groups[0];
const chineseNote = '这是一篇记录阅读心得的中文笔记。我们希望在阅读时保持安静的界面，不需要翻译已经熟悉的内容。笔记包含自己的思考，也记录了今天学习到的新知识。';
const traditionalNote = '這是一篇記錄閱讀心得的中文筆記。我們希望在閱讀時保持安靜的介面，不需要翻譯已經熟悉的內容。筆記包含自己的思考，也記錄了今天學習到的新知識。';
const englishNote = 'This note records what I learned while reading today. The interface should stay quiet when the document is already written in the language I understand. I want to keep my notes and read without unnecessary distractions.';
const frenchNote = 'Cette note rassemble mes réflexions après la lecture. Je souhaite lire tranquillement dans une interface simple, sans traduction lorsque le texte est déjà rédigé dans ma langue. Les idées importantes restent dans mon carnet.';
const settled = async analysis => { const deadline = Date.now() + 3000; while (analysis.pending && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15)); assert.equal(analysis.pending, false); };

test('language detection reads original prose and excludes metadata, code, math, URLs, embeds and saved translations', () => {
  const source = '---\ntitle: ' + englishNote + '\n---\n\n' + chineseNote + '\n\n```text\n' + englishNote + '\n```\n\n![[Foreign attachment.pdf]]\n\n$' + englishNote + '$';
  const paragraphs = m.sourceLanguageParagraphs(source);
  assert.equal(paragraphs.join('\n'), chineseNote);
  let doc = prepared(englishNote); doc = m.writeTranslation(doc, first(doc), chineseNote, '简体中文', 'test').text;
  const original = m.sourceLanguageParagraphs(doc).join('\n');
  assert.equal(original, englishNote); assert.ok(!original.includes(chineseNote));
  assert.equal(m.sourceLanguageParagraphs('[中文链接](https://example.com/foreign) `English code` ![Foreign image](image.png)')[0], '中文链接');
  assert.equal(m.sourceLanguageParagraphs('链接 [[Target|中文别名]]')[0], '链接 中文别名');
});
test('matching note language is local, conservative and distinguishes Chinese variants', async () => {
  const match = (text, target) => m.matchesTargetLanguage(m.sourceLanguageParagraphs(text), target);
  assert.equal(await match(chineseNote, '简体中文'), true);
  assert.equal(await match(traditionalNote, '繁體中文'), true);
  assert.equal(await match(chineseNote, '繁體中文'), false);
  assert.equal(await match(traditionalNote, '简体中文'), false);
  assert.equal(await match(chineseNote + traditionalNote, '简体中文'), false);
  assert.equal(await match(englishNote, 'English'), true);
  assert.equal(await match(frenchNote, 'Français'), true);
  assert.equal(await match(englishNote, 'Français'), false);
  assert.equal(await match(chineseNote.replace('阅读心得', 'Obsidian 阅读心得').replace('学习', 'OpenAI API 学习'), 'zh-CN'), true);
  for (const text of ['你好。', '12345 ![[image.png]]', '# A short title']) assert.equal(await match(text, '简体中文'), false);
  assert.equal(await match(chineseNote, '自定义语言'), false);
});
test('language detection preserves entry points for mixed and late foreign paragraphs', async () => {
  const match = (text, target) => m.matchesTargetLanguage(m.sourceLanguageParagraphs(text), target);
  assert.equal(await match(chineseNote + '\n\n' + englishNote, '简体中文'), false);
  assert.equal(await match(englishNote + '\n\n' + frenchNote, 'English'), false);
  assert.equal(await match(englishNote.repeat(3) + ' Je souhaite lire tranquillement dans une interface simple, sans traduction lorsque le texte est déjà rédigé dans ma langue.', 'English'), false);
  assert.equal(await match(englishNote + '\n\n' + chineseNote, 'English'), false);
  assert.equal(await match((chineseNote + '\n\n').repeat(100) + englishNote, '简体中文'), false);
  assert.equal(await m.matchesTargetLanguage([chineseNote], '简体中文', () => false), false);
});
test('note language cache reuses unchanged results, follows edits and target changes, and drops closed notes', async () => {
  let changes = 0; const cache = new m.NoteLanguageCache(() => { changes++; });
  try {
    const first = cache.get('note.md', chineseNote, '简体中文'); await settled(first); assert.equal(first.matchesTarget, true);
    assert.equal(cache.get('note.md', chineseNote, '简体中文'), first); assert.equal(changes, 1);
    const edit = cache.get('note.md', chineseNote + '\n\n' + englishNote, '简体中文');
    assert.equal(edit.matchesTarget, true, 'keep the last settled state while typing to avoid flashing');
    await settled(edit); assert.equal(edit.matchesTarget, false);
    const otherTarget = cache.get('note.md', englishNote, 'English'); await settled(otherTarget); assert.equal(otherTarget.matchesTarget, true);
    const switched = cache.get('note.md', englishNote, '简体中文'); assert.equal(switched.matchesTarget, false); await settled(switched);
    const stale = cache.get('note.md', chineseNote, '简体中文');
    const latest = cache.get('note.md', englishNote, '简体中文'); await settled(latest); assert.equal(latest.matchesTarget, false);
    assert.notEqual(cache.get('note.md', englishNote, '简体中文'), stale);
    const before = changes; cache.get('closed.md', chineseNote, '简体中文'); cache.retain(new Set(['note.md']));
    await new Promise(resolve => setTimeout(resolve, 210)); assert.equal(changes, before);
  } finally { cache.clear(); }
});
test('existing translations and damaged markers never become automatically hidden', () => {
  const cache = new m.NoteLanguageCache(() => {});
  try {
    const source = prepared(chineseNote); const doc = m.writeTranslation(source, first(source), 'Saved translation.', 'English', 'test').text;
    const saved = cache.get('saved.md', doc, '简体中文'); assert.equal(saved.completed, 1); assert.equal(saved.matchesTarget, false); assert.equal(saved.pending, false);
    const damaged = cache.get('broken.md', doc.replace('<!-- /readacross:source -->', ''), '简体中文'); assert.equal(damaged.damaged, true); assert.equal(damaged.matchesTarget, false);
  } finally { cache.clear(); }
});

test('frontmatter, code, formulas and attachment-only blocks are not wrapped', () => {
  const input = '---\ntitle: Never Translate\n---\n\n# Hello\n\nText with [[Internal]] and `code`.\n\n![[image.png]]\n\n```js\nconst x = 1;\n```\n\n$$x+y$$\n';
  const output = prepared(input);
  const parsed = m.parseMarkdown(output);
  assert.equal(parsed.groups.length, 2);
  assert.ok(output.startsWith('---\ntitle: Never Translate\n---'));
  assert.ok(output.includes('![[image.png]]\n\n```js\nconst x = 1;\n```'));
  assert.equal(prepared(output), output);
});
test('nested lists, GFM tables and quotes stay whole and originals round trip', () => {
  const values = ['- First\n  - Nested\n- Second', '| Name | Value |\n| --- | --- |\n| Hello | 12 |', '> [!note]\n> Hello\n>\n> Next'];
  for (const value of values) { const doc = prepared(value); assert.equal(m.parseMarkdown(doc).groups.length, 1); assert.equal(first(doc).text, value); }
});
test('translation insertion is idempotent and protects stale and manual edits', () => {
  let doc = prepared('Hello world.'); const block = first(doc);
  doc = m.writeTranslation(doc, block, '你好世界。', 'zh', 'model').text;
  assert.equal(first(doc).entry.translation, '你好世界。');
  assert.equal(m.needsTranslation(first(doc), 'zh', 'model'), false);
  const again = m.writeTranslation(doc, block, '你好世界。', 'zh', 'model').text;
  assert.equal(m.parseMarkdown(again).groups.length, 1);
  assert.equal((again.match(/\[!readacross\]/g) || []).length, 1);
  const edited = doc.replace('> 你好世界。', '> 人工修订。');
  assert.equal(m.writeTranslation(edited, block, '新的译文', 'zh', 'model').result, 'manual');
  assert.equal(m.writeTranslation(edited, block, '新的译文', 'zh', 'model', m.fingerprint('人工修订。')).result, 'saved');
  assert.equal(m.writeTranslation(doc.replace('Hello world.', 'Changed source.'), block, '新译文', 'zh', 'model').result, 'stale');
});
test('source edits keep stable IDs; generated text is never selected as source', () => {
  let doc = prepared('First paragraph.\n\nSecond paragraph.');
  const id = first(doc).id;
  doc = m.writeTranslation(doc, first(doc), '第一段。', 'zh', 'model').text;
  doc = doc.replace('First paragraph.', 'Edited first paragraph.');
  const parsed = m.parseMarkdown(prepared(doc));
  assert.equal(parsed.groups.length, 2); assert.equal(parsed.groups[0].id, id);
  assert.equal(m.needsTranslation(parsed.groups[0], 'zh', 'model'), true);
});
test('configuration changes invalidate reuse without storing raw prompts', () => {
  const a = settings(); const b = { ...a, promptStyle: 'Academic' };
  let doc = prepared('Hello.');
  doc = m.writeTranslation(doc, first(doc), '你好。', a.targetLanguage, a.model, undefined, m.configurationKey(a)).text;
  assert.equal(m.needsTranslation(first(doc), a.targetLanguage, a.model, m.configurationKey(a)), false);
  assert.equal(m.needsTranslation(first(doc), b.targetLanguage, b.model, m.configurationKey(b)), true);
});
test('damaged markers and duplicate IDs stop writes instead of guessing', () => {
  const doc = prepared('Hello.');
  assert.throws(() => m.parseMarkdown(doc.replace('<!-- /readacross:source -->', '')));
  assert.throws(() => m.parseMarkdown(doc + '\n\n' + doc));
  assert.deepEqual(m.translationRanges(doc.replace('<!-- /readacross:source -->', '')), []);
});
test('source marker examples inside code fences are not interpreted', () => {
  const text = '```md\n<!-- readacross:source {"version":1,"id":"example"} -->\nHello\n<!-- /readacross:source -->\n```';
  assert.equal(prepared(text), text);
});
test('Live Preview hides metadata independently of translation visibility', () => {
  let doc=prepared('Original paragraph.');doc=m.writeTranslation(doc,first(doc),'译文内容。','zh','model').text;
  const render=hidden=>{let value=doc;for(const range of [...m.livePreviewRanges(doc,hidden)].reverse())value=value.slice(0,range.from)+value.slice(range.to);return value;};
  assert.ok(!render(false).includes('readacross:'));assert.ok(render(false).includes('译文内容。'));assert.ok(render(false).includes('Original paragraph.'));
  assert.ok(!render(true).includes('译文内容。'));assert.ok(render(true).includes('Original paragraph.'));assert.ok(doc.includes('readacross:source'));
});
test('visibility changes do not emit selection changes for the hidden reader editor', () => {
  let doc=prepared('Original paragraph.');doc=m.writeTranslation(doc,first(doc),'译文内容。','zh','model').text;
  const offset=doc.indexOf('译文内容');let state=m.EditorState.create({doc,selection:{anchor:offset},extensions:[m.editorInfoField,m.editorLivePreviewField]});let transaction;
  const editor={get state(){return state;},dispatch(spec){transaction=state.update(spec);state=transaction.state;}};
  m.refreshEditor(editor,true,false);assert.equal(transaction.selection,undefined);assert.equal(state.selection.main.anchor,offset);
});
test('Live Preview only moves a hidden cursor and preserves the primary selection', () => {
  let doc=prepared('Original paragraph.');doc=m.writeTranslation(doc,first(doc),'译文内容。','zh','model').text;
  const source=doc.indexOf('Original')+2;const translated=doc.indexOf('译文内容');
  let state=m.EditorState.create({doc,selection:m.EditorSelection.create([m.EditorSelection.cursor(source),m.EditorSelection.cursor(translated)],1),extensions:[m.EditorState.allowMultipleSelections.of(true),m.editorInfoField,m.editorLivePreviewField]});let transaction;
  const editor={get state(){return state;},dispatch(spec){transaction=state.update(spec);state=transaction.state;}};
  m.refreshEditor(editor,true);assert.equal(state.selection.mainIndex,1);assert.equal(state.selection.ranges[0].anchor,source);assert.ok(state.selection.main.anchor<first(doc).translationFrom);
  m.refreshEditor(editor,true);assert.equal(transaction.selection,undefined);
});
test('background writes map the viewport and selections without following an off-screen cursor', () => {
  const original = 'Cursor stays here.\n\nVisible paragraph.\n\nTail.';
  let state = m.EditorState.create({ doc: original, selection: { anchor: 2 } }); let transaction;
  const viewport = original.indexOf('Visible paragraph.') + 3;
  const snapshot = m.StateEffect.define({ map: (value, changes) => changes.mapPos(value) });
  const editor = { get state() { return state; }, scrollSnapshot() { return snapshot.of(viewport); }, dispatch(spec) { transaction = state.update(spec); state = transaction.state; } };
  const next = original.replace('Cursor stays here.', 'Cursor stays here.\n\nNew translation.');
  m.updateEditor(editor, next);
  assert.equal(transaction.scrollIntoView, false); assert.equal(state.selection.main.anchor, 2);
  assert.equal(transaction.effects[0].value, next.indexOf('Visible paragraph.') + 3);
  assert.equal(state.doc.toString(), next);
});
test('preparing a long note only inserts metadata and retains each original cursor and viewport anchor', () => {
  const original = Array.from({ length: 50 }, (_, i) => `Original paragraph ${i}.`).join('\n\n');
  const update = m.prepareMarkdownUpdate(original);
  const selections = [original.indexOf('Original paragraph 0.') + 3, original.indexOf('Original paragraph 30.') + 6];
  let state = m.EditorState.create({ doc: original, selection: m.EditorSelection.create(selections.map(value => m.EditorSelection.cursor(value)), 1), extensions: [m.EditorState.allowMultipleSelections.of(true)] });
  const viewport = original.indexOf('Original paragraph 25.'); const snapshot = m.StateEffect.define({ map: (value, changes) => changes.mapPos(value) }); let transaction;
  const editor = { get state() { return state; }, scrollSnapshot() { return snapshot.of(viewport); }, dispatch(spec) { transaction = state.update(spec); state = transaction.state; } };
  m.updateEditor(editor, update.text, update.changes);
  assert.equal(state.doc.toString(), update.text); assert.equal(state.selection.mainIndex, 1); assert.equal(transaction.scrollIntoView, false);
  for (let i = 0; i < selections.length; i++) assert.equal(state.doc.sliceString(state.selection.ranges[i].anchor, state.selection.ranges[i].anchor + 12), original.slice(selections[i], selections[i] + 12));
  assert.equal(transaction.effects[0].value, update.text.indexOf('Original paragraph 25.'));
  assert.equal(m.parseMarkdown(update.text).groups.length, 50);
  const again = m.prepareMarkdownUpdate(update.text); assert.equal(again.text, update.text); assert.deepEqual(again.changes, []);
});
test('translation insertion keeps the following source marker outside the edit range', () => {
  const original = prepared('First paragraph.\n\nVisible paragraph.'); const groups = m.parseMarkdown(original).groups;
  const after = m.writeTranslation(original, groups[0], '第一段译文。', 'zh', 'test').text;
  let state = m.EditorState.create({ doc: original }); let transaction;
  const snapshot = m.StateEffect.define({ map: (value, changes) => changes.mapPos(value) });
  const editor = { get state() { return state; }, scrollSnapshot() { return snapshot.of(groups[1].from); }, dispatch(spec) { transaction = state.update(spec); state = transaction.state; } };
  m.updateEditor(editor, after);
  assert.equal(transaction.effects[0].value, m.parseMarkdown(after).groups[1].from);
});
test('reader source lines map through preparation and translations with fractional offsets intact', () => {
  const before = 'First paragraph.\n\nVisible paragraph.\n\nTail.';
  const update = m.prepareMarkdownUpdate(before); const changes = m.documentChanges(before, update.text, update.changes);
  const line = m.mapReadingLine(before, update.text, 2.25, changes);
  assert.equal(line, update.text.slice(0, update.text.indexOf('Visible paragraph.')).split('\n').length - 1 + 0.25);
  const group = m.parseMarkdown(update.text).groups[0]; const after = m.writeTranslation(update.text, group, '第一段。', 'zh', 'test').text;
  assert.equal(m.mapReadingLine(update.text, after, line, m.documentChanges(update.text, after)), after.slice(0, after.indexOf('Visible paragraph.')).split('\n').length - 1 + 0.25);
});
test('reader restoration waits for native content, yields to user scroll and cleans up observers', () => {
  const previous = globalThis.MutationObserver; const observers = []; const listeners = new Map(); const frames = new Map(); let nextFrame = 0;
  globalThis.MutationObserver = class { constructor(callback) { this.callback = callback; this.connected = true; observers.push(this); } observe() {} disconnect() { this.connected = false; } };
  const scroller = { isConnected: true, querySelectorAll: () => [], ownerDocument: { defaultView: { requestAnimationFrame(callback) { frames.set(++nextFrame, callback); return nextFrame; }, cancelAnimationFrame(id) { frames.delete(id); } } } };
  let text = 'before'; let line = 4.25; let applies = 0;
  const view = { file: { path: 'note.md' }, getMode: () => 'preview', containerEl: { isShown: () => true, querySelector: () => scroller, addEventListener(name, callback) { listeners.set(name, callback); }, removeEventListener(name) { listeners.delete(name); } }, previewMode: { get: () => text, getScroll: () => line, applyScroll(value) { applies++; line = value; } } };
  const flush = () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback()); };
  const positions = new m.ReadingPositions();
  try {
    assert.equal(positions.capture(view, text).line, 4.25); positions.restore(view, 'after', 14.25); flush(); assert.equal(applies, 0);
    text = 'after'; line = NaN; observers.at(-1).callback(); flush(); assert.equal(line, 14.25); assert.equal(applies, 1, 'native sections can temporarily report an invalid scroll line');
    line = 0; assert.equal(positions.capture(view, 'after').line, 14.25, 'pending renders retain the mapped source line');
    listeners.get('wheel')(); line = 20.5;
    assert.equal(positions.capture(view, 'after').line, 20.5, 'user scroll replaces the old reading position');
    assert.equal(listeners.size, 0); assert.equal(observers.at(-1).connected, false);
    positions.restore(view, 'later', 30); positions.clear(); flush();
    assert.equal(applies, 1); assert.equal(frames.size, 0); assert.equal(listeners.size, 0); assert.ok(observers.every(observer => !observer.connected));
  } finally { positions.clear(); globalThis.MutationObserver = previous; }
});
test('reader keeps the visible source block stable through intermediate asynchronous renders', () => {
  const previous = globalThis.MutationObserver; const frames = []; let observer; let scrollTop = 2000; let blockTop = 8;
  globalThis.MutationObserver = class { constructor(callback) { observer = callback; } observe() {} disconnect() {} };
  const block = { isConnected: true, textContent: 'Visible source.', querySelector: () => null, getBoundingClientRect: () => ({ top: 100 + blockTop, bottom: 200 + blockTop }) };
  const scroller = { isConnected: true, querySelectorAll: () => [block], getBoundingClientRect: () => ({ top: 100 }), get scrollTop() { return scrollTop; }, set scrollTop(value) { blockTop -= value - scrollTop; scrollTop = value; }, ownerDocument: { defaultView: { requestAnimationFrame(callback) { frames.push(callback); return frames.length; }, cancelAnimationFrame() {} } } };
  const view = { file: { path: 'note.md' }, getMode: () => 'preview', containerEl: { isShown: () => true, querySelector: () => scroller, addEventListener() {}, removeEventListener() {} }, previewMode: { get: () => 'intermediate version', getScroll: () => 10, applyScroll() { throw Error('A visible source block must use its pixel anchor'); } } };
  const positions = new m.ReadingPositions();
  try {
    const anchor = positions.capture(view, 'before'); positions.restore(view, 'latest version', 30, anchor.block);
    blockTop += 224; observer(); while (frames.length) frames.shift()();
    assert.equal(blockTop, 8); assert.equal(scrollTop, 2224);
  } finally { positions.clear(); globalThis.MutationObserver = previous; }
});
test('reader retries positioning across unmeasured native frames without another DOM mutation', () => {
  const previous = globalThis.MutationObserver; const frames = new Map(); let nextFrame = 0; let measured = false; let line = NaN; let applies = 0;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  const scroller = { isConnected: true, querySelectorAll: () => [], ownerDocument: { defaultView: { requestAnimationFrame(callback) { frames.set(++nextFrame, callback); return nextFrame; }, cancelAnimationFrame(id) { frames.delete(id); } } } };
  const view = { file: { path: 'note.md' }, getMode: () => 'preview', containerEl: { querySelector: () => scroller, addEventListener() {}, removeEventListener() {} }, previewMode: { get: () => 'after', getScroll: () => line, applyScroll(value) { applies++; if (measured) line = value; } } };
  const flush = () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback()); };
  const positions = new m.ReadingPositions();
  try {
    positions.restore(view, 'after', 73); flush(); assert.ok(Number.isNaN(line)); assert.equal(frames.size, 1);
    measured = true; flush(); assert.equal(line, 73); assert.ok(applies >= 3);
    positions.clear(); assert.equal(frames.size, 0);
  } finally { positions.clear(); globalThis.MutationObserver = previous; }
});
test('protected syntax restores exactly; missing or duplicated markers fail', () => {
  const input = '# Hello [site](https://example.com) [[Note]]\n\n- [ ] Read `x` and $a+b$, #tag.\n\n![[image.png]]';
  const p = m.protectMarkdown(input);
  assert.equal(p.restore(p.text), input);
  assert.ok(!p.text.includes('example.com')); assert.ok(!p.text.includes('image.png'));
  assert.throws(() => p.restore(p.text.replace(/⟪RA\d+⟫/, '')));
  assert.throws(() => p.restore(p.text + '⟪RA0⟫'));
});
test('inline embeds stay only in the original, and emphasis/link structure is protected', async () => {
  const input = '**Hello** with [site](https://example.com) ![[diagram.png]] and `![[literal]]`.';
  const p = m.protectMarkdown(input);
  assert.ok(!p.text.includes('**'));
  assert.equal(m.stripEmbeds(input), '**Hello** with [site](https://example.com)  and `![[literal]]`.');
  const runner = new m.TranslationRunner(settings(), { async request(text) { return text.replace('Hello', '你好'); } }, { async save() { return true; } }, task(), () => {});
  const translated = await runner.translate(m.sourceBlock(input, { type: 'markdown' }));
  assert.ok(!translated.includes('![[diagram.png]]')); assert.ok(translated.includes('`![[literal]]`'));
  assert.ok(translated.includes('with site')); assert.ok(!translated.includes('https://example.com'));
  assert.throws(() => m.validateStructure('**Hello**', 'Hello'));
});
test('translation links keep labels and formatting without changing code or embeds', () => {
  const input = '[**网站**](https://example.com "Title") [[Note|别名]] [[Other#Heading]] [引用][outside] [空引用][] <a href="https://x.com">网页</a>\n\n[ref]: https://example.com\n\n`[代码](https://code.com)` ![图](image.png) ![[photo.png|200]]';
  const output = m.stripTranslationLinks(input);
  assert.ok(output.startsWith('**网站** 别名 Other#Heading 引用 空引用 网页'));
  assert.ok(!output.includes('https://example.com')); assert.ok(!output.includes('href='));
  assert.ok(output.includes('`[代码](https://code.com)` ![图](image.png) ![[photo.png|200]]'));
  assert.equal(m.stripTranslationLinks(output), output);
});
test('saved translations omit link syntax and fingerprint the displayed text', () => {
  const source = 'Read [**the guide**](https://example.com) and [[Note|the note]].';
  const doc = prepared(source); const block = first(doc);
  const result = m.writeTranslation(doc, block, '阅读[**指南**](https://example.com)和[[Note|笔记]]。', 'zh', 'model');
  const group = first(result.text);
  assert.equal(group.text, source); assert.equal(group.entry.translation, '阅读**指南**和笔记。');
  assert.equal(m.isManual(group.entry), false);
  const again = m.writeTranslation(result.text, block, '阅读[**指南**](https://example.com)和[[Note|笔记]]。', 'zh', 'model');
  assert.equal(again.result, 'saved'); assert.equal(first(again.text).entry.translation, group.entry.translation);
  assert.equal(m.parseMarkdown(again.text).groups.length, 1);
});
test('token splitting preserves Unicode, placeholders and exact source concatenation', () => {
  const input = '中文😀段落 '.repeat(70) + '⟪RA20⟫' + '\nSentence. '.repeat(50);
  const count = text => new TextEncoder().encode(text).length;
  const parts = m.splitAtBudget(input, 128, count);
  assert.ok(parts.length > 1); assert.equal(parts.join(''), input);
  assert.ok(parts.every(part => count(part) <= 128));
  assert.ok(parts.every(part => !/\uFFFD/.test(part)));
  assert.equal(parts.filter(part => part.includes('⟪RA20⟫')).length, 1);
});
test('syntax-only fragments of a long block do not call the model', async () => {
  const input = 'Hello. ' + Array.from({ length: 50 }, (_, i) => '`code' + i + '`').join(' ');
  const requests = [];
  const runner = new m.TranslationRunner({ ...settings(), outputTokens: 256 }, { async request(text) { requests.push(text); assert.match(text.replace(/⟪RA\d+⟫/g, ''), /\p{L}/u); return text; } }, { async save() { return true; } }, task(), () => {});
  assert.equal(await runner.translate(m.sourceBlock(input, { type: 'markdown' })), input); assert.equal(requests.length, 1);
});
test('missing markers fall back to bounded text batches and retain formatting locally', async () => {
  const input = Array.from({ length: 13 }, (_, i) => `- Read [sample ${i}](https://example.com/${i}) with **bold text** and \`code\`.`).join('\n');
  let legacy = 0; let batches = 0; const requests = [];
  const runner = new m.TranslationRunner(settings(), { async request(text, system) {
    requests.push(text);
    if (system.startsWith('Translate each JSON')) {
      batches++; assert.ok(!text.includes('⟪RA')); const entries = Object.entries(JSON.parse(text)).reverse().map(([key, value]) => [key, value.replace(/Read/g, '阅读').replace(/sample/g, '示例').replace(/bold text/g, '粗体')]);
      return '```json\n' + JSON.stringify(Object.fromEntries(entries)) + '\n```';
    }
    legacy++; return text.replace(/⟪RA\d+⟫/g, '');
  } }, { async save() { return true; } }, task(), () => {});
  const translated = await runner.translate(m.sourceBlock(input, { type: 'markdown' }));
  assert.equal(legacy, 1); assert.ok(batches > 0 && batches <= 8); assert.ok(requests.every(text => !text.includes('https://example.com')));
  assert.equal((translated.match(/`code`/g) || []).length, 13); assert.equal((translated.match(/\*\*粗体\*\*/g) || []).length, 13); assert.ok(!translated.includes('⟪RA')); assert.ok(!translated.includes('](http'));
  m.validateStructure(m.stripTranslationLinks(input), translated);
});
test('malformed text batches recover per fragment; auth errors do not launch repair requests', async () => {
  const input = 'Read [the guide](https://example.com) with `code`.'; let calls = 0;
  const transport = { async request(text, system) { calls++; if (system.startsWith('Translate each JSON')) return '{"missing":"bad"}'; return text.includes('⟪RA') ? text.replace(/⟪RA\d+⟫/g, '') : text.replace(/Read/g, '阅读').replace(/the guide/g, '指南'); } };
  const runner = new m.TranslationRunner(settings(), transport, { async save() { return true; } }, task(), () => {});
  const translated = await runner.translate(m.sourceBlock(input, { type: 'markdown' }));
  assert.ok(translated.includes('阅读') && translated.includes('指南') && translated.includes('`code`')); assert.ok(calls < 20);
  let authCalls = 0;
  const auth = new m.TranslationRunner(settings(), { async request(text) { authCalls++; if (authCalls === 1) return text.replace(/⟪RA\d+⟫/g, ''); throw new m.TranslationError('Invalid key', 'auth'); } }, { async save() { assert.fail('must not save'); } }, task(), () => {});
  assert.equal((await auth.run([m.sourceBlock(input, { type: 'markdown' })])).failed, 1); assert.equal(authCalls, 2);
});
test('hard breaks and complete nested quote, heading and task prefixes are protected', () => {
  const source = '> > # Reading\n> > - [ ] First line.  \n> >   Second line.\\\n> >   Third line.\n> >\n> > Last paragraph.';
  const protectedText = m.protectMarkdown(source);
  assert.equal(protectedText.restore(protectedText.text), source);
  assert.ok(!protectedText.text.includes('>'));
  assert.ok(!protectedText.text.includes('# Reading'));
  assert.ok(!protectedText.text.includes('- [ ]'));
  const restored = protectedText.restore(protectedText.text.replace(/First line/g, '第一行').replace(/Second line/g, '第二行'));
  m.validateStructure(source, restored);
  assert.ok(restored.includes('第一行.  \n'));
  assert.ok(restored.includes('第二行.\\\n'));
});
test('whitespace-normalizing model responses recover hard breaks and deeply nested quoted paragraphs', async () => {
  const inputs = [
    'First reading line.  \nSecond reading line.  \nThird reading line.',
    Array.from({ length: 11 }, (_, level) => '> '.repeat(level + 1) + `Reply ${level} with **bold** and [a guide](https://example.com).\n` + '> '.repeat(level + 1) + '\n' + '> '.repeat(level + 1) + 'Next paragraph.').join('\n'),
    '> > # Reading\n> > - [ ] First line.  \n> >   Second line.\n> > - Second item.',
  ];
  for (const source of inputs) {
    let batches = 0;
    const normalize = text => text.replace(/⟪RA\d+⟫/g, '').replace(/\s*\n\s*/g, ' ').replace(/>/g, '').replace(/First|Second|Third|reading|line|Reply|with|bold|Next paragraph|a guide/g, '译文');
    const runner = new m.TranslationRunner(settings(), { async request(text, system) {
      if (system.startsWith('Translate each JSON')) {
        batches++; const values = JSON.parse(text);
        assert.ok(Object.values(values).every(value => !/[\r\n]/.test(value)), 'only inline text reaches the repair model');
        return JSON.stringify(Object.fromEntries(Object.entries(values).map(([key, value]) => [key, normalize(value)])));
      }
      return normalize(text);
    } }, { async save() { return true; } }, task(), () => {});
    const translated = await runner.translate(m.sourceBlock(source, { type: 'markdown' }));
    assert.ok(batches > 0); assert.ok(translated.includes('译文'));
    m.validateStructure(m.stripTranslationLinks(source), translated);
    assert.equal((translated.match(/ {2}\n/g) || []).length, (source.match(/ {2}\n/g) || []).length);
  }
});
test('block failures carry stable IDs and can queue one retry while the rest of the note runs', async () => {
  const blocks = ['One fails.', 'Second succeeds.', 'Third succeeds.'].map(text => m.sourceBlock(text, { type: 'markdown' }));
  const calls = new Map(); const events = []; const saved = [];
  let runner; let retries = 0;
  runner = new m.TranslationRunner(settings(), { async request(text) { const count = (calls.get(text) || 0) + 1; calls.set(text, count); if (text === blocks[0].text && count === 1) throw new m.TranslationError('Temporary malformed response', 'invalid'); await new Promise(resolve => setImmediate(resolve)); return text; } }, { async save(block) { saved.push(block.id); return true; } }, task(), () => {}, undefined, undefined, event => {
    events.push({ id: event.block.id, hash: event.block.sourceHash, status: event.status });
    if (event.status === 'failed') { assert.equal(runner.retry(event.block), true); assert.equal(runner.retry(event.block), false); retries++; }
  });
  const result = await runner.run(blocks);
  assert.equal(result.status, 'complete'); assert.equal(result.saved, 3); assert.equal(result.failed, 0); assert.deepEqual(result.errors, []); assert.equal(retries, 1);
  assert.equal(calls.get(blocks[0].text), 2); assert.equal(calls.get(blocks[1].text), 1); assert.equal(calls.get(blocks[2].text), 1); assert.equal(new Set(saved).size, 3);
  assert.deepEqual(events.filter(event => event.id === blocks[0].id).map(event => event.status), ['queued', 'running', 'failed', 'queued', 'running', 'saved']); assert.ok(events.every(event => event.hash));
});
test('Live Preview puts the retry widget after only the failed source block', () => {
  const doc = prepared('First paragraph.\n\nSecond paragraph.'); const groups = m.parseMarkdown(doc).groups;
  const errors = { [groups[1].id]: { sourceHash: groups[1].sourceHash, message: 'Failed' } };
  const field = m.livePreviewExtension(() => true, () => errors, () => {});
  const state = m.EditorState.create({ doc, extensions: [m.editorInfoField, m.editorLivePreviewField, field] }); const widgets = [];
  state.field(field).between(0, doc.length, (from, to, decoration) => { if (decoration.spec.widget) widgets.push(from); });
  assert.deepEqual(widgets, [groups[1].sourceTo]);
  const source = m.EditorState.create({ doc, extensions: [m.editorInfoField, field] }); assert.equal(source.field(field).size, 0);
  assert.match(m.currentFailure(errors, groups[1].id, 'edited').message, /原文已修改/); assert.equal(m.currentFailure(errors, groups[0].id, groups[0].sourceHash), undefined);
});
test('token accounting reserves instructions, output and safety margin', () => {
  const s = settings(); const counter = m.tokenCounter(s); const system = m.systemPrompt(s, 'Heading');
  assert.equal(counter.estimated, true);
  assert.ok(m.inputBudget(s, system, counter) + counter.count(system) + s.outputTokens < s.contextTokens * 0.8);
  assert.throws(() => m.splitAtBudget('hello', 1, text => text.length));
  assert.equal(m.tokenCounter({ model: 'gpt-4o', tokenizer: 'auto' }).estimated, false);
});
test('large documents tokenize bounded prefixes and prefer complete rows', () => {
  const text='a'.repeat(100000);let measured=0;
  const parts=m.splitAtBudget(text,128,value=>{measured+=value.length;return value.length;});
  assert.equal(parts.join(''),text);assert.ok(measured<text.length*25);
  const rows=Array.from({length:100},(_,i)=>`Table row ${i} has some text.\n`).join('');
  const batches=m.splitAtBudget(rows,128,value=>value.length);
  assert.ok(batches.slice(0,-1).every(value=>value.endsWith('\n')));
  assert.ok(m.protectMarkdown('- First item.\n- Second item.').text.includes('\n'));
});
test('oversized paragraphs, lists and tables are split within budget and reassembled intact', async () => {
  const values=['Long paragraph sentence. '.repeat(250),Array.from({length:180},(_,i)=>`- List item ${i} with original text.`).join('\n'),'| Name | Value |\n| --- | --- |\n'+Array.from({length:180},(_,i)=>`| Row ${i} | Long table cell ${i} |`).join('\n')];
  const s={...settings(),contextTokens:4096,outputTokens:512};const counter=m.tokenCounter(s);
  for(const value of values){let calls=0;const runner=new m.TranslationRunner(s,{async request(text,system){calls++;assert.ok(counter.count(text)<=Math.min(m.inputBudget(s,system,counter),s.outputTokens/2));return text;}},{async save(){return true;}},task(),()=>{});
    assert.equal(await runner.translate(m.sourceBlock(value,{type:'markdown'})),value);assert.ok(calls>1);
  }
});
test('context and truncated responses are split; only a complete block is saved', async () => {
  for (const kind of ['context', 'truncated']) {
    let requests = 0; const saved = [];
    const transport = { async request(text) { requests++; if (text.length > 150) throw new m.TranslationError('too large', kind); return text; } };
    const runner = new m.TranslationRunner(settings(), transport, { async save(block, text) { saved.push(text); return true; } }, task(), () => {});
    const block = m.sourceBlock('word '.repeat(80), { type: 'markdown' });
    const result = await runner.run([block]);
    assert.equal(result.saved, 1); assert.equal(result.failed, 0); assert.equal(saved[0].trim(), block.text.trim()); assert.ok(requests > 1);
  }
});
test('permanent truncation is bounded and never saved', async () => {
  let calls = 0; let writes = 0;
  const runner = new m.TranslationRunner(settings(), { async request() { calls++; throw new m.TranslationError('truncated', 'truncated'); } }, { async save() { writes++; return true; } }, task(), () => {});
  const result = await runner.run([m.sourceBlock('word '.repeat(80), { type: 'markdown' })]);
  assert.equal(writes, 0); assert.equal(result.failed, 1); assert.equal(result.status,'failed'); assert.ok(calls <= 4);
});
test('rate limits retry with backoff and authentication stops the task', async () => {
  let calls = 0; const delays = [];
  const runner = new m.TranslationRunner(settings(), { async request(text) { calls++; if (calls < 3) throw new m.TranslationError('rate', 'rate', 2500); return text; } }, { async save() { return true; } }, task(), () => {}, async ms => { delays.push(ms); });
  assert.equal((await runner.run([m.sourceBlock('Hello.', { type: 'markdown' })])).saved, 1);
  assert.deepEqual(delays, [2500, 2500]);
  const failed = new m.TranslationRunner(settings(), { async request() { throw new m.TranslationError('bad key', 'auth'); } }, { async save() { assert.fail('must not write'); } }, task(), () => {});
  assert.equal((await failed.run([m.sourceBlock('Hello.', { type: 'markdown' })])).status, 'stopped');
});
test('stop discards in-flight output; pause does not dispatch new requests', async () => {
  let resolve; let writes = 0; let calls = 0;
  const runner = new m.TranslationRunner(settings(), { request() { calls++; return new Promise(done => { resolve = done; }); } }, { async save() { writes++; return true; } }, task(), () => {});
  const pending = runner.run([m.sourceBlock('Hello.', { type: 'markdown' })]);
  await new Promise(done => setImmediate(done)); runner.stop(); resolve('Hello.'); await pending;
  assert.equal(writes, 0); assert.equal(calls, 1);
  const paused = new m.TranslationRunner(settings(), { async request(text) { calls++; return text; } }, { async save() { return true; } }, task(), () => {});
  paused.pause(); const queued = paused.run([m.sourceBlock('Hello.', { type: 'markdown' })]);
  await new Promise(done => setImmediate(done)); assert.equal(calls, 1); paused.resume(); await queued; assert.equal(calls, 2);
});
test('source extraction errors remain visible as task failures', async () => {
  async function* source() { throw new Error('OCR unavailable'); }
  const runner = new m.TranslationRunner(settings(), { async request() { assert.fail(); } }, { async save() { assert.fail(); } }, task(), () => {});
  const result = await runner.run(source()); assert.equal(result.failed, 1); assert.equal(result.total,1);assert.equal(result.status,'failed');assert.match(result.errors[0], /OCR/);
});
test('known block totals are visible before requests and save failures are retained', async () => {
  const states=[];let writes=0;
  const runner=new m.TranslationRunner(settings(),{async request(text){return text;}},{async save(){if(++writes===1)throw new Error('disk full');return true;}},task(),state=>states.push({...state}));
  const result=await runner.run([m.sourceBlock('First.',{type:'markdown'}),m.sourceBlock('Second.',{type:'markdown'})]);
  assert.equal(states[0].total,2);assert.equal(result.saved,1);assert.equal(result.failed,1);assert.equal(result.status,'failed');assert.match(result.errors[0],/disk full/);
});
test('a paused file releases queued request slots for other files', {timeout:2000}, async () => {
  const limiter=new m.RequestLimiter(1);let release;let calls=0;let writes=0;
  const paused=new m.TranslationRunner(settings(),{request(){calls++;return new Promise(resolve=>{release=resolve;});}},{async save(){writes++;return true;}},task(),()=>{},undefined,limiter);
  const first=paused.run([m.sourceBlock('First.',{type:'markdown'}),m.sourceBlock('Second.',{type:'markdown'})]);
  await new Promise(done=>setImmediate(done));
  const other=new m.TranslationRunner(settings(),{async request(text){return text;}},{async save(){return true;}},task(),()=>{},undefined,limiter);
  const second=other.run([m.sourceBlock('Other file.',{type:'markdown'})]);
  paused.pause();release('First.');assert.equal((await second).saved,1);assert.equal(calls,1);
  paused.stop();await first;assert.equal(writes,0);
});
test('request limit is shared across files and queued stopped work is discarded', async () => {
  const limiter = new m.RequestLimiter(2); let active = 0; let peak = 0; const release = []; let calls = 0;
  const transport = { async request(text) { calls++; active++; peak=Math.max(peak,active); await new Promise(resolve=>release.push(resolve)); active--; return text; } };
  const runners = Array.from({ length: 3 }, () => new m.TranslationRunner(settings(),transport,{async save(){return true;}},task(),()=>{},undefined,limiter));
  const pending = runners.map(runner=>runner.run([m.sourceBlock('First.',{type:'markdown'}),m.sourceBlock('Second.',{type:'markdown'})]));
  await new Promise(done=>setImmediate(done)); assert.equal(calls,2); runners[2].stop();
  while (active || release.length) { release.splice(0).forEach(done=>done()); await new Promise(done=>setImmediate(done)); }
  const states=await Promise.all(pending);assert.equal(peak,2);assert.equal(calls,4);assert.equal(states[2].saved,0);
});
test('transport separates context, auth, rate limit and truncated output', async () => {
  const s = settings(); const transport = new m.ObsidianTransport(s, 'test-key');
  globalThis.requestHook = async request => { const body = JSON.parse(request.body); assert.equal(body.stream, false); assert.equal(body.max_tokens, 2048); return { status: 400, text: JSON.stringify({ error: { message: 'context length exceeded' } }), headers: {} }; };
  await assert.rejects(transport.request('text', 'system', 2048), e => e.kind === 'context');
  globalThis.requestHook = async () => ({ status: 401, text: JSON.stringify({ error: { message: 'Invalid test-key' } }), headers: {} });
  await assert.rejects(transport.request('a', 'b', 2048), e => e.kind === 'auth' && !e.message.includes('test-key'));
  for (const [status, kind] of [[401, 'auth'], [429, 'rate'], [500, 'temporary']]) { globalThis.requestHook = async () => ({ status, text: JSON.stringify({ error: { message: 'failure' } }), headers: {} }); await assert.rejects(transport.request('a', 'b', 2048), e => e.kind === kind); }
  globalThis.requestHook = async () => ({ status: 200, text: JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: 'partial' } }] }), headers: {} });
  await assert.rejects(transport.request('a', 'b', 2048), e => e.kind === 'truncated');
});
test('HTTP errors are classified even for non-JSON bodies; completion must be explicit', async () => {
  const transport=new m.ObsidianTransport(settings(),'test-key');
  for(const [status,kind] of [[401,'auth'],[429,'rate'],[503,'temporary']]){
    globalThis.requestHook=async()=>({status,text:'<html>Gateway error</html>',headers:{'Retry-After':'not-a-date'}});
    await assert.rejects(transport.request('a','b',2048),error=>error.kind===kind&&Number.isFinite(error.retryAfter));
  }
  globalThis.requestHook=async()=>({status:200,text:JSON.stringify({choices:[{message:{content:'partial response'}}]}),headers:{}});
  await assert.rejects(transport.request('a','b',2048),error=>error.kind==='invalid'&&error.message.includes('完成状态'));
});
test('endpoint construction preserves query parameters after the completions path', async () => {
  for(const baseUrl of ['https://model.example/v1/?route=test','https://model.example/v1/chat/completions?route=test']){
    globalThis.requestHook=async request=>{assert.equal(request.url,'https://model.example/v1/chat/completions?route=test');return {status:200,text:JSON.stringify({choices:[{finish_reason:'stop',message:{content:'result'}}]}),headers:{}};};
    assert.equal(await new m.ObsidianTransport({...settings(),baseUrl},'').request('a','b',2048),'result');
  }
});
test('Ollama cloud roots use /v1 while explicit and custom gateway paths stay intact', async () => {
  for (const [baseUrl, expected] of [
    ['https://ollama.com', 'https://ollama.com/v1/chat/completions'],
    ['https://ollama.com/', 'https://ollama.com/v1/chat/completions'],
    ['https://ollama.com/?route=test#fragment', 'https://ollama.com/v1/chat/completions?route=test'],
    ['https://ollama.com/v1/', 'https://ollama.com/v1/chat/completions'],
    ['https://ollama.com/v1/chat/completions', 'https://ollama.com/v1/chat/completions'],
    ['https://gateway.example/', 'https://gateway.example/chat/completions'],
    ['https://gateway.example/custom/v2/', 'https://gateway.example/custom/v2/chat/completions'],
    ['https://ollama.com.example/', 'https://ollama.com.example/chat/completions'],
  ]) {
    globalThis.requestHook = async request => {
      assert.equal(request.url, expected);
      assert.equal(request.headers.Authorization, 'Bearer test-key');
      return { status: 200, text: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '你好。' } }] }), headers: {} };
    };
    assert.equal(await new m.ObsidianTransport({ ...settings(), baseUrl }, ' test-key\n').request('Hello.', 'Translate.', 128), '你好。');
  }
});
test('HTTP errors explain the next action, including native Ollama error strings, without leaking keys', async () => {
  for (const [status, body, kind, pattern] of [
    [404, '<html>Not Found</html>', 'permanent', /接口不存在.*404.*\/v1/],
    [404, JSON.stringify({ error: 'model test-model not found' }), 'permanent', /找不到模型.*test-model/],
    [401, JSON.stringify({ error: 'invalid test-key' }), 'auth', /密钥验证失败.*401/],
    [403, 'Forbidden', 'auth', /访问权限/],
    [429, JSON.stringify({ error: { message: 'quota exceeded' } }), 'rate', /额度不足.*quota exceeded/],
  ]) {
    globalThis.requestHook = async () => ({ status, text: body, headers: {} });
    await assert.rejects(new m.ObsidianTransport(settings(), 'test-key').request('Hello.', 'Translate.', 128), error => {
      assert.equal(error.kind, kind); assert.match(error.message, pattern); assert.ok(!error.message.includes('test-key')); return true;
    });
  }
});
test('an invalid service path stops queued blocks and retains the actionable failure', async () => {
  let requests = 0; let writes = 0;
  globalThis.requestHook = async () => { requests++; return { status: 404, text: 'Not Found', headers: {} }; };
  const runner = new m.TranslationRunner(settings(), new m.ObsidianTransport(settings(), ''), { async save() { writes++; return true; } }, task(), () => {});
  const result = await runner.run(Array.from({ length: 8 }, (_, i) => m.sourceBlock(`Paragraph ${i}.`, { type: 'markdown' })));
  assert.ok(requests <= 2); assert.equal(writes, 0); assert.equal(result.saved, 0); assert.match(result.errors[0], /接口不存在.*404/);
});
test('PDF ranges reject invalid pages and embedded references use page=N', () => {
  assert.deepEqual(m.parsePages('1,3-5,3', 5), [1, 3, 4, 5]);
  assert.deepEqual(m.parsePages('全部', 2), [1, 2]);
  for (const value of ['0', '4', '3-1', 'hello']) assert.throws(() => m.parsePages(value, 3));
  assert.equal(m.referencedPage('#page=5'), 5); assert.equal(m.referencedPage('#page=0'), undefined);
});
test('attachment cursor resolution handles aliases, encoded paths and reference images', () => {
  for(const [text,needle,expected] of [
    ['![[paper.pdf#page=2|300]]','paper','paper.pdf#page=2'],
    ['![photo](<My photo.png> "caption")','My','My photo.png'],
    ['![photo](My%20photo.png)','My','My%20photo.png'],
    ['![photo][asset]\n\n[asset]: scan.png','photo','scan.png'],
  ])assert.equal(m.attachmentReferenceAt(text,text.indexOf(needle)+1),expected);
  const code='```md\n![[private.png]]\n```';assert.equal(m.attachmentReferenceAt(code,code.indexOf('private')),undefined);
  assert.equal(m.attachmentReferenceAt('Before ![[one.png]] after',1),undefined);
});
test('attachment notes retain their header, IDs, locators and editable originals', () => {
  let note = m.companionHeader('attachment', 'Folder/paper.pdf', 'hash');
  const block = m.sourceBlock('Extracted source.', { type: 'pdf', page: 3 }, '', 'attachment-p-3');
  note = m.appendAttachmentBlock(note, block);
  note = m.writeTranslation(note, block, '提取原文。', 'zh', 'model').text;
  assert.equal(m.parseCompanion(note).source, 'Folder/paper.pdf');
  assert.ok(note.includes('[[Folder/paper.pdf#page=3|回查第 3 页]]'));
  assert.equal(first(note).entry.meta.locator.page, 3); assert.equal(first(note).locator.page, 3);
  assert.equal(prepared(note), note); assert.equal(m.parseMarkdown(note).groups.length, 1);
  const moved = m.renameCompanionSource(note, 'Folder/paper.pdf', 'Moved/renamed.pdf');
  assert.equal(m.parseCompanion(moved).source, 'Moved/renamed.pdf');
  assert.ok(moved.includes('[[Moved/renamed.pdf#page=3|回查第 3 页]]'));
  assert.equal(first(moved).entry.translation, first(note).entry.translation);
});
test('mixed PDFs OCR only low-text pages; checkpoint and cleanup run per page', async () => {
  let ocrCalls = 0; let cleanups = 0; let checkpoints = 0;
  const savedDocument = globalThis.document;
  globalThis.document = { createElement() { return { width: 0, height: 0, getContext() { return {}; } }; } };
  const doc = { numPages: 2, async getPage(page) { return { async getTextContent() { return { items: [{ str: page === 1 ? 'A selectable paragraph of sufficient length.' : '' }] }; }, getViewport() { return { width: 600, height: 800 }; }, render() { return { promise: Promise.resolve() }; }, cleanup() { cleanups++; } }; } };
  const ocr = { async recognize() { ocrCalls++; return { text: 'Scanned second page.' }; } };
  try {
    const blocks = []; for await (const block of m.pdfBlocks(doc, [1, 2], 'pdf', 'paper.pdf', ocr, false, async () => { checkpoints++; }, () => {})) blocks.push(block);
    assert.equal(blocks.length, 2); assert.equal(blocks[1].locator.page, 2); assert.equal(ocrCalls, 1); assert.equal(cleanups, 2); assert.ok(checkpoints >= 4);
  } finally { globalThis.document = savedDocument; }
});
test('OCR is lazy, serial and uses local worker/language paths', async () => {
  let downloads = 0; let workers = 0; let active = 0; let peak = 0;
  globalThis.requestHook = async () => { downloads++; return { status: 200, arrayBuffer: new ArrayBuffer(2000) }; };
  globalThis.ocrHook = async (_languages, _mode, options) => { workers++; assert.match(options.workerPath, /plugins\/readacross\/ocr\/worker.min.js/); assert.match(options.langPath, /ocr\/lang$/); assert.ok(!options.corePath.includes('?')); return { async recognize() { active++; peak = Math.max(peak, active); await new Promise(resolve => setImmediate(resolve)); active--; return { data: { text: 'recognized', blocks: [] } }; }, async terminate() {} }; };
  const paths = new Set(); const app = { vault: { adapter: { getResourcePath: path => `app://local/${path}?123456`, exists: async path => paths.has(path), mkdir: async path => paths.add(path), writeBinary: async path => paths.add(path) } } };
  const service = new m.LocalOcr(app, '.obsidian/plugins/readacross', () => {});
  assert.equal(downloads, 0); assert.equal(workers, 0);
  const result = await Promise.all([service.recognize('one'), service.recognize('two')]);
  assert.equal(result[0].text, 'recognized'); assert.equal(downloads, 3); assert.equal(workers, 1); assert.equal(peak, 1); await service.dispose();
});
test('missing offline OCR resources fail visibly and can be retried', async () => {
  const paths = new Set();let workers=0;
  const app={vault:{adapter:{getResourcePath:path=>`app://local/${path}`,exists:async path=>paths.has(path),mkdir:async path=>paths.add(path),writeBinary:async path=>paths.add(path)}}};
  const progress=[];const service=new m.LocalOcr(app,'.obsidian/plugins/readacross',message=>progress.push(message));
  globalThis.requestHook=async()=>{throw new Error('Offline: language resource unavailable');};
  globalThis.ocrHook=async()=>{workers++;return {async recognize(){return {data:{text:'retry succeeded',blocks:[]}};},async terminate(){}};};
  await assert.rejects(service.recognize('image'),/Offline/);assert.equal(workers,0);assert.ok(progress.some(message=>message.includes('下载')));
  globalThis.requestHook=async()=>({status:200,arrayBuffer:new ArrayBuffer(2000)});
  assert.equal((await service.recognize('image')).text,'retry succeeded');assert.equal(workers,1);await service.dispose();
});
test('OCR initialization rejects a language error instead of hanging and retries cleanly', {timeout:2000}, async () => {
  const app={vault:{adapter:{getResourcePath:path=>`app://local/${path}`,exists:async()=>true}}};
  const service=new m.LocalOcr(app,'.obsidian/plugins/readacross',()=>{});
  globalThis.ocrHook=(_lang,_mode,options)=>{queueMicrotask(()=>options.errorHandler('language loading failed'));return new Promise(()=>{});};
  await assert.rejects(service.recognize('image'),/加载失败/);
  let disposed=0;
  globalThis.ocrHook=async()=>({async recognize(){return {data:{text:'recovered',blocks:[]}};},async terminate(){disposed++;}});
  assert.equal((await service.recognize('image')).text,'recovered');await service.dispose();assert.equal(disposed,1);
});
test('failed OCR recognition discards its worker before the next retry', async () => {
  const app={vault:{adapter:{getResourcePath:path=>`app://local/${path}`,exists:async()=>true}}};let created=0;let disposed=0;
  globalThis.ocrHook=async()=>{const id=++created;return {async recognize(){if(id===1)throw new Error('worker failed');return {data:{text:'retry',blocks:[]}};},async terminate(){disposed++;}};};
  const service=new m.LocalOcr(app,'.obsidian/plugins/readacross',()=>{});
  await assert.rejects(service.recognize('image'),/可重试/);assert.equal((await service.recognize('image')).text,'retry');assert.equal(created,2);assert.equal(disposed,1);await service.dispose();
});
test('packaged worker closes after reporting an OCR failure', async () => {
  const script=await readFile(new URL('../src/ocr-worker-guard.js',import.meta.url),'utf8');const messages=[];let closed=0;let onError;
  const self={postMessage:message=>messages.push(message),close:()=>closed++,addEventListener:(_name,callback)=>{onError=callback;}};
  runInNewContext(script,{self});self.postMessage({status:'resolve'});assert.equal(closed,0);
  self.postMessage({status:'reject',data:'load failed'});assert.equal(closed,1);assert.equal(messages.length,2);onError();assert.equal(closed,2);
});

test('non-invasive block extraction preserves exact line ranges on LF/CRLF, footnotes and starting HR', () => {
  const crlf = '---\r\n\r\nFirst paragraph.\r\n\r\nSecond paragraph[^1].\r\n\r\n[^1]: Footnote body.\r\n\r\nFirst paragraph.\r\n';
  const blocks = m.extractBlocks(crlf);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].text, 'First paragraph.');
  assert.equal(blocks[0].lineStart, 2);
  assert.equal(blocks[0].lineEnd, 2);
  assert.equal(blocks[2].text, '[^1]: Footnote body.');
  assert.equal(blocks[3].text, 'First paragraph.');
  assert.notEqual(blocks[0].id, blocks[3].id);
  assert.equal(blocks[0].sourceHash, blocks[3].sourceHash);
});

test('sidecar TranslationStore persists, reuses by sourceHash, renames and clears without touching notes', async () => {
  const files = new Map();
  const dirs = new Set();
  const adapter = {
    exists: async p => files.has(p) || dirs.has(p),
    read: async p => { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); },
    write: async (p, d) => { files.set(p, d); },
    remove: async p => { files.delete(p); },
    mkdir: async p => { dirs.add(p); },
  };
  const store = new m.TranslationStore(null, '.obsidian/plugins/readacross', adapter);
  const blocks = m.extractBlocks('# Title\n\nBody paragraph.');
  await store.setEntry('notes/demo.md', {
    id: blocks[0].id, sourceHash: blocks[0].sourceHash, translation: '# 标题',
    language: '简体中文', model: 'translategemma:4b', created: new Date().toISOString(),
  });
  assert.equal(store.countMatching('notes/demo.md', blocks), 1);
  assert.equal(store.getEntry('notes/demo.md', blocks[0])?.translation, '# 标题');
  // Fallback lookup by sourceHash when duplicate shifts ID suffix
  assert.equal(store.getEntry('notes/demo.md', { id: blocks[0].id + '-2', sourceHash: blocks[0].sourceHash })?.translation, '# 标题');
  // Reload from disk in a fresh store instance
  const reloaded = new m.TranslationStore(null, '.obsidian/plugins/readacross', adapter);
  await reloaded.load('notes/demo.md');
  assert.equal(reloaded.getEntry('notes/demo.md', blocks[0])?.translation, '# 标题');
  // Rename migrates sidecar
  await reloaded.rename('notes/demo.md', 'notes/renamed.md');
  assert.equal(reloaded.hasAny('notes/demo.md'), false);
  assert.equal(reloaded.getEntry('notes/renamed.md', blocks[0])?.translation, '# 标题');
  // Clear removes sidecar
  await reloaded.clear('notes/renamed.md');
  assert.equal(reloaded.hasAny('notes/renamed.md'), false);
});

test('stripLegacyMarkers restores clean original Markdown and migrates translations; exportBilingualMarkdown builds a copy', () => {
  const original = '# Heading\n\nFirst paragraph.\n\nSecond paragraph.';
  let legacy = prepared(original);
  for (const g of m.parseMarkdown(legacy).groups) {
    legacy = m.writeTranslation(legacy, g, '译文：' + g.text, '简体中文', 'test').text;
  }
  const { cleanText, importedEntries, recoveredFromDamage } = m.stripLegacyMarkers(legacy);
  assert.equal(recoveredFromDamage, false);
  assert.equal(cleanText, original);
  assert.equal(importedEntries.length, 3);
  const map = new Map(importedEntries.map(e => [e.id, e]));
  const bilingual = m.exportBilingualMarkdown(cleanText, block => map.get(block.id));
  assert.ok(bilingual.includes('> [!readacross]\n> 译文：First paragraph.'));
  assert.ok(!bilingual.includes('readacross:source'));
  // Damaged legacy markers still recover readable clean text
  const damaged = legacy.replace('<!-- /readacross:source -->', '');
  const recovered = m.stripLegacyMarkers(damaged);
  assert.equal(recovered.recoveredFromDamage, true);
  assert.ok(!recovered.cleanText.includes('readacross:'));
  assert.ok(recovered.cleanText.includes('First paragraph.'));
});

test('non-invasive Live Preview renders translation widgets when visible and zero decorations when hidden', () => {
  const doc = '# Heading\n\nFirst paragraph.\n\nSecond paragraph.';
  const blocks = m.extractBlocks(doc);
  const errors = { [blocks[2].id]: { sourceHash: blocks[2].sourceHash, message: 'Temporary error' } };
  const lookup = (_path, block) => block.id === blocks[1].id ? '第一段译文。' : undefined;
  let shown = true;
  const field = m.livePreviewExtension(() => shown, () => errors, () => {}, lookup);
  const stateOn = m.EditorState.create({ doc, extensions: [m.editorInfoField, m.editorLivePreviewField, field] });
  const widgetsOn = [];
  stateOn.field(field).between(0, doc.length, (from, to, deco) => { if (deco.spec.widget) widgetsOn.push(from); });
  assert.deepEqual(widgetsOn, [blocks[1].to, blocks[2].to]);
  shown = false;
  const stateOff = m.EditorState.create({ doc, extensions: [m.editorInfoField, m.editorLivePreviewField, field] });
  assert.equal(stateOff.field(field).size, 0);
});

test('legacy Live Preview hiding restores exact line spacing with zero extra blank lines and hides error widgets', () => {
  const original = '# Heading\n\nFirst paragraph.\n\nSecond paragraph.';
  let doc = prepared(original);
  for (const g of m.parseMarkdown(doc).groups) doc = m.writeTranslation(doc, g, '译文。', '简体中文', 'test').text;
  let hidden = doc;
  for (const r of [...m.livePreviewRanges(doc, true)].reverse()) hidden = hidden.slice(0, r.from) + hidden.slice(r.to);
  assert.equal(hidden, original);
  let shown = doc;
  for (const r of [...m.livePreviewRanges(doc, false)].reverse()) shown = shown.slice(0, r.from) + shown.slice(r.to);
  assert.ok(!/\n{3,}/.test(shown));
  const groups = m.parseMarkdown(doc).groups;
  const field = m.livePreviewExtension(() => false, () => ({ [groups[0].id]: { sourceHash: groups[0].sourceHash, message: 'err' } }), () => {});
  const state = m.EditorState.create({ doc, extensions: [m.editorInfoField, m.editorLivePreviewField, field] });
  let errorWidgets = 0;
  state.field(field).between(0, doc.length, (_from, _to, deco) => { if (deco.spec.widget) errorWidgets++; });
  assert.equal(errorWidgets, 0);
});

test('local-model robustness: CJK flanking, word reordering, currency, escapes, <think>, code fences, STOP, localhost Ollama, badges and Tier-3 fallback', async () => {
  // Currency is not falsely matched as LaTeX math
  const price = m.protectMarkdown('Basic costs $10 and Pro costs $20.');
  assert.ok(price.text.includes('and Pro costs'));
  // Local Ollama root gets /v1 and is detected as local endpoint
  assert.equal(m.isLocalEndpoint('http://127.0.0.1:11434'), true);
  assert.equal(m.isLocalEndpoint('https://api.deepseek.com/v1'), false);
  assert.equal(m.completionEndpoint('http://localhost:11434'), 'http://localhost:11434/v1/chat/completions');
  assert.equal(m.completionEndpoint('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434/v1/chat/completions');
  // Uppercase finish_reason STOP accepted
  globalThis.requestHook = async () => ({ status: 200, text: JSON.stringify({ choices: [{ finish_reason: 'STOP', message: { content: '<think>plan</think>\n```markdown\n你好世界。\n```' } }] }), headers: {} });
  const rawResp = await new m.ObsidianTransport(settings(), '').request('Hello world.', 'Translate.', 128);
  assert.equal(m.cleanModelOutput(rawResp), '你好世界。');
  // Linked image badge does not leave empty [](url)
  assert.equal(m.stripTranslationLinks(m.stripEmbeds('[![Build](https://img.shields.io/a.svg)](https://github.com/x) Hello')).trim(), 'Hello');
  // CJK bold around quotes/parens, underscore italic, word-order shift, escaped stars, email autolink
  const cases = [
    ['The **"ReadAcross"** plugin.', t => t.replace('The ', '这个').replace('"ReadAcross"', '“ReadAcross”').replace(' plugin.', '插件。')],
    ['Read **Foo (Bar)**\'s design.', t => t.replace('Read ', '阅读').replace('Foo (Bar)', '甲（乙）').replace('\'s design.', '的设计。')],
    ['This is _italic_—and more.', t => t.replace('This is ', '这是').replace('italic', '斜体').replace('—and more.', '以及更多。')],
    ['In **2024**, we launched.', t => t.replace(/^In\s+/, '').replace(', we launched.', '，我们发布了。')],
    ['Use \\*literal stars\\* here.', t => t.replace('Use ', '使用').replace('literal stars', '字面星号').replace(' here.', '。')],
    ['Contact test@example.com now.', t => t.replace('Contact ', '联系 ').replace(' now.', '。')],
    ['- **Scarcity is real.** Customer advances surged.', t => t.replace('Scarcity is real.', '稀缺是真实的。').replace(' Customer advances surged.', '客户预付款激增。')],
  ];
  for (const [src, fn] of cases) {
    const runner = new m.TranslationRunner(settings(), { async request(text) { return fn(text); } }, { async save() { return 'saved'; } }, task(), () => {});
    const out = await runner.translate(m.sourceBlock(src, { type: 'markdown' }));
    assert.ok(out.length > 0 && !out.includes('⟪RA'));
  }
  // Tier-3 fallback still rejects broken block structure like turning a paragraph into a heading
  const badRunner = new m.TranslationRunner(settings(), { async request() { return '# Unexpected heading'; } }, { async save() { return 'saved'; } }, task(), () => {});
  await assert.rejects(badRunner.translate(m.sourceBlock('Normal **bold** paragraph.', { type: 'markdown' })), /Markdown 结构/);
});

test('single-block runner accepts retries for other failed blocks, rejects while paused, and treats skipped manual reviews as non-errors', async () => {
  const b1 = m.sourceBlock('Block one.', { type: 'markdown' });
  const b2 = m.sourceBlock('Block two.', { type: 'markdown' });
  let release;
  const saved = [];
  const runner = new m.TranslationRunner(
    settings(),
    { request(text) { if (text.includes('one')) return new Promise(r => { release = r; }); return Promise.resolve('块二译文。'); } },
    { async save(block) { saved.push(block.id); return block.id === b1.id ? 'skipped' : 'saved'; } },
    task(),
    () => {},
  );
  const running = runner.run([b1]);
  await new Promise(r => setImmediate(r));
  // Can queue b2 onto active runner
  assert.equal(runner.retry(b2), true);
  assert.equal(runner.retry(b2), false); // duplicate rejected
  // While paused, retry returns false instead of freezing
  runner.pause();
  assert.equal(runner.retry(m.sourceBlock('Block three.', { type: 'markdown' })), false);
  runner.resume();
  release('块一译文。');
  const final = await running;
  assert.equal(final.status, 'complete');
  assert.equal(final.failed, 0);
  assert.deepEqual(saved.sort(), [b1.id, b2.id].sort());
});

test('local-mode concurrency=1 translates blocks strictly in reading order and Live Preview shows loading indicator only when visible', async () => {
  const blocks = ['First block.', 'Second block.', 'Third block.'].map(text => m.sourceBlock(text, { type: 'markdown' }));
  const started = []; const saved = [];
  const runner = new m.TranslationRunner(
    settings(),
    { async request(text) { started.push(text); await new Promise(r => setTimeout(r, text.includes('First') ? 25 : 5)); return text + '译'; } },
    { async save(block) { saved.push(block.text); return 'saved'; } },
    task(),
    () => {},
    undefined,
    undefined,
    () => {},
    1,
  );
  await runner.run(blocks);
  assert.deepEqual(started, ['First block.', 'Second block.', 'Third block.']);
  assert.deepEqual(saved, ['First block.', 'Second block.', 'Third block.']);

  const doc = 'First block.\n\nSecond block.';
  const extracted = m.extractBlocks(doc);
  let shown = true;
  const field = m.livePreviewExtension(() => shown, () => ({}), () => {}, undefined, undefined, (_path, id) => id === extracted[0].id);
  const stateOn = m.EditorState.create({ doc, extensions: [m.editorInfoField, m.editorLivePreviewField, field] });
  const widgets = [];
  stateOn.field(field).between(0, doc.length, (from, _to, deco) => { if (deco.spec.widget) widgets.push(from); });
  assert.deepEqual(widgets, [extracted[0].to]);
  shown = false;
  const stateOff = m.EditorState.create({ doc, extensions: [m.editorInfoField, m.editorLivePreviewField, field] });
  assert.equal(stateOff.field(field).size, 0);
});
