import { MarkdownView, Menu, Notice, Plugin, TFile, TFolder, ToggleComponent, parseLinktext, setIcon, setTooltip, type WorkspaceLeaf } from 'obsidian';
import type { EditorView } from '@codemirror/view';
import { DEFAULT_DATA, DEFAULT_SETTINGS, configurationKey, fingerprint, sourceBlock } from './types';
import type { BlockFailure, ModelSettings, PluginData, SourceBlock, TaskState } from './types';
import { appendAttachmentBlock, attachmentReferenceAt, companionHeader, needsTranslation, parseCompanion, parseMarkdown, prepareMarkdownUpdate, renameCompanionSource, writeTranslation } from './markdown';
import { RequestLimiter, TranslationRunner, Stopped } from './runner';
import { ObsidianTransport } from './transport';
import { LocalOcr, binaryFingerprint, isAttachment, openPdf, parsePages, pdfBlocks, referencedPage } from './attachments';
import { documentChanges, livePreviewExtension, refreshEditor, updateEditor } from './editor';
import { mapReadingLine, ReadingPositions } from './reading';
import { currentFailure, renderBlockError } from './block-errors';
import { NoteLanguageCache } from './note-language';
import { ReadAcrossSettings, ReviewModal, SIDEBAR, TextPrompt, TranslationView } from './ui';

interface AttachmentOptions { page?: number; pages?: number[]; all?: boolean; forceOcr?: boolean; sourceHash?: string; blockId?: string }
interface ToolbarControls {
  el: HTMLElement;
  visibility: HTMLElement;
  toggle: ToggleComponent;
  translate: HTMLButtonElement;
  progress: HTMLSpanElement;
  pause: HTMLButtonElement;
  stop: HTMLButtonElement;
}
const DATA_WRITES = Symbol.for('readacross.pending-data-writes');
function removeTranslationLinks(el: HTMLElement) {
  const callouts = [...el.querySelectorAll<HTMLElement>('.callout[data-callout="readacross"]')];
  if (el.matches('.callout[data-callout="readacross"]')) callouts.unshift(el);
  for (const callout of callouts) for (const link of callout.querySelectorAll('.callout-content a')) link.replaceWith(...link.childNodes);
}
export default class ReadAcrossPlugin extends Plugin {
  data: PluginData = DEFAULT_DATA();
  private runners = new Map<string, TranslationRunner>();
  private modelRequests = new RequestLimiter(2);
  private starting = new Set<string>();
  private writes = new Map<string, Promise<unknown>>();
  private persistence: Promise<unknown> = Promise.resolve();
  private toolbars = new Map<MarkdownView, ToolbarControls>();
  private readingPositions = new ReadingPositions();
  private errorSlots = new Map<HTMLElement, { path: string; id: string; sourceHash: string; host?: HTMLElement }>();
  private errorHosts = new WeakMap<HTMLElement, Map<string, HTMLElement>>();
  private blockIndexes = new Map<string, { text: string; byEndLine: Map<number, ReturnType<typeof parseMarkdown>['groups'][number]>; byId: Map<string, ReturnType<typeof parseMarkdown>['groups'][number]> }>();
  private dirtyErrors = new Set<string>();
  private noteLanguages = new NoteLanguageCache(() => this.refreshViews());
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private persistTimer?: ReturnType<typeof setTimeout>;
  private ocr!: LocalOcr;
  private reviews: Promise<unknown> = Promise.resolve();
  private openReviews = new Set<ReviewModal>();
  private status!: HTMLElement;
  private unloaded = false;
  private insertionTarget?: string;
  private embeddedContext?: { path: string; page?: number; host: string; at: number };

  async onload() {
    await (this.app as unknown as Record<symbol, Promise<unknown>>)[DATA_WRITES]?.catch(() => undefined);
    const stored = await this.loadData() as Partial<PluginData> | null;
    this.data = { ...DEFAULT_DATA(), ...stored, settings: { ...DEFAULT_SETTINGS, ...stored?.settings } };
    // Credentials are only read from SecretStorage, never from plugin data.
    this.data.settings.secretId = 'readacross-api-key';
    for (const task of Object.values(this.data.tasks)) {
      if (task.status === 'running' || task.status === 'paused') task.status = 'interrupted';
      else if (task.status === 'complete' && task.failed) task.status = 'failed';
    }
    for (const failures of Object.values(this.data.blockFailures)) for (const failure of Object.values(failures)) failure.retrying = false;
    // Older tasks only had a global message. Recover locations from the blocks
    // still needing translation; never guess that a completed block failed.
    for (const task of Object.values(this.data.tasks).filter(task => task.failed)) {
      const notePath = this.data.attachments[task.path]?.note || task.path;
      if (this.data.blockFailures[notePath]) continue;
      const note = this.app.vault.getFileByPath(notePath); if (note?.extension !== 'md') continue;
      try {
        const pending = parseMarkdown(await this.app.vault.cachedRead(note)).groups.filter(block => needsTranslation(block, this.data.settings.targetLanguage, this.data.settings.model, configurationKey(this.data.settings)));
        if (pending.length !== 1 && pending.length !== task.failed) continue;
        for (const block of pending) (this.data.blockFailures[notePath] ||= {})[block.id] = { sourceHash: block.sourceHash, message: pending.length === 1 && task.errors.length ? task.errors[0] : '这一段尚未完成翻译。' };
      } catch { /* Damaged markers must be repaired before retrying. */ }
    }
    this.status = this.addStatusBarItem();
    this.status.addClass('readacross-status'); this.status.setText('ReadAcross');
    this.ocr = new LocalOcr(this.app, this.manifest.dir || `${this.app.vault.configDir}/plugins/readacross`, message => this.status.setText(message));
    this.registerView(SIDEBAR, leaf => new TranslationView(leaf, this));
    this.registerEditorExtension(livePreviewExtension(path => this.visible(path), path => this.data.blockFailures[path] || {}, (path, id) => { void this.retryBlock(path, id); }));
    this.addSettingTab(new ReadAcrossSettings(this.app, this));
    this.addCommand({ id: 'translate-current-note', name: '翻译／更新当前正文', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile(); if (file?.extension !== 'md') return false;
      if (!checking) void this.translateFile(file); return true;
    } });
    this.addCommand({ id: 'toggle-translations', name: '显示／隐藏当前正文译文', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile(); if (file?.extension !== 'md') return false;
      if (!checking) this.toggle(file.path); return true;
    } });
    this.addCommand({ id: 'translate-current-attachment', name: '翻译当前 PDF／图片', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile(); if (!file || !isAttachment(file)) return false;
      if (!checking) void this.translateFile(file); return true;
    } });
    this.addCommand({ id: 'view-current-attachment', name: '查看当前附件的已保存译文', callback: () => { const file = this.app.workspace.getActiveFile(); if (file) void this.viewAttachment(file); } });
    this.addCommand({ id: 'close-attachment-translations', name: '收起附件译文栏', callback: () => this.app.workspace.getLeavesOfType(SIDEBAR).forEach(leaf => leaf.detach()) });
    for (const [id, name, action] of [['pause-task', '暂停当前翻译', 'pause'], ['resume-task', '继续当前翻译', 'resume'], ['stop-task', '停止当前翻译', 'stop']] as const) this.addCommand({ id, name, callback: () => {
      const path = this.app.workspace.getActiveFile()?.path;
      const runner = path ? this.runners.get(path) : this.runners.values().next().value;
      if (action === 'resume' && path && !runner) { void this.resumeTask(path); return; }
      if (runner) runner[action](); else new Notice('当前没有可操作的翻译任务。');
    } });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFile)) return;
      const embedded = this.embeddedContext;
      const context = embedded && embedded.path === file.path && Date.now() - embedded.at < 1500 ? embedded : undefined;
      if (context) this.insertionTarget = context.host;
      this.fileMenu(menu, file, context?.page);
    }));
    this.registerDomEvent(document, 'contextmenu', event => {
      const target = event.target instanceof Element ? event.target : null;
      const embed = target?.closest<HTMLElement>('.internal-embed');
      const hosts: TFile[] = [];
      this.app.workspace.iterateAllLeaves(leaf => { if (leaf.view instanceof MarkdownView && leaf.view.file && embed && leaf.view.containerEl.contains(embed)) hosts.push(leaf.view.file); });
      const host = hosts[0];
      const src = embed?.getAttribute('src') || embed?.getAttribute('data-href');
      if (!src || !host) return;
      const sourceNote = host;
      const link = parseLinktext(src); const file = this.app.metadataCache.getFirstLinkpathDest(link.path, host.path);
      if (file && isAttachment(file)) {
        this.embeddedContext = { path: file.path, page: referencedPage(link.subpath), host: host.path, at: Date.now() };
        this.insertionTarget = host.path;
        // Media embeds have their own native context menus and do not reliably
        // emit file-menu. Handle this surface explicitly, without inline controls.
        event.preventDefault(); event.stopPropagation();
        const menu = new Menu();
        menu.addItem(item => item.setTitle('打开原附件').setIcon('external-link').onClick(() => { void this.app.workspace.openLinkText(src, sourceNote.path, true); }));
        menu.addItem(item => item.setTitle('复制附件链接').setIcon('copy').onClick(() => { void navigator.clipboard.writeText(this.app.fileManager.generateMarkdownLink(file, sourceNote.path, link.subpath)); }));
        menu.addSeparator(); this.fileMenu(menu, file, this.embeddedContext.page); menu.showAtMouseEvent(event);
      }
    }, true);
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, view) => {
      if (!view.file) return;
      const reference = attachmentReferenceAt(editor.getValue(), editor.posToOffset(editor.getCursor()));
      if (!reference) return;
      const link = parseLinktext(reference); let path = link.path;
      try { path = decodeURIComponent(path); } catch { /* A literal % may be part of the filename. */ }
      const file = this.app.metadataCache.getFirstLinkpathDest(path, view.file.path);
      if (file && isAttachment(file)) { this.insertionTarget = view.file.path; this.fileMenu(menu, file, referencedPage(link.subpath)); }
    }));
    this.registerEvent(this.app.workspace.on('file-open', file => { if (file?.extension === 'md') this.insertionTarget = file.path; this.scheduleRefresh(); }));
    this.registerEvent(this.app.workspace.on('layout-change', () => this.scheduleRefresh()));
    this.registerEvent(this.app.workspace.on('editor-change', () => this.scheduleRefresh()));
    this.registerEvent(this.app.vault.on('modify', file => { if (file instanceof TFile) this.scheduleRefresh(); }));
    this.registerEvent(this.app.vault.on('rename', (file, old) => {
      void (async () => {
        // A folder event can arrive before Obsidian's Markdown-file cache and
        // companion indexes reflect all child paths. Resolve them after the move.
        if (file instanceof TFolder) {
          await new Promise(resolve => setTimeout(resolve, 0));
          for (const item of Object.values(this.data.attachments)) if (item.note.startsWith(`${old}/`)) item.note = file.path + item.note.slice(old.length);
        }
        const moved = file instanceof TFile ? [file] : file instanceof TFolder ? this.app.vault.getFiles().filter(child => child.path.startsWith(`${file.path}/`)) : [];
        for (const child of moved) await this.rename(child, old + child.path.slice(file.path.length));
      })().catch(error => this.error(error));
    }));
    this.registerEvent(this.app.vault.on('delete', file => { this.runners.get(file.path)?.stop(); this.scheduleRefresh(); }));
    this.registerMarkdownPostProcessor((el, context) => {
      const own = el.matches('.callout[data-callout="readacross"]') || !!el.querySelector('.callout[data-callout="readacross"]');
      if (own) el.addClass('readacross-has-translation');
      removeTranslationLinks(el);
      if (el.closest('.readacross-sidebar-body')) return;
      const info = context.getSectionInfo(el);
      if (info) {
        const lines = info.text.split('\n');
        for (let line = info.lineStart; line <= info.lineEnd; line++) if (lines[line]?.trim() === '<!-- /readacross:source -->') {
          const block = this.blockIndex(context.sourcePath, info.text)?.byEndLine.get(line);
          if (block) {
            let slots = this.errorHosts.get(el);
            if (!slots) { slots = new Map(); this.errorHosts.set(el, slots); }
            const slot = slots.get(block.id) || el.ownerDocument.createElement('div'); slots.set(block.id, slot);
            this.mountErrorSlot(slot, context.sourcePath, block.id, block.sourceHash, el);
          }
        }
      }
    }, 100);
    this.app.workspace.onLayoutReady(() => this.refreshViews());
    await this.persist();
  }

  onunload() {
    this.unloaded = true;
    for (const runner of this.runners.values()) runner.stop();
    for (const modal of this.openReviews) modal.close();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.persistTimer) clearTimeout(this.persistTimer);
    for (const [view, toolbar] of this.toolbars) { toolbar.el.remove(); view.containerEl.removeClass('readacross-translations-hidden'); }
    this.toolbars.clear(); void this.ocr?.dispose();
    this.readingPositions.clear();
    for (const slot of this.errorSlots.keys()) slot.remove();
    this.errorSlots.clear(); this.blockIndexes.clear();
    this.noteLanguages.clear();
    for (const leaf of this.app.workspace.getLeavesOfType(SIDEBAR)) leaf.detach();
    void this.persist(true);
  }
  persist(finalSnapshot = false): Promise<void> {
    if (this.unloaded && !finalSnapshot) return this.persistence.then(() => undefined, () => undefined);
    const snapshot = JSON.parse(JSON.stringify(this.data)) as PluginData;
    const shared = this.app as unknown as Record<symbol, Promise<unknown>>;
    const next = (shared[DATA_WRITES] || this.persistence).catch(() => undefined).then(() => {
      if (!this.unloaded || finalSnapshot) return this.saveData(snapshot);
    });
    shared[DATA_WRITES] = next;
    this.persistence = next;
    return next;
  }
  private schedulePersist() {
    if (this.unloaded) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => { this.persistTimer = undefined; void this.persist().catch(error => this.error(error)); }, 200);
  }
  private scheduleRefresh() {
    if (this.refreshTimer || this.unloaded) return;
    this.refreshTimer = setTimeout(() => { this.refreshTimer = undefined; this.refreshViews(); }, 100);
  }
  private error(error: unknown) { new Notice(error instanceof Error ? error.message : String(error), 7000); }
  visible(path: string) { return this.data.visibility[path] !== false; }
  refreshReadingTools() { this.scheduleRefresh(); }
  controlTask(path: string, action: 'pause' | 'resume' | 'stop') { this.runners.get(path)?.[action](); }
  async retryBlock(path: string, id: string) {
    const file = this.app.vault.getFileByPath(path); if (!file || file.extension !== 'md') return;
    try {
      const view = this.app.workspace.getLeavesOfType('markdown').find(leaf => leaf.view instanceof MarkdownView && leaf.view.file?.path === path)?.view as MarkdownView | undefined;
      const text = view?.getViewData() ?? await this.app.vault.read(file);
      const block = parseMarkdown(text).groups.find(block => block.id === id);
      if (!block) { new Notice('这一段已移除或标记发生变化，请检查原文。'); return; }
      const source = parseCompanion(text)?.source;
      const runner = this.runners.get(path) || (source ? this.runners.get(source) : undefined);
      if (runner) { if (!runner.retry(block)) new Notice('这一段正在处理，请稍候。'); return; }
      await this.translateFile(file, { blockId: id });
    } catch (error) { this.error(error); }
  }
  private blockIndex(path: string, text: string) {
    let index = this.blockIndexes.get(path);
    if (index?.text === text) return index;
    try {
      const groups = parseMarkdown(text).groups;
      const byEnd = new Map(groups.map(block => [block.sourceTo, block])); const byEndLine = new Map<number, typeof groups[number]>();
      let offset = 0;
      for (const [line, value] of text.split('\n').entries()) { offset += value.length; const block = byEnd.get(offset); if (block) byEndLine.set(line, block); offset++; }
      index = { text, byEndLine, byId: new Map(groups.map(block => [block.id, block])) }; this.blockIndexes.set(path, index); return index;
    } catch { return undefined; }
  }
  private mountErrorSlot(slot: HTMLElement, path: string, id: string, sourceHash: string, host?: HTMLElement) {
    slot.classList.add('readacross-error-slot'); slot.dataset.readacrossBlock = id;
    this.errorSlots.set(slot, { path, id, sourceHash, host });
    this.refreshErrorSlot(slot, { path, id, sourceHash, host });
  }
  private refreshErrorSlot(slot: HTMLElement, block: { path: string; id: string; sourceHash: string; host?: HTMLElement }) {
    renderBlockError(slot, block.path, block.id, currentFailure(this.data.blockFailures[block.path] || {}, block.id, block.sourceHash), (path, id) => { void this.retryBlock(path, id); });
    // Leave native sections untouched until they actually display an error.
    if (block.host) {
      if (!slot.hasChildNodes()) slot.remove();
      else if (slot.parentElement !== block.host) block.host.append(slot);
    }
  }
  sidebarMarkup(path: string, text: string) {
    const index = this.blockIndex(path, text); if (!index) return text;
    const parts: string[] = []; let offset = 0; let slot = 0;
    for (const block of index.byId.values()) {
      parts.push(text.slice(offset, block.sourceTo), `\n\n<div class="readacross-error-slot" data-readacross-slot="${slot++}"></div>\n\n`); offset = block.sourceTo;
    }
    parts.push(text.slice(offset)); return parts.join('');
  }
  annotateBlockErrors(root: HTMLElement, path: string, text: string) {
    const index = this.blockIndex(path, text); if (!index) return;
    let position = 0;
    for (const block of index.byId.values()) {
      const slot = root.querySelector<HTMLElement>('[data-readacross-slot="' + position++ + '"]');
      if (slot) this.mountErrorSlot(slot, path, block.id, block.sourceHash);
    }
  }
  private updateBlockFailure(path: string, id: string, failure?: BlockFailure) {
    if (failure) (this.data.blockFailures[path] ||= {})[id] = failure;
    else { delete this.data.blockFailures[path]?.[id]; if (!Object.keys(this.data.blockFailures[path] || {}).length) delete this.data.blockFailures[path]; }
    this.dirtyErrors.add(path); this.schedulePersist(); this.scheduleRefresh();
  }
  async resumeTask(path: string) {
    const runner = this.runners.get(path); if (runner) { runner.resume(); return; }
    const file = this.app.vault.getFileByPath(path); if (!file) { new Notice('来源文件已移除。'); return; }
    const selection = this.data.tasks[path]?.attachment;
    await this.translateFile(file, selection ? { pages: selection.pages, forceOcr: selection.forceOcr, sourceHash: selection.fingerprint } : {});
  }
  private assertRunning(path: string) { if (this.unloaded || this.data.tasks[path]?.status === 'stopped') throw new Stopped(); }
  private review(before: string, after: string): Promise<boolean> {
    const work = this.reviews.catch(() => undefined).then(() => new Promise<boolean>(resolve => {
      if (this.unloaded) { resolve(false); return; }
      const modal = new ReviewModal(this.app, before, after, value => { this.openReviews.delete(modal); resolve(value); });
      this.openReviews.add(modal); modal.open();
    }));
    this.reviews = work; return work;
  }
  private toggle(path: string) {
    this.setVisible(path, !this.visible(path));
  }
  private setVisible(path: string, visible: boolean) {
    if (this.visible(path) === visible) return;
    this.data.visibility[path] = visible;
    this.refreshViews(true, path); this.schedulePersist();
  }
  private refreshViews(refreshEditors = false, editorPath?: string) {
    if (this.unloaded) return;
    const live = new Set<MarkdownView>();
    const paths = new Set<string>();
    this.app.workspace.iterateAllLeaves(leaf => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file) return;
      live.add(view);
      paths.add(view.file.path);
      removeTranslationLinks(view.containerEl);
      const visible = this.visible(view.file.path);
      if (view.containerEl.classList.contains('readacross-translations-hidden') === visible) {
        const text = view.getViewData(); const anchor = this.readingPositions.capture(view, text);
        view.containerEl.toggleClass('readacross-translations-hidden', !visible);
        if (anchor) this.readingPositions.restore(view, text, anchor.line, anchor.block);
      }
      const cm = (view.editor as unknown as { cm?: EditorView }).cm;
      if (cm && ((refreshEditors && (!editorPath || editorPath === view.file.path)) || this.dirtyErrors.has(view.file.path))) refreshEditor(cm, !visible, refreshEditors && view.getMode() === 'source');
      if (view.getMode() === 'preview' && this.dirtyErrors.has(view.file.path)) {
        const text = view.getViewData(); const anchor = this.readingPositions.capture(view, text);
        view.previewMode.rerender(false);
        if (anchor) this.readingPositions.restore(view, text, anchor.line, anchor.block);
      }
      if (view.containerEl.offsetWidth && view.containerEl.offsetHeight) this.toolbar(view);
    });
    for (const [view, bar] of this.toolbars) if (!live.has(view)) { bar.el.remove(); this.toolbars.delete(view); }
    for (const leaf of this.app.workspace.getLeavesOfType(SIDEBAR)) if (leaf.view instanceof TranslationView) {
      leaf.view.updateStatus();
      if (leaf.view.path && this.dirtyErrors.has(leaf.view.path)) void leaf.view.show().catch(error => this.error(error));
    }
    for (const leaf of this.app.workspace.getLeavesOfType(SIDEBAR)) if (leaf.view instanceof TranslationView && leaf.view.path) paths.add(leaf.view.path);
    for (const [slot, block] of this.errorSlots) {
      if (!slot.isConnected && !paths.has(block.path)) { this.errorSlots.delete(slot); continue; }
      this.refreshErrorSlot(slot, block);
    }
    for (const path of this.blockIndexes.keys()) if (!paths.has(path)) this.blockIndexes.delete(path);
    this.noteLanguages.retain(paths);
    this.dirtyErrors.clear();
  }
  private toolbar(view: MarkdownView) {
    const file = view.file; if (!file) return;
    let controls = this.toolbars.get(view);
    if (!controls?.el.isConnected) {
      const bar = view.containerEl.ownerDocument.createElement('div'); bar.className = 'readacross-toolbar';
      const inner = bar.createDiv({ cls: 'readacross-toolbar-content' });
      const visibility = inner.createDiv({ cls: 'readacross-visibility' });
      visibility.createSpan({ text: '译文' });
      const toggle = new ToggleComponent(visibility);
      toggle.toggleEl.setAttribute('role', 'switch');
      toggle.toggleEl.setAttribute('aria-label', '显示译文');
      toggle.onChange(value => { if (view.file) this.setVisible(view.file.path, value); });
      const translate = inner.createEl('button', { cls: 'readacross-translate-action' });
      translate.onclick = () => { if (view.file) void this.translateFile(view.file); };
      const progress = inner.createSpan({ cls: 'readacross-progress', attr: { role: 'status' } });
      const pause = inner.createEl('button');
      pause.onclick = () => {
        const path = view.file?.path; if (!path) return;
        const runner = this.runners.get(path);
        if (this.data.tasks[path]?.status === 'paused') runner?.resume(); else runner?.pause();
      };
      const stop = inner.createEl('button', { text: '停止' });
      stop.onclick = () => { if (view.file) this.runners.get(view.file.path)?.stop(); };
      const settings = inner.createEl('button', { cls: 'clickable-icon readacross-settings-action', attr: { type: 'button', 'aria-label': '打开 ReadAcross 设置' } });
      setIcon(settings, 'settings'); setTooltip(settings, 'ReadAcross 设置');
      settings.onclick = () => {
        const dialog = (this.app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting;
        dialog.open(); dialog.openTabById(this.manifest.id);
      };
      controls = { el: bar, visibility, toggle, translate, progress, pause, stop };
      // The native editor fills contentEl. Adding another child makes that
      // overflow:hidden container scrollable when CodeMirror focuses a cursor,
      // clipping the toolbar. Keep it in the leaf's flex layout, above content.
      view.contentEl.before(bar); this.toolbars.set(view, controls);
    }
    const { completed, damaged, matchesTarget } = this.noteLanguages.get(file.path, view.getViewData(), this.data.settings.targetLanguage);
    // Keep the same elements while updating their state, including during a
    // focused click. Rebuilding or skipping the toolbar leaves stale controls.
    controls.el.classList.toggle('readacross-full-width', !view.contentEl.querySelector('.is-readable-line-width'));
    controls.visibility.hidden = completed === 0;
    controls.toggle.setValue(this.visible(file.path)).setDisabled(completed === 0);
    controls.toggle.toggleEl.setAttribute('aria-checked', String(this.visible(file.path)));
    controls.toggle.toggleEl.setAttribute('aria-disabled', String(completed === 0));
    controls.translate.setText(damaged ? '标记待修复' : '翻译并显示');
    controls.translate.hidden = completed > 0;
    controls.translate.disabled = damaged || this.runners.has(file.path) || this.starting.has(file.path);
    const runner = this.runners.get(file.path);
    controls.el.hidden = matchesTarget && !completed && !damaged && !runner && !this.starting.has(file.path);
    const task = this.data.tasks[file.path];
    controls.progress.hidden = !runner;
    controls.pause.hidden = controls.stop.hidden = !runner;
    controls.pause.setText(task?.status === 'paused' ? '继续' : '暂停');
    if (task) {
      controls.progress.setText(task.status === 'paused' ? '已暂停' : '正在翻译…');
      controls.progress.removeAttribute('title');
    }
  }

  private fileMenu(menu: Menu, file: TFile, page?: number) {
    if (file.extension === 'md') {
      menu.addItem(item => item.setTitle('ReadAcross：翻译／更新正文').setIcon('languages').onClick(() => { void this.translateFile(file); }));
      menu.addItem(item => item.setTitle('ReadAcross：显示／隐藏译文').onClick(() => this.toggle(file.path)));
    } else if (isAttachment(file)) {
      if (file.extension.toLowerCase() === 'pdf') {
        if (page) menu.addItem(item => item.setTitle(`ReadAcross：翻译引用页（第 ${page} 页）`).setIcon('languages').onClick(() => { void this.translateFile(file, { page }); }));
        menu.addItem(item => item.setTitle('ReadAcross：翻译指定页…').setIcon('languages').onClick(() => { void this.translateFile(file); }));
        menu.addItem(item => item.setTitle('ReadAcross：翻译整份 PDF').onClick(() => { void this.translateFile(file, { all: true }); }));
        menu.addItem(item => item.setTitle('ReadAcross：强制本地 OCR…').onClick(() => { void this.translateFile(file, { forceOcr: true }); }));
      } else menu.addItem(item => item.setTitle('ReadAcross：识别并翻译图片').setIcon('languages').onClick(() => { void this.translateFile(file); }));
      menu.addItem(item => item.setTitle('ReadAcross：查看已保存译文').setIcon('panel-right').onClick(() => { void this.viewAttachment(file); }));
    }
  }
  private async mutate(file: TFile, change: (text: string) => string | ReturnType<typeof prepareMarkdownUpdate>, guard?: () => void): Promise<string> {
    const work = (this.writes.get(file.path) || Promise.resolve()).catch(() => undefined).then(async () => {
      if (this.unloaded || this.app.vault.getFileByPath(file.path) !== file) throw new Error('目标笔记已关闭或移除，未写入。');
      guard?.();
      let editorView: MarkdownView | undefined;
      const readers: MarkdownView[] = [];
      this.app.workspace.iterateAllLeaves(leaf => {
        if (leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) {
          if (leaf.view.getMode() === 'source') editorView = leaf.view; else readers.push(leaf.view);
        }
      });
      const apply = (before: string) => {
        const update = change(before); const after = typeof update === 'string' ? update : update.text;
        if (after !== before && readers.length) {
          const changes = documentChanges(before, after, typeof update === 'string' ? undefined : update.changes);
          for (const view of readers) {
            const anchor = this.readingPositions.capture(view, before);
            if (anchor) this.readingPositions.restore(view, after, mapReadingLine(before, after, anchor.line, changes), anchor.block);
          }
        }
        return update;
      };
      if (editorView) {
        const editor = editorView.editor; const update = apply(editor.getValue()); const after = typeof update === 'string' ? update : update.text;
        updateEditor((editor as unknown as { cm: EditorView }).cm, after, typeof update === 'string' ? undefined : update.changes);
        // Flush a previously failed save too, even when the next mutation is a
        // no-op (for example, retrying a complete block still held in memory).
        await editorView.save();
        // Native editor extensions may normalize Markdown (for example, add a
        // blank line before a table). Fingerprint the actual saved preparation.
        return editor.getValue();
      }
      return this.app.vault.process(file, text => { const update = apply(text); return typeof update === 'string' ? update : update.text; });
    });
    this.writes.set(file.path, work);
    try { const result = await work; this.scheduleRefresh(); return result; }
    finally { if (this.writes.get(file.path) === work) this.writes.delete(file.path); }
  }
  private configured() {
    const s = this.data.settings;
    if (!s.model.trim() || !s.targetLanguage.trim()) throw new Error('请先在 ReadAcross 设置中填写模型和目标语言。');
    let endpoint: URL;
    try { endpoint = new URL(s.baseUrl); } catch { throw new Error('请先设置绝对地址的模型接口。'); }
    if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('模型接口仅支持 HTTP／HTTPS。');
    if (s.outputTokens < 256 || s.contextTokens * 0.8 <= s.outputTokens + 512) throw new Error('请求上限设置不匹配，请在高级设置中恢复默认后重试。');
    return { ...s };
  }
  async testConnection(): Promise<void> {
    const settings = this.configured();
    const transport = new ObsidianTransport(settings, this.app.secretStorage.getSecret(settings.secretId) || '');
    // Use the same transport and shared limit as translation, without reading a
    // note, creating a task or retrying failures against a paid service.
    await this.modelRequests.run(() => transport.request('Hello.', `Translate into ${settings.targetLanguage}. Return only the translated sentence.`, 128), async () => {
      if (this.unloaded) throw new Stopped();
    });
  }
  async translateFile(file: TFile, options: AttachmentOptions = {}) {
    if (this.runners.has(file.path)) { new Notice('该文件已有翻译任务，可通过任务控件继续或停止。'); return; }
    if (this.starting.has(file.path)) return;
    this.starting.add(file.path); this.scheduleRefresh();
    try {
      if (file.extension === 'md') await this.translateMarkdown(file, options.blockId);
      else if (isAttachment(file)) await this.translateAttachment(file, options);
      else new Notice('首版支持 Markdown、PDF、PNG、JPEG 和 WebP。');
    } catch (error) { if (!(error instanceof Stopped)) this.error(error); }
    finally { this.starting.delete(file.path); this.scheduleRefresh(); }
  }
  private async translateMarkdown(file: TFile, blockId?: string) {
    const settings = this.configured();
    const prepared = await this.mutate(file, prepareMarkdownUpdate);
    const parsed = parseMarkdown(prepared);
    for (const block of parsed.groups) if ((!blockId || block.id === blockId) && !needsTranslation(block, settings.targetLanguage, settings.model, configurationKey(settings)) && this.data.blockFailures[file.path]?.[block.id]) this.updateBlockFailure(file.path, block.id);
    const groups = parsed.groups.filter(group => (!blockId || group.id === blockId) && needsTranslation(group, settings.targetLanguage, settings.model, configurationKey(settings)));
    this.data.visibility[file.path] = true; this.refreshViews(true, file.path);
    if (!groups.length) {
      const task = this.data.tasks[file.path];
      if (task && task.status !== 'running' && task.status !== 'paused') { task.status = 'complete'; task.failed = 0; task.errors = []; task.saved = task.total = parseMarkdown(prepared).groups.filter(group => group.entry).length; }
      if (!blockId) new Notice('正文译文已是最新；显示译文不会重新调用模型。'); this.schedulePersist(); return;
    }
    await this.run(file.path, groups, async (block, translation) => {
      let result: ReturnType<typeof writeTranslation> | undefined;
      await this.mutate(file, text => { result = writeTranslation(text, block, translation, settings.targetLanguage, settings.model, undefined, configurationKey(settings)); return result.text; }, () => this.assertRunning(file.path));
      if (result?.result === 'manual' && result.previous !== undefined) {
        const before = result.previous;
        const accept = await this.review(before, translation);
        if (!accept || this.unloaded || this.data.tasks[file.path]?.status === 'stopped') return false;
        await this.mutate(file, text => { result = writeTranslation(text, block, translation, settings.targetLanguage, settings.model, fingerprint(before), configurationKey(settings)); return result.text; }, () => this.assertRunning(file.path));
      }
      return result?.result === 'saved';
    }, settings);
  }
  private async run(path: string, blocks: AsyncIterable<SourceBlock> | SourceBlock[], save: (block: SourceBlock, translation: string) => Promise<boolean>, settings: ModelSettings, attachment?: TaskState['attachment'], notePath = path) {
    const task: TaskState = { id: crypto.randomUUID(), path, status: 'running', total: 0, saved: 0, failed: 0, errors: [], attachment };
    this.data.tasks[path] = task;
    const transport = new ObsidianTransport(settings, this.app.secretStorage.getSecret(settings.secretId) || '');
    const runner = new TranslationRunner(settings, transport, { save }, task, state => {
      this.data.tasks[path] = { ...state, errors: [...state.errors] };
      this.status.setText(state.status === 'running' ? 'ReadAcross · 翻译中' : state.status === 'paused' ? 'ReadAcross · 已暂停' : 'ReadAcross');
      this.schedulePersist(); this.scheduleRefresh();
    }, undefined, this.modelRequests, progress => {
      const old = this.data.blockFailures[notePath]?.[progress.block.id];
      if (progress.status === 'failed') this.updateBlockFailure(notePath, progress.block.id, { sourceHash: progress.block.sourceHash, message: progress.message || '这一段暂时未能完成翻译。' });
      else if (progress.status === 'saved') { if (old) this.updateBlockFailure(notePath, progress.block.id); }
      else if (old && !old.retrying) this.updateBlockFailure(notePath, progress.block.id, { ...old, retrying: true });
    });
    this.runners.set(path, runner);
    try {
      this.status.title = runner.estimated ? '当前模型使用保守 token 估算，超限会缩小重试。' : '当前模型使用匹配的 token 编码。';
      const final = await runner.run(blocks);
      if (!this.unloaded && final.failed && !Object.keys(this.data.blockFailures[notePath] || {}).length && final.errors.length) new Notice(final.errors[0], 7000);
    } finally {
      this.runners.delete(path);
      for (const [id, failure] of Object.entries(this.data.blockFailures[notePath] || {})) if (failure.retrying) this.updateBlockFailure(notePath, id, { ...failure, retrying: false });
      await this.persist(); this.scheduleRefresh();
    }
  }

  private async findCompanion(file: TFile, hash?: string): Promise<{ note: TFile; text: string; meta: NonNullable<ReturnType<typeof parseCompanion>> } | undefined> {
    const indexed = this.data.attachments[file.path];
    const candidates = new Set([indexed?.note, `${file.path}.readacross.md`, ...(hash ? [`${file.path}.readacross-${hash.slice(0, 8)}.md`] : []),
      ...this.app.vault.getMarkdownFiles().filter(note => /\.readacross(?:-[a-f0-9]{8})?\.md$/.test(note.name)).map(note => note.path)].filter((p): p is string => !!p));
    for (const path of candidates) {
      const note = this.app.vault.getFileByPath(path); if (!note) continue;
      const text = await this.app.vault.read(note); const meta = parseCompanion(text);
      if (meta?.source === file.path && (!hash || meta.fingerprint === hash)) return { note, text, meta };
    }
  }
  private async companion(file: TFile, hash: string): Promise<{ note: TFile; id: string; existing: string }> {
    const found = await this.findCompanion(file, hash);
    if (found) {
      this.data.attachments[file.path] = { path: file.path, note: found.note.path, fingerprint: hash };
      return { note: found.note, id: found.meta.id, existing: found.text };
    }
    // A changed binary gets a versioned note; past OCR corrections and manual
    // translations remain available rather than being overwritten in place.
    let id = crypto.randomUUID(); let path = `${file.path}.readacross.md`;
    for (let attempt = 0; this.app.vault.getAbstractFileByPath(path); attempt++) {
      if (attempt >= 8) throw new Error('无法为关联笔记分配唯一名称，现有文件保持完整。');
      if (attempt) id = crypto.randomUUID();
      path = `${file.path}.readacross-${id.slice(0, 8)}.md`;
    }
    const existing = companionHeader(id, file.path, hash);
    const note = await this.app.vault.create(path, existing);
    this.data.attachments[file.path] = { path: file.path, note: note.path, fingerprint: hash };
    await this.persist(); return { note, id, existing };
  }
  private async translateAttachment(file: TFile, options: AttachmentOptions) {
    const settings = this.configured();
    const data = await this.app.vault.readBinary(file);
    const hash = await binaryFingerprint(data);
    if (options.sourceHash && options.sourceHash !== hash) throw new Error('附件内容已变化；请从附件菜单重新选择翻译范围，旧结果已保留。');
    const version = { mtime: file.stat.mtime, size: file.stat.size, path: file.path };
    const doc = file.extension.toLowerCase() === 'pdf' ? await openPdf(data) : undefined;
    try {
      let pages: number[] = [];
      if (doc) {
        let input = options.pages?.length ? options.pages.join(',') : options.all ? '全部' : options.page ? String(options.page) : null;
        if (input === null) input = await new Promise<string | null>(resolve => new TextPrompt(this.app, options.forceOcr ? '选择本地 OCR 页码' : '翻译 PDF 页码', `共 ${doc.numPages} 页；输入 1、1-3、1,3-5 或「全部」。`, options.page ? String(options.page) : '全部', resolve).open());
        if (input === null) return;
        pages = parsePages(input, doc.numPages);
      }
      const { note, id, existing } = await this.companion(file, hash);
      const old = parseMarkdown(existing).groups;
      this.data.visibility[note.path] = true;
      await this.showSidebar(note.path);
      const checkpoint = async () => {
        const task = this.data.tasks[file.path];
        if (this.unloaded || task?.status === 'stopped') throw new Stopped();
        while (this.data.tasks[file.path]?.status === 'paused') { await new Promise(resolve => setTimeout(resolve, 100)); if (this.unloaded) throw new Stopped(); }
        this.assertRunning(file.path);
        const current = this.app.vault.getFileByPath(version.path);
        if (current !== file || file.stat.mtime !== version.mtime || file.stat.size !== version.size) throw new Error('原附件已变化，本次结果未写入。请重新翻译以生成对应版本。');
      };
      const plugin = this;
      async function* pending(): AsyncGenerator<SourceBlock> {
        if (doc) {
          for (const page of pages) {
            await checkpoint();
            const saved = old.find(group => group.id === `${id}-p-${page}`);
            if (saved && !options.forceOcr) {
              const block = { ...saved, locator: { type: 'pdf' as const, page } };
              if (needsTranslation(saved, settings.targetLanguage, settings.model, configurationKey(settings))) yield block;
              continue;
            }
            for await (const block of pdfBlocks(doc, [page], id, file.name, plugin.ocr, !!options.forceOcr, checkpoint, message => plugin.status.setText(message))) {
              await checkpoint();
              await plugin.mutate(note, text => {
                const group = parseMarkdown(text).groups.find(group => group.id === block.id);
                if (!group) return appendAttachmentBlock(text, block);
                // Force OCR is explicit, but corrected source text still needs
                // a review instead of a silent replacement.
                if (group.sourceHash !== block.sourceHash) throw new Error(`第 ${page} 页已有识别原文；为保护人工校对，请在双语笔记中修改原文后更新正文。`);
                return text;
              }, () => plugin.assertRunning(file.path));
              if (!saved || needsTranslation(saved, settings.targetLanguage, settings.model, configurationKey(settings))) yield block;
            }
          }
        } else {
          const saved = old.find(group => group.id === `${id}-image`);
          if (saved) { if (needsTranslation(saved, settings.targetLanguage, settings.model, configurationKey(settings))) yield { ...saved, locator: saved.entry?.meta.locator || { type: 'image' } }; return; }
          await checkpoint();
          const result = await plugin.ocr.recognize(plugin.app.vault.getResourcePath(file));
          await checkpoint();
          if (!result.text) { new Notice('未检出文字，原图保持原样。'); return; }
          const block = sourceBlock(result.text.replace(/<!--\s*\/?readacross:/gi, '&lt;!-- readacross:'), { type: 'image', regions: result.regions }, file.name, `${id}-image`);
          await plugin.mutate(note, text => appendAttachmentBlock(text, block), () => plugin.assertRunning(file.path));
          yield block;
        }
      }
      await this.run(file.path, pending(), async (block, translated) => {
        await checkpoint();
        let result: ReturnType<typeof writeTranslation> | undefined;
        await this.mutate(note, text => { result = writeTranslation(text, block, translated, settings.targetLanguage, settings.model, undefined, configurationKey(settings)); return result.text; }, () => this.assertRunning(file.path));
        if (result?.result === 'manual' && result.previous !== undefined) {
          const before = result.previous;
          const accept = await this.review(before, translated);
          await checkpoint(); if (!accept) return false;
          await this.mutate(note, text => { result = writeTranslation(text, block, translated, settings.targetLanguage, settings.model, fingerprint(before), configurationKey(settings)); return result.text; }, () => this.assertRunning(file.path));
        }
        await this.showSidebar(note.path);
        return result?.result === 'saved';
      }, settings, { pages, forceOcr: !!options.forceOcr, fingerprint: hash }, note.path);
    } finally { await doc?.destroy(); }
  }
  private async showSidebar(path: string, warning = '') {
    let leaf: WorkspaceLeaf | undefined = this.app.workspace.getLeavesOfType(SIDEBAR)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false) || this.app.workspace.getLeaf('split', 'vertical');
      await leaf.setViewState({ type: SIDEBAR, active: false });
    }
    if (leaf.view instanceof TranslationView) await leaf.view.show(path, warning);
    await this.app.workspace.revealLeaf(leaf);
  }
  async viewAttachment(file: TFile) {
    try {
      const hash = await binaryFingerprint(await this.app.vault.readBinary(file));
      const found = await this.findCompanion(file, hash) || await this.findCompanion(file);
      if (!found) { new Notice('此附件尚无已保存译文，请从附件菜单主动翻译。'); return; }
      this.data.attachments[file.path] = { path: file.path, note: found.note.path, fingerprint: found.meta.fingerprint };
      this.schedulePersist(); await this.showSidebar(found.note.path, found.meta.fingerprint === hash ? '' : '原附件内容已变化：当前显示历史译文，页码尚未重新校验。请重新翻译生成当前版本。');
    } catch (error) { this.error(error); }
  }
  async insertAttachmentLink(note: TFile) {
    try {
      const host = this.insertionTarget ? this.app.vault.getFileByPath(this.insertionTarget) : null;
      if (!host || host.extension !== 'md' || host.path === note.path) { new Notice('请先打开要插入的 Markdown 笔记，再点击插入。'); return; }
      const link = `\n\n${this.app.fileManager.generateMarkdownLink(note, host.path, undefined, '附件双语笔记')}\n`;
      await this.mutate(host, text => text + link);
      new Notice('已在目标笔记末尾插入双语笔记链接。');
    } catch (error) { this.error(error); }
  }
  private async rename(file: TFile, old: string) {
    this.runners.get(old)?.stop();
    if (old in this.data.visibility) { this.data.visibility[file.path] = this.data.visibility[old]; delete this.data.visibility[old]; }
    if (this.data.blockFailures[old]) { this.data.blockFailures[file.path] = this.data.blockFailures[old]; delete this.data.blockFailures[old]; }
    for (const block of this.errorSlots.values()) if (block.path === old) block.path = file.path;
    if (this.data.tasks[old]) { const task = this.data.tasks[old]; this.data.tasks[file.path] = { ...task, path: file.path, status: ['running', 'paused'].includes(task.status) ? 'interrupted' : task.status }; delete this.data.tasks[old]; }
    for (const item of Object.values(this.data.attachments)) if (item.note === old) item.note = file.path;
    const attachment = this.data.attachments[old];
    if (attachment) {
      delete this.data.attachments[old]; attachment.path = file.path; this.data.attachments[file.path] = attachment;
    }
    if (isAttachment(file)) {
      // Update historical binary versions as well as the currently indexed note.
      const related = new Set([attachment?.note, ...this.app.vault.getMarkdownFiles().filter(note => /\.readacross(?:-[a-f0-9]{8})?\.md$/.test(note.name)).map(note => note.path)]);
      for (const path of related) {
        const note = path ? this.app.vault.getFileByPath(path) : null;
        if (note && parseCompanion(await this.app.vault.read(note))?.source === old) await this.mutate(note, text => renameCompanionSource(text, old, file.path));
      }
    }
    if (this.insertionTarget === old) this.insertionTarget = file.path;
    await this.persist(); this.scheduleRefresh();
  }
}
