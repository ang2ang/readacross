import { Component, MarkdownRenderer, MarkdownView, Menu, Notice, Plugin, TFile, TFolder, ToggleComponent, parseLinktext, setIcon, setTooltip, type WorkspaceLeaf } from 'obsidian';
import type { EditorView } from '@codemirror/view';
import { DEFAULT_DATA, DEFAULT_SETTINGS, configurationKey, fingerprint, sourceBlock } from './types';
import type { BlockFailure, ModelSettings, PluginData, SaveOutcome, SourceBlock, TaskState } from './types';
import { appendAttachmentBlock, attachmentReferenceAt, companionHeader, exportBilingualMarkdown, extractBlocks, hasLegacyMarkers, needsTranslation, parseCompanion, parseMarkdown, prepareMarkdownUpdate, renameCompanionSource, stripLegacyMarkers, stripTranslationLinks, writeTranslation, type ExtractedBlock } from './markdown';
import { RequestLimiter, TranslationRunner, Stopped } from './runner';
import { ObsidianTransport, isLocalEndpoint } from './transport';
import { LocalOcr, binaryFingerprint, isAttachment, openPdf, parsePages, pdfBlocks, referencedPage } from './attachments';
import { documentChanges, livePreviewExtension, refreshEditor, updateEditor } from './editor';
import { mapReadingLine, ReadingPositions } from './reading';
import { currentFailure, renderBlockError } from './block-errors';
import { NoteLanguageCache } from './note-language';
import { TranslationStore, storedNeedsTranslation } from './store';
import { ReadAcrossSettings, ReviewModal, SIDEBAR, TextPrompt, TranslationView } from './ui';

interface AttachmentOptions { page?: number; pages?: number[]; all?: boolean; forceOcr?: boolean; sourceHash?: string; blockId?: string; force?: boolean; onlyFailed?: boolean }
interface ToolbarControls {
  el: HTMLElement;
  visibility: HTMLElement;
  toggle: ToggleComponent;
  translate: HTMLButtonElement;
  progress: HTMLSpanElement;
  progressDot: HTMLSpanElement;
  progressLabel: HTMLSpanElement;
  retryFailed: HTMLButtonElement;
  resumePartial: HTMLButtonElement;
  pause: HTMLButtonElement;
  stop: HTMLButtonElement;
}
interface ReadingSlotState {
  path: string;
  id: string;
  sourceHash: string;
  host: HTMLElement;
  cleanup?: () => void;
}
const DATA_WRITES = Symbol.for('readacross.pending-data-writes');

function removeTranslationLinks(el: HTMLElement) {
  const containers = [
    ...el.querySelectorAll<HTMLElement>('.callout[data-callout="readacross"] .callout-content, .readacross-translation'),
  ];
  if (el.matches('.callout[data-callout="readacross"]')) {
    const content = el.querySelector<HTMLElement>('.callout-content');
    if (content) containers.unshift(content);
  } else if (el.matches('.readacross-translation')) {
    containers.unshift(el);
  }
  for (const box of containers) for (const link of box.querySelectorAll('a')) link.replaceWith(...link.childNodes);
}

export default class ReadAcrossPlugin extends Plugin {
  data: PluginData = DEFAULT_DATA();
  store!: TranslationStore;
  private runners = new Map<string, TranslationRunner>();
  private remoteRequests = new RequestLimiter(2);
  private localRequests = new RequestLimiter(1);
  private starting = new Set<string>();
  private writes = new Map<string, Promise<unknown>>();
  private persistence: Promise<unknown> = Promise.resolve();
  private toolbars = new Map<MarkdownView, ToolbarControls>();
  private readingPositions = new ReadingPositions();
  private readingSlots = new Map<HTMLElement, ReadingSlotState>();
  private readingHosts = new WeakMap<HTMLElement, Map<string, HTMLElement>>();
  private errorSlots = new Map<HTMLElement, { path: string; id: string; sourceHash: string; host?: HTMLElement }>();
  private errorHosts = new WeakMap<HTMLElement, Map<string, HTMLElement>>();
  private blockIndexes = new Map<string, { text: string; byEndLine: Map<number, ReturnType<typeof parseMarkdown>['groups'][number]>; byId: Map<string, ReturnType<typeof parseMarkdown>['groups'][number]> }>();
  private extractedIndexes = new Map<string, { text: string; blocks: ExtractedBlock[]; byId: Map<string, ExtractedBlock> }>();
  private dirtyErrors = new Set<string>();
  private dirtyTranslations = new Set<string>();
  private activeBlocks = new Map<string, Set<string>>();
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

  private pluginDir(): string {
    return this.manifest.dir || `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }

  private limiterFor(baseUrl: string): RequestLimiter {
    return isLocalEndpoint(baseUrl) ? this.localRequests : this.remoteRequests;
  }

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
    this.store = new TranslationStore(this.app, this.pluginDir());
    this.status = this.addStatusBarItem();
    this.status.addClass('readacross-status'); this.status.setText('ReadAcross');
    this.ocr = new LocalOcr(this.app, this.pluginDir(), message => this.status.setText(message));
    this.registerView(SIDEBAR, leaf => new TranslationView(leaf, this));
    this.registerEditorExtension(livePreviewExtension(
      path => this.visible(path),
      path => this.data.blockFailures[path] || {},
      (path, id) => { void this.retryBlock(path, id, true); },
      (path, block) => this.store.getEntry(path, block)?.translation,
      (container, path, markdown) => this.renderTranslationInto(container, path, markdown),
      (path, id) => !!this.activeBlocks.get(path)?.has(id),
    ));
    this.addSettingTab(new ReadAcrossSettings(this.app, this));
    this.addCommand({ id: 'translate-current-note', name: '翻译／更新当前正文', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile(); if (file?.extension !== 'md') return false;
      if (!checking) void this.translateFile(file); return true;
    } });
    this.addCommand({ id: 'toggle-translations', name: '显示／隐藏当前正文译文', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile(); if (file?.extension !== 'md') return false;
      if (!checking) this.toggle(file.path); return true;
    } });
    this.addCommand({ id: 'clean-legacy-markers', name: '迁移旧版译文并还原纯净原文', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile(); if (file?.extension !== 'md') return false;
      if (!checking) void this.cleanLegacyNote(file); return true;
    } });
    this.addCommand({ id: 'clear-note-translations', name: '清除当前笔记译文缓存', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile(); if (file?.extension !== 'md') return false;
      if (!checking) void this.clearNoteTranslations(file); return true;
    } });
    this.addCommand({ id: 'export-bilingual-copy', name: '导出当前笔记的双语副本', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile(); if (file?.extension !== 'md') return false;
      if (!checking) void this.exportBilingualCopy(file); return true;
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
      const value = editor.getValue();
      const offset = editor.posToOffset(editor.getCursor());
      const reference = attachmentReferenceAt(value, offset);
      if (reference) {
        const link = parseLinktext(reference); let path = link.path;
        try { path = decodeURIComponent(path); } catch { /* A literal % may be part of the filename. */ }
        const file = this.app.metadataCache.getFirstLinkpathDest(path, view.file.path);
        if (file && isAttachment(file)) { this.insertionTarget = view.file.path; this.fileMenu(menu, file, referencedPage(link.subpath)); return; }
      }
      if (view.file.extension === 'md') {
        const block = hasLegacyMarkers(value)
          ? (() => { try { return parseMarkdown(value).groups.find(group => offset >= group.from && offset <= group.to); } catch { return undefined; } })()
          : this.extractedIndex(view.file.path, value).blocks.find(item => offset >= item.from && offset <= item.to);
        if (block) {
          const notePath = view.file.path;
          menu.addItem(item => item.setTitle('ReadAcross：翻译／重试此段').setIcon('rotate-cw').onClick(() => { void this.retryBlock(notePath, block.id, true); }));
        }
      }
    }));
    this.registerEvent(this.app.workspace.on('file-open', file => {
      if (file?.extension === 'md') { this.insertionTarget = file.path; this.ensureStoreLoaded(file.path); }
      this.scheduleRefresh();
    }));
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
    this.registerEvent(this.app.vault.on('delete', file => {
      this.runners.get(file.path)?.stop();
      void this.store.remove(file.path).catch(() => undefined);
      delete this.data.visibility[file.path];
      delete this.data.tasks[file.path];
      delete this.data.blockFailures[file.path];
      delete this.data.attachments[file.path];
      this.blockIndexes.delete(file.path);
      this.extractedIndexes.delete(file.path);
      this.activeBlocks.delete(file.path);
      this.schedulePersist();
      this.scheduleRefresh();
    }));
    this.registerMarkdownPostProcessor((el, context) => {
      // Never recurse into our own non-invasive translation widgets or sidebar.
      if (el.closest('.readacross-translation, .readacross-sidebar-body')) return;
      const own = el.matches('.callout[data-callout="readacross"]') || !!el.querySelector('.callout[data-callout="readacross"]');
      if (own) el.addClass('readacross-has-translation');
      removeTranslationLinks(el);
      const info = context.getSectionInfo(el);
      if (!info) return;
      if (hasLegacyMarkers(info.text)) {
        const lines = info.text.split(/\r?\n/);
        for (let line = info.lineStart; line <= info.lineEnd; line++) if (lines[line]?.trim() === '<!-- /readacross:source -->') {
          const block = this.blockIndex(context.sourcePath, info.text)?.byEndLine.get(line);
          if (block) {
            let slots = this.errorHosts.get(el);
            if (!slots) { slots = new Map(); this.errorHosts.set(el, slots); }
            const slot = slots.get(block.id) || el.ownerDocument.createElement('div'); slots.set(block.id, slot);
            this.mountErrorSlot(slot, context.sourcePath, block.id, block.sourceHash, el);
          }
        }
        return;
      }
      // Clean non-invasive note: map rendered sections to virtual AST blocks.
      this.ensureStoreLoaded(context.sourcePath);
      const index = this.extractedIndex(context.sourcePath, info.text);
      for (const block of index.blocks) {
        if (block.lineEnd < info.lineStart || block.lineEnd > info.lineEnd) continue;
        let slots = this.readingHosts.get(el);
        if (!slots) { slots = new Map(); this.readingHosts.set(el, slots); }
        const slot = slots.get(block.id) || el.ownerDocument.createElement('div');
        slots.set(block.id, slot);
        this.mountReadingSlot(slot, context.sourcePath, block.id, block.sourceHash, el);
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
    for (const [slot, state] of this.readingSlots) { state.cleanup?.(); slot.remove(); }
    this.readingSlots.clear();
    for (const slot of this.errorSlots.keys()) slot.remove();
    this.errorSlots.clear(); this.blockIndexes.clear(); this.extractedIndexes.clear(); this.activeBlocks.clear();
    this.noteLanguages.clear();
    for (const leaf of this.app.workspace.getLeavesOfType(SIDEBAR)) leaf.detach();
    void this.store?.flush();
    void this.persist(true);
  }

  private ensureStoreLoaded(path: string) {
    if (!path || this.store.isLoaded(path)) return;
    void this.store.load(path).then(record => {
      if (this.unloaded) return;
      if (Object.keys(record.entries).length) {
        this.dirtyTranslations.add(path);
        this.scheduleRefresh();
      }
    }).catch(() => undefined);
  }

  private renderTranslationInto(container: HTMLElement, path: string, markdown: string): () => void {
    const component = new Component();
    component.load();
    let disposed = false;
    void MarkdownRenderer.render(this.app, markdown, container, path, component).then(() => {
      if (!disposed) removeTranslationLinks(container);
    }).catch(() => {
      if (!disposed && !container.hasChildNodes()) container.createEl('p', { text: markdown });
    });
    return () => { disposed = true; component.unload(); };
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

  async retryBlock(path: string, id: string, force = true) {
    const file = this.app.vault.getFileByPath(path); if (!file || file.extension !== 'md') return;
    try {
      const view = this.app.workspace.getLeavesOfType('markdown').find(leaf => leaf.view instanceof MarkdownView && leaf.view.file?.path === path)?.view as MarkdownView | undefined;
      const text = view?.getViewData() ?? await this.app.vault.read(file);
      const block: SourceBlock | undefined = hasLegacyMarkers(text)
        ? parseMarkdown(text).groups.find(group => group.id === id)
        : this.extractedIndex(path, text).byId.get(id);
      if (!block) { new Notice('这一段已移除或原文已变化，请重新翻译当前笔记。'); return; }
      const source = parseCompanion(text)?.source;
      const runner = this.runners.get(path) || (source ? this.runners.get(source) : undefined);
      if (runner) {
        if (runner.isPaused) { new Notice('当前任务已暂停，请先点击「继续」后再重试。'); return; }
        if (!runner.retry(block)) new Notice('这一段正在处理，请稍候。');
        return;
      }
      if (this.starting.has(path)) { new Notice('正在准备翻译任务，请稍候。'); return; }
      await this.translateFile(file, { blockId: id, force });
    } catch (error) { this.error(error); }
  }

  private blockIndex(path: string, text: string) {
    let index = this.blockIndexes.get(path);
    if (index?.text === text) return index;
    try {
      const groups = parseMarkdown(text).groups;
      const byEnd = new Map(groups.map(block => [block.sourceTo, block])); const byEndLine = new Map<number, typeof groups[number]>();
      let offset = 0;
      for (const [line, rawLine] of text.split('\n').entries()) {
        const cleanLen = rawLine.endsWith('\r') ? rawLine.length - 1 : rawLine.length;
        const block = byEnd.get(offset + cleanLen) || byEnd.get(offset + rawLine.length);
        if (block) byEndLine.set(line, block);
        offset += rawLine.length + 1;
      }
      index = { text, byEndLine, byId: new Map(groups.map(block => [block.id, block])) }; this.blockIndexes.set(path, index); return index;
    } catch { return undefined; }
  }

  private extractedIndex(path: string, text: string) {
    let index = this.extractedIndexes.get(path);
    if (index?.text === text) return index;
    const blocks = extractBlocks(text);
    index = { text, blocks, byId: new Map(blocks.map(block => [block.id, block])) };
    this.extractedIndexes.set(path, index);
    return index;
  }

  private mountReadingSlot(slot: HTMLElement, path: string, id: string, sourceHash: string, host: HTMLElement) {
    slot.classList.add('readacross-block-slot'); slot.dataset.readacrossBlock = id;
    const existing = this.readingSlots.get(slot);
    const state: ReadingSlotState = existing
      ? Object.assign(existing, { path, id, sourceHash, host })
      : { path, id, sourceHash, host };
    this.readingSlots.set(slot, state);
    this.refreshReadingSlot(slot, state);
  }

  private refreshReadingSlot(slot: HTMLElement, state: ReadingSlotState) {
    if (!this.visible(state.path)) {
      if (slot.dataset.readacrossSlotState || slot.parentElement) {
        state.cleanup?.(); state.cleanup = undefined;
        slot.dataset.readacrossSlotState = '';
        slot.dataset.readacrossErrorState = '';
        slot.replaceChildren();
        slot.remove();
      }
      return;
    }
    const entry = this.store.getEntry(state.path, { id: state.id, sourceHash: state.sourceHash });
    const active = !!this.activeBlocks.get(state.path)?.has(state.id);
    if (active) {
      const signature = 'l:running';
      if (slot.dataset.readacrossSlotState !== signature) {
        state.cleanup?.(); state.cleanup = undefined;
        slot.dataset.readacrossSlotState = signature;
        slot.dataset.readacrossErrorState = '';
        slot.replaceChildren();
        const box = slot.ownerDocument.createElement('div');
        box.className = 'readacross-block-loading';
        box.setAttribute('role', 'status');
        const dot = slot.ownerDocument.createElement('span'); dot.className = 'readacross-pulse-dot'; dot.setAttribute('aria-hidden', 'true');
        const label = slot.ownerDocument.createElement('span'); label.textContent = '正在翻译这一段…';
        box.append(dot, label);
        slot.append(box);
      }
      if (slot.parentElement !== state.host) state.host.append(slot);
      return;
    }
    if (entry) {
      const signature = 't:' + entry.translation;
      if (slot.dataset.readacrossSlotState !== signature) {
        state.cleanup?.(); state.cleanup = undefined;
        slot.dataset.readacrossSlotState = signature;
        slot.dataset.readacrossErrorState = '';
        slot.replaceChildren();
        const box = slot.ownerDocument.createElement('div');
        box.className = 'readacross-translation';
        slot.append(box);
        state.cleanup = this.renderTranslationInto(box, state.path, entry.translation);
      }
      if (slot.parentElement !== state.host) state.host.append(slot);
      return;
    }
    const failure = currentFailure(this.data.blockFailures[state.path] || {}, state.id, state.sourceHash);
    if (failure) {
      const signature = 'e:' + JSON.stringify(failure);
      if (slot.dataset.readacrossSlotState !== signature) {
        state.cleanup?.(); state.cleanup = undefined;
        slot.dataset.readacrossSlotState = signature;
        slot.dataset.readacrossErrorState = '';
        renderBlockError(slot, state.path, state.id, failure, (p, bid) => { void this.retryBlock(p, bid, true); });
      }
      if (slot.parentElement !== state.host) state.host.append(slot);
      return;
    }
    if (slot.dataset.readacrossSlotState || slot.parentElement) {
      state.cleanup?.(); state.cleanup = undefined;
      slot.dataset.readacrossSlotState = '';
      slot.dataset.readacrossErrorState = '';
      slot.replaceChildren();
      slot.remove();
    }
  }

  private mountErrorSlot(slot: HTMLElement, path: string, id: string, sourceHash: string, host?: HTMLElement) {
    slot.classList.add('readacross-error-slot'); slot.dataset.readacrossBlock = id;
    this.errorSlots.set(slot, { path, id, sourceHash, host });
    this.refreshErrorSlot(slot, { path, id, sourceHash, host });
  }
  private refreshErrorSlot(slot: HTMLElement, block: { path: string; id: string; sourceHash: string; host?: HTMLElement }) {
    const failure = !block.host || this.visible(block.path)
      ? currentFailure(this.data.blockFailures[block.path] || {}, block.id, block.sourceHash)
      : undefined;
    renderBlockError(slot, block.path, block.id, failure, (path, id) => { void this.retryBlock(path, id); });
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
    this.dirtyTranslations.add(path);
    this.refreshViews(true, path); this.schedulePersist();
  }
  private refreshViews(refreshEditors = false, editorPath?: string) {
    if (this.unloaded) return;
    const live = new Set<MarkdownView>();
    const paths = new Set<string>();
    const anchors = new Map<MarkdownView, { text: string; anchor: NonNullable<ReturnType<ReadingPositions['capture']>> }>();
    this.app.workspace.iterateAllLeaves(leaf => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file) return;
      live.add(view);
      const path = view.file.path;
      paths.add(path);
      this.ensureStoreLoaded(path);
      removeTranslationLinks(view.containerEl);
      const visible = this.visible(path);
      const togglingHidden = view.containerEl.classList.contains('readacross-translations-hidden') === visible;
      const changedSlots = this.dirtyTranslations.has(path) || this.dirtyErrors.has(path) || togglingHidden;
      if (changedSlots && view.getMode() === 'preview') {
        const text = view.getViewData();
        const anchor = this.readingPositions.capture(view, text);
        if (anchor) anchors.set(view, { text, anchor });
      }
      if (togglingHidden) view.containerEl.toggleClass('readacross-translations-hidden', !visible);
      const cm = (view.editor as unknown as { cm?: EditorView }).cm;
      const shouldRefreshCm = (refreshEditors && (!editorPath || editorPath === path))
        || this.dirtyErrors.has(path)
        || this.dirtyTranslations.has(path);
      if (cm && shouldRefreshCm) refreshEditor(cm, !visible, refreshEditors && view.getMode() === 'source');
      if (view.getMode() === 'preview' && this.dirtyErrors.has(path) && hasLegacyMarkers(view.getViewData())) {
        view.previewMode.rerender(false);
      }
      if (view.containerEl.offsetWidth && view.containerEl.offsetHeight) this.toolbar(view);
    });
    for (const [view, bar] of this.toolbars) if (!live.has(view)) { bar.el.remove(); this.toolbars.delete(view); }
    for (const leaf of this.app.workspace.getLeavesOfType(SIDEBAR)) if (leaf.view instanceof TranslationView) {
      leaf.view.updateStatus();
      if (leaf.view.path && this.dirtyErrors.has(leaf.view.path)) void leaf.view.show().catch(error => this.error(error));
    }
    for (const leaf of this.app.workspace.getLeavesOfType(SIDEBAR)) if (leaf.view instanceof TranslationView && leaf.view.path) paths.add(leaf.view.path);
    for (const [slot, state] of this.readingSlots) {
      if (!state.host.isConnected && !paths.has(state.path)) {
        state.cleanup?.(); slot.remove(); this.readingSlots.delete(slot); continue;
      }
      this.refreshReadingSlot(slot, state);
    }
    for (const [slot, block] of this.errorSlots) {
      if (!slot.isConnected && !paths.has(block.path)) { this.errorSlots.delete(slot); continue; }
      this.refreshErrorSlot(slot, block);
    }
    for (const [view, { text, anchor }] of anchors) {
      this.readingPositions.restore(view, text, anchor.line, anchor.block);
    }
    for (const path of this.blockIndexes.keys()) if (!paths.has(path)) this.blockIndexes.delete(path);
    for (const path of this.extractedIndexes.keys()) if (!paths.has(path)) this.extractedIndexes.delete(path);
    this.store.dropMemory(paths);
    this.noteLanguages.retain(paths);
    this.dirtyErrors.clear();
    this.dirtyTranslations.clear();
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
      const progressDot = progress.createSpan({ cls: 'readacross-pulse-dot', attr: { 'aria-hidden': 'true' } });
      const progressLabel = progress.createSpan();
      const retryFailed = inner.createEl('button', { text: '重试失败', cls: 'readacross-retry-failed-action' });
      retryFailed.onclick = () => { if (view.file) void this.translateFile(view.file, { onlyFailed: true, force: true }); };
      const resumePartial = inner.createEl('button', { text: '继续翻译', cls: 'readacross-translate-action' });
      resumePartial.onclick = () => { if (view.file) void this.translateFile(view.file); };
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
      controls = { el: bar, visibility, toggle, translate, progress, progressDot, progressLabel, retryFailed, resumePartial, pause, stop };
      // The native editor fills contentEl. Adding another child makes that
      // overflow:hidden container scrollable when CodeMirror focuses a cursor,
      // clipping the toolbar. Keep it in the leaf's flex layout, above content.
      view.contentEl.before(bar); this.toolbars.set(view, controls);
    }
    const text = view.getViewData();
    const isLegacy = hasLegacyMarkers(text);
    const totalBlocks = isLegacy ? 0 : this.extractedIndex(file.path, text).blocks.length;
    const storedCount = !isLegacy && this.store.hasAny(file.path)
      ? this.store.countMatching(file.path, this.extractedIndex(file.path, text).blocks)
      : 0;
    const { completed, damaged, matchesTarget } = this.noteLanguages.get(file.path, text, this.data.settings.targetLanguage, storedCount);
    const failedCount = Object.keys(this.data.blockFailures[file.path] || {}).length;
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
    const task = this.data.tasks[file.path];
    const hasPartial = !runner && !this.starting.has(file.path) && !damaged && completed > 0 && failedCount === 0
      && ((task?.status === 'stopped' || task?.status === 'interrupted') || (!isLegacy && totalBlocks > 0 && completed < totalBlocks));
    controls.el.hidden = matchesTarget && !completed && !damaged && !runner && !this.starting.has(file.path) && failedCount === 0;
    const showRunning = !!runner || this.starting.has(file.path);
    const showFailed = !showRunning && failedCount > 0;
    controls.progress.hidden = !showRunning && !showFailed;
    controls.progress.classList.toggle('is-running', showRunning && task?.status !== 'paused');
    controls.progress.classList.toggle('is-error', showFailed);
    controls.progressDot.hidden = !showRunning || task?.status === 'paused';
    controls.retryFailed.hidden = !showFailed;
    controls.resumePartial.hidden = !hasPartial;
    controls.pause.hidden = controls.stop.hidden = !runner;
    controls.pause.setText(task?.status === 'paused' ? '继续' : '暂停');
    if (showRunning) {
      const done = task ? task.saved + task.failed : 0;
      const total = task?.total || totalBlocks;
      const ratio = total > 0 ? ` ${done}/${total}` : '';
      controls.progressLabel.setText(task?.status === 'paused' ? `已暂停${ratio}` : `正在翻译${ratio}…`);
      controls.progress.removeAttribute('title');
    } else if (showFailed) {
      controls.progressLabel.setText(`${failedCount} 段失败`);
      controls.progress.title = '可点击「重试失败」，或在对应失败段落下方单独点击「重试」。';
    }
  }

  private fileMenu(menu: Menu, file: TFile, page?: number) {
    if (file.extension === 'md') {
      menu.addItem(item => item.setTitle('ReadAcross：翻译／更新正文').setIcon('languages').onClick(() => { void this.translateFile(file); }));
      menu.addItem(item => item.setTitle('ReadAcross：显示／隐藏译文').onClick(() => this.toggle(file.path)));
      menu.addItem(item => item.setTitle('ReadAcross：导出双语副本').setIcon('copy').onClick(() => { void this.exportBilingualCopy(file); }));
      menu.addItem(item => item.setTitle('ReadAcross：迁移旧版标记并还原原文').setIcon('eraser').onClick(() => { void this.cleanLegacyNote(file); }));
      menu.addItem(item => item.setTitle('ReadAcross：清除译文缓存').setIcon('trash').onClick(() => { void this.clearNoteTranslations(file); }));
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

  async cleanLegacyNote(file: TFile) {
    if (this.runners.has(file.path)) { new Notice('请先停止当前翻译任务再清理标记。'); return; }
    try {
      const current = this.currentNoteText(file) ?? await this.app.vault.read(file);
      if (!hasLegacyMarkers(current)) { new Notice('当前笔记已是纯净原文，没有旧版 ReadAcross 标记。'); return; }
      const { cleanText, importedEntries, recoveredFromDamage } = stripLegacyMarkers(current);
      if (importedEntries.length) await this.store.setMany(file.path, importedEntries);
      await this.mutate(file, () => cleanText);
      delete this.data.blockFailures[file.path];
      this.dirtyTranslations.add(file.path);
      this.dirtyErrors.add(file.path);
      this.schedulePersist();
      this.refreshViews(true, file.path);
      new Notice(
        recoveredFromDamage
          ? '已清理损坏的旧版标记并还原正文内容。'
          : importedEntries.length
            ? `已还原纯净原文，并保留 ${importedEntries.length} 段已有译文到独立缓存。`
            : '已清理旧版标记并还原纯净原文。',
      );
    } catch (error) { this.error(error); }
  }

  async clearNoteTranslations(file: TFile) {
    if (this.runners.has(file.path)) { new Notice('请先停止当前翻译任务再清除译文。'); return; }
    try {
      await this.store.clear(file.path);
      delete this.data.blockFailures[file.path];
      delete this.data.tasks[file.path];
      this.dirtyTranslations.add(file.path);
      this.dirtyErrors.add(file.path);
      this.schedulePersist();
      this.refreshViews(true, file.path);
      new Notice('已清除当前笔记的译文缓存（原笔记保持不变）。');
    } catch (error) { this.error(error); }
  }

  async exportBilingualCopy(file: TFile) {
    try {
      await this.store.load(file.path);
      const text = this.currentNoteText(file) ?? await this.app.vault.read(file);
      const clean = hasLegacyMarkers(text) ? stripLegacyMarkers(text).cleanText : text;
      const blocks = extractBlocks(clean);
      const count = this.store.countMatching(file.path, blocks);
      if (!count) { new Notice('当前笔记暂无已缓存的译文可导出。'); return; }
      const bilingual = exportBilingualMarkdown(clean, block => this.store.getEntry(file.path, block));
      const base = file.path.replace(/\.md$/i, '');
      let target = `${base}.bilingual.md`;
      for (let index = 2; this.app.vault.getAbstractFileByPath(target); index++) target = `${base}.bilingual-${index}.md`;
      const created = await this.app.vault.create(target, bilingual);
      await this.app.workspace.getLeaf('tab').openFile(created);
      new Notice(`已导出双语副本：${created.name}`);
    } catch (error) { this.error(error); }
  }

  private currentNoteText(file: TFile): string | undefined {
    const leaf = this.app.workspace.getLeavesOfType('markdown').find(item => item.view instanceof MarkdownView && item.view.file?.path === file.path);
    return leaf?.view instanceof MarkdownView ? leaf.view.getViewData() : undefined;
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
        await editorView.save();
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
    await this.limiterFor(settings.baseUrl).run(() => transport.request('Hello.', `Translate into ${settings.targetLanguage}. Return only the translated sentence.`, 128), async () => {
      if (this.unloaded) throw new Stopped();
    });
  }
  async translateFile(file: TFile, options: AttachmentOptions = {}) {
    if (this.runners.has(file.path)) { new Notice('该文件已有翻译任务，可通过任务控件继续或停止。'); return; }
    if (this.starting.has(file.path)) return;
    this.starting.add(file.path); this.scheduleRefresh();
    try {
      if (file.extension === 'md') await this.translateMarkdown(file, options.blockId, !!options.force, !!options.onlyFailed);
      else if (isAttachment(file)) await this.translateAttachment(file, options);
      else new Notice('首版支持 Markdown、PDF、PNG、JPEG 和 WebP。');
    } catch (error) { if (!(error instanceof Stopped)) this.error(error); }
    finally { this.starting.delete(file.path); this.scheduleRefresh(); }
  }
  private async translateMarkdown(file: TFile, blockId?: string, force = false, onlyFailed = false) {
    const settings = this.configured();
    const text = this.currentNoteText(file) ?? await this.app.vault.read(file);
    // Attachment companion notes and unmigrated legacy notes keep inline markup
    // until migrated; all standard Markdown notes use non-invasive storage.
    if (parseCompanion(text) || hasLegacyMarkers(text)) {
      await this.translateLegacyMarkdown(file, settings, blockId, force, onlyFailed);
      return;
    }
    await this.store.load(file.path);
    const configKey = configurationKey(settings);
    const blocks = extractBlocks(text);
    const failedIds = onlyFailed ? new Set(Object.keys(this.data.blockFailures[file.path] || {})) : undefined;
    for (const block of blocks) {
      if (!force && (!blockId || block.id === blockId) && (!failedIds || failedIds.has(block.id))
        && !storedNeedsTranslation(this.store.getEntry(file.path, block), block, settings.targetLanguage, settings.model, configKey)
        && this.data.blockFailures[file.path]?.[block.id]) {
        this.updateBlockFailure(file.path, block.id);
      }
    }
    const pending = blocks.filter(block => {
      if (blockId && block.id !== blockId) return false;
      if (failedIds && !failedIds.has(block.id)) return false;
      return force || storedNeedsTranslation(this.store.getEntry(file.path, block), block, settings.targetLanguage, settings.model, configKey);
    });
    this.data.visibility[file.path] = true;
    this.dirtyTranslations.add(file.path);
    this.refreshViews(true, file.path);
    if (!pending.length) {
      const remainingFailures = Object.keys(this.data.blockFailures[file.path] || {}).length;
      const task = this.data.tasks[file.path];
      if (task && task.status !== 'running' && task.status !== 'paused') {
        task.failed = remainingFailures;
        task.status = remainingFailures ? 'failed' : 'complete';
        if (!remainingFailures) task.errors = [];
        task.saved = task.total = this.store.countMatching(file.path, blocks);
      }
      if (!blockId) new Notice('正文译文已是最新；显示译文不会重新调用模型。');
      this.schedulePersist();
      return;
    }
    await this.run(file.path, pending, async (block, translation): Promise<SaveOutcome> => {
      this.assertRunning(file.path);
      const latestText = this.currentNoteText(file) ?? await this.app.vault.read(file);
      const latestBlocks = extractBlocks(latestText);
      const match = latestBlocks.find(item => item.id === block.id && item.sourceHash === block.sourceHash)
        || latestBlocks.find(item => item.sourceHash === block.sourceHash);
      if (!match) return 'conflict';
      const cleaned = stripTranslationLinks(translation).trim();
      await this.store.setEntry(file.path, {
        id: match.id,
        sourceHash: match.sourceHash,
        translation: cleaned,
        language: settings.targetLanguage,
        model: settings.model,
        configuration: configKey,
        created: new Date().toISOString(),
      });
      this.dirtyTranslations.add(file.path);
      this.refreshViews(true, file.path);
      return 'saved';
    }, settings, undefined, file.path, !!blockId || onlyFailed);
  }

  private async translateLegacyMarkdown(file: TFile, settings: ModelSettings, blockId?: string, force = false, onlyFailed = false) {
    const prepared = await this.mutate(file, prepareMarkdownUpdate);
    const parsed = parseMarkdown(prepared);
    const configKey = configurationKey(settings);
    const failedIds = onlyFailed ? new Set(Object.keys(this.data.blockFailures[file.path] || {})) : undefined;
    for (const block of parsed.groups) if (!force && (!blockId || block.id === blockId) && (!failedIds || failedIds.has(block.id)) && !needsTranslation(block, settings.targetLanguage, settings.model, configKey) && this.data.blockFailures[file.path]?.[block.id]) this.updateBlockFailure(file.path, block.id);
    const groups = parsed.groups.filter(group => {
      if (blockId && group.id !== blockId) return false;
      if (failedIds && !failedIds.has(group.id)) return false;
      return force || needsTranslation(group, settings.targetLanguage, settings.model, configKey);
    });
    this.data.visibility[file.path] = true; this.refreshViews(true, file.path);
    if (!groups.length) {
      const remainingFailures = Object.keys(this.data.blockFailures[file.path] || {}).length;
      const task = this.data.tasks[file.path];
      if (task && task.status !== 'running' && task.status !== 'paused') {
        task.failed = remainingFailures;
        task.status = remainingFailures ? 'failed' : 'complete';
        if (!remainingFailures) task.errors = [];
        task.saved = task.total = parseMarkdown(prepared).groups.filter(group => group.entry).length;
      }
      if (!blockId) new Notice('正文译文已是最新；显示译文不会重新调用模型。'); this.schedulePersist(); return;
    }
    await this.run(file.path, groups, async (block, translation): Promise<SaveOutcome> => {
      let result: ReturnType<typeof writeTranslation> | undefined;
      await this.mutate(file, text => { result = writeTranslation(text, block, translation, settings.targetLanguage, settings.model, undefined, configKey); return result.text; }, () => this.assertRunning(file.path));
      if (result?.result === 'manual' && result.previous !== undefined) {
        const before = result.previous;
        const accept = await this.review(before, translation);
        if (this.unloaded || this.data.tasks[file.path]?.status === 'stopped') throw new Stopped();
        if (!accept) return 'skipped';
        await this.mutate(file, text => { result = writeTranslation(text, block, translation, settings.targetLanguage, settings.model, fingerprint(before), configKey); return result.text; }, () => this.assertRunning(file.path));
      }
      return result?.result === 'saved' ? 'saved' : 'conflict';
    }, settings, undefined, file.path, !!blockId);
  }

  private async run(
    path: string,
    blocks: AsyncIterable<SourceBlock> | SourceBlock[],
    save: (block: SourceBlock, translation: string) => Promise<SaveOutcome>,
    settings: ModelSettings,
    attachment?: TaskState['attachment'],
    notePath = path,
    preserveOtherFailures = false,
  ) {
    const task: TaskState = { id: crypto.randomUUID(), path, status: 'running', total: 0, saved: 0, failed: 0, errors: [], attachment };
    this.data.tasks[path] = task;
    const transport = new ObsidianTransport(settings, this.app.secretStorage.getSecret(settings.secretId) || '');
    const runner = new TranslationRunner(settings, transport, { save }, task, state => {
      this.data.tasks[path] = { ...state, errors: [...state.errors] };
      const done = state.saved + state.failed;
      const ratio = state.total > 0 ? ` ${done}/${state.total}` : '';
      this.status.setText(state.status === 'running' ? `ReadAcross · 翻译中${ratio}` : state.status === 'paused' ? `ReadAcross · 已暂停${ratio}` : 'ReadAcross');
      this.schedulePersist(); this.scheduleRefresh();
    }, undefined, this.limiterFor(settings.baseUrl), progress => {
      const active = this.activeBlocks.get(notePath) || new Set<string>();
      if (progress.status === 'running') {
        active.add(progress.block.id);
        this.activeBlocks.set(notePath, active);
        this.dirtyTranslations.add(notePath);
        this.refreshViews(true, notePath);
      } else if (progress.status === 'saved' || progress.status === 'failed') {
        if (active.delete(progress.block.id)) {
          if (!active.size) this.activeBlocks.delete(notePath);
          this.dirtyTranslations.add(notePath);
          this.scheduleRefresh();
        }
      }
      const old = this.data.blockFailures[notePath]?.[progress.block.id];
      if (progress.status === 'failed') this.updateBlockFailure(notePath, progress.block.id, { sourceHash: progress.block.sourceHash, message: progress.message || '这一段暂时未能完成翻译。' });
      else if (progress.status === 'saved') { if (old) this.updateBlockFailure(notePath, progress.block.id); }
      else if (old && !old.retrying) this.updateBlockFailure(notePath, progress.block.id, { ...old, retrying: true });
    }, isLocalEndpoint(settings.baseUrl) ? 1 : 2);
    this.runners.set(path, runner);
    try {
      this.status.title = runner.estimated ? '当前模型使用保守 token 估算，超限会缩小重试。' : '当前模型使用匹配的 token 编码。';
      const final = await runner.run(blocks);
      if (preserveOtherFailures && final.status === 'complete') {
        const remaining = Object.keys(this.data.blockFailures[notePath] || {}).length;
        if (remaining > 0) {
          this.data.tasks[path] = { ...this.data.tasks[path], failed: remaining, status: 'failed' };
        }
      }
      if (!this.unloaded && final.failed && !Object.keys(this.data.blockFailures[notePath] || {}).length && final.errors.length) new Notice(final.errors[0], 7000);
    } finally {
      this.runners.delete(path);
      if (this.activeBlocks.delete(notePath)) this.dirtyTranslations.add(notePath);
      for (const [id, failure] of Object.entries(this.data.blockFailures[notePath] || {})) if (failure.retrying) this.updateBlockFailure(notePath, id, { ...failure, retrying: false });
      await this.persist(); this.refreshViews(true, notePath);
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
      await this.run(file.path, pending(), async (block, translated): Promise<SaveOutcome> => {
        await checkpoint();
        let result: ReturnType<typeof writeTranslation> | undefined;
        await this.mutate(note, text => { result = writeTranslation(text, block, translated, settings.targetLanguage, settings.model, undefined, configurationKey(settings)); return result.text; }, () => this.assertRunning(file.path));
        if (result?.result === 'manual' && result.previous !== undefined) {
          const before = result.previous;
          const accept = await this.review(before, translated);
          await checkpoint(); if (!accept) return 'skipped';
          await this.mutate(note, text => { result = writeTranslation(text, block, translated, settings.targetLanguage, settings.model, fingerprint(before), configurationKey(settings)); return result.text; }, () => this.assertRunning(file.path));
        }
        await this.showSidebar(note.path);
        return result?.result === 'saved' ? 'saved' : 'conflict';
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
    await this.store.rename(old, file.path);
    if (old in this.data.visibility) { this.data.visibility[file.path] = this.data.visibility[old]; delete this.data.visibility[old]; }
    if (this.data.blockFailures[old]) { this.data.blockFailures[file.path] = this.data.blockFailures[old]; delete this.data.blockFailures[old]; }
    for (const block of this.errorSlots.values()) if (block.path === old) block.path = file.path;
    for (const state of this.readingSlots.values()) if (state.path === old) state.path = file.path;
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
