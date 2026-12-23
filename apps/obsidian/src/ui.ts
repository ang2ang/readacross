import { App, Component, ItemView, MarkdownRenderer, Modal, PluginSettingTab, Setting, WorkspaceLeaf } from 'obsidian';
import type ReadAcrossPlugin from './main';
import type { PromptStyle } from '@readacross/core';
import { parseCompanion } from './markdown';
import { DEFAULT_SETTINGS } from './types';

export const SIDEBAR = 'readacross-translation';
export class TranslationView extends ItemView {
  path?: string;
  private rendered = '';
  private renderComponent?: Component;
  private progressEl?: HTMLElement;
  private statusText?: HTMLSpanElement;
  private pauseButton?: HTMLButtonElement;
  private stopButton?: HTMLButtonElement;
  private resumeButton?: HTMLButtonElement;
  private sourcePath?: string;
  private warning = '';
  constructor(leaf: WorkspaceLeaf, private plugin: ReadAcrossPlugin) { super(leaf); }
  getViewType() { return SIDEBAR; }
  getDisplayText() { return 'ReadAcross 译文'; }
  getIcon() { return 'languages'; }
  async onOpen() { await this.show(); }
  async show(path = this.path, warning = '') {
    const file = path ? this.app.vault.getFileByPath(path) : null;
    const text = file ? await this.app.vault.cachedRead(file) : '';
    if (path === this.path && text === this.rendered && warning === this.warning && this.contentEl.childElementCount) { this.updateStatus(); return; }
    const scroll = path === this.path ? this.contentEl.scrollTop : 0;
    this.path = path; this.rendered = text; this.warning = warning;
    if (this.renderComponent) this.removeChild(this.renderComponent);
    this.renderComponent = this.addChild(new Component());
    this.contentEl.empty(); this.contentEl.addClass('readacross-sidebar');
    this.progressEl = undefined; this.statusText = undefined; this.pauseButton = undefined; this.stopButton = undefined; this.resumeButton = undefined;
    const header = this.contentEl.createDiv({ cls: 'readacross-sidebar-header' });
    header.createEl('strong', { text: '翻译阅读' });
    const close = header.createEl('button', { text: '收起译文' }); close.onclick = () => this.leaf.detach();
    if (!file) { this.contentEl.createEl('p', { text: '从 PDF／图片菜单选择翻译，或查看已保存译文。' }); return; }
    if (warning) this.contentEl.createEl('p', { text: warning, cls: 'readacross-source-warning' });
    this.sourcePath = parseCompanion(text)?.source;
    if (this.sourcePath && !this.app.vault.getFileByPath(this.sourcePath)) this.contentEl.createEl('p', { text: '来源附件已移除；已保存的识别原文和译文仍可阅读。' });
    this.progressEl = this.contentEl.createDiv({ cls: 'readacross-sidebar-progress' });
    this.statusText = this.progressEl.createEl('span', { attr: { role: 'status' } });
    this.pauseButton = this.progressEl.createEl('button', { attr: { type: 'button' } });
    this.pauseButton.onclick = () => {
      if (!this.sourcePath) return;
      const status = this.plugin.data.tasks[this.sourcePath]?.status;
      this.plugin.controlTask(this.sourcePath, status === 'paused' ? 'resume' : 'pause');
    };
    this.stopButton = this.progressEl.createEl('button', { text: '停止', attr: { type: 'button' } });
    this.stopButton.onclick = () => { if (this.sourcePath) this.plugin.controlTask(this.sourcePath, 'stop'); };
    this.resumeButton = this.progressEl.createEl('button', { text: '继续翻译', attr: { type: 'button' } });
    this.resumeButton.onclick = () => { if (this.sourcePath) void this.plugin.resumeTask(this.sourcePath); };
    this.updateStatus();
    const actions = this.contentEl.createDiv({ cls: 'readacross-sidebar-actions' });
    const open = actions.createEl('button', { text: '打开双语笔记' }); open.onclick = () => { void this.app.workspace.getLeaf('tab').openFile(file); };
    const insert = actions.createEl('button', { text: '插入笔记' }); insert.onclick = () => { void this.plugin.insertAttachmentLink(file); };
    const body = this.contentEl.createDiv({ cls: 'readacross-sidebar-body markdown-rendered' });
    await MarkdownRenderer.render(this.app, this.plugin.sidebarMarkup(file.path, text), body, file.path, this.renderComponent);
    this.plugin.annotateBlockErrors(body, file.path, text);
    this.contentEl.scrollTop = scroll;
  }
  updateStatus() {
    if (!this.progressEl || !this.sourcePath || !this.statusText || !this.pauseButton || !this.stopButton || !this.resumeButton) return;
    const state = this.plugin.data.tasks[this.sourcePath];
    const active = state?.status === 'running' || state?.status === 'paused';
    const interrupted = state?.status === 'interrupted';
    // Update controls in-place so clicking Pause/Resume keeps focus AND
    // immediately reflects the new button label.
    this.progressEl.hidden = !active && !interrupted;
    this.statusText.hidden = !active;
    if (active) this.statusText.setText(state.status === 'paused' ? '已暂停' : '正在翻译…');
    this.pauseButton.hidden = !active;
    if (active) this.pauseButton.setText(state.status === 'paused' ? '继续' : '暂停');
    this.stopButton.hidden = !active;
    this.resumeButton.hidden = !interrupted;
  }
}

export class TextPrompt extends Modal {
  private settled = false;
  constructor(app: App, private title: string, private description: string, private initial: string, private resolve: (value: string | null) => void) { super(app); }
  onOpen() {
    this.titleEl.setText(this.title);
    this.contentEl.createEl('p', { text: this.description });
    let value = this.initial;
    new Setting(this.contentEl).setName('页码／范围').addText(text => text.setValue(value).onChange(input => { value = input; }));
    new Setting(this.contentEl).addButton(button => button.setButtonText('取消').onClick(() => this.close())).addButton(button => button.setButtonText('开始').setCta().onClick(() => { this.settled = true; this.resolve(value); this.close(); }));
  }
  onClose() { if (!this.settled) this.resolve(null); this.contentEl.empty(); }
}
export class ReviewModal extends Modal {
  private settled = false;
  constructor(app: App, private before: string, private after: string, private resolve: (accept: boolean) => void) { super(app); }
  onOpen() {
    this.titleEl.setText('保留人工修订，或接受新译文');
    this.contentEl.createEl('p', { text: '当前译文经过人工修改。请比较两份内容，只有接受后才会替换。' });
    const grid = this.contentEl.createDiv({ cls: 'readacross-review' });
    for (const [name, text] of [['当前译文', this.before], ['新译文', this.after]]) { const column = grid.createDiv(); column.createEl('h3', { text: name }); column.createEl('pre', { text }); }
    new Setting(this.contentEl).addButton(button => button.setButtonText('保留当前译文').onClick(() => this.close())).addButton(button => button.setButtonText('接受新译文').setCta().onClick(() => { this.settled = true; this.resolve(true); this.close(); }));
  }
  onClose() { if (!this.settled) this.resolve(false); this.contentEl.empty(); }
}

export class ReadAcrossSettings extends PluginSettingTab {
  private advancedOpen = false;
  constructor(app: App, private plugin: ReadAcrossPlugin) { super(app, plugin); }
  display() {
    const { containerEl } = this; containerEl.empty(); containerEl.addClass('readacross-settings');
    const content = containerEl.createDiv({ cls: 'readacross-settings-content' });
    content.createEl('h2', { text: 'ReadAcross' });
    content.createEl('p', { text: '设置翻译服务，选择适合你的阅读方式。译文独立保存，不修改原始笔记。', cls: 'readacross-settings-intro' });
    const s = this.plugin.data.settings;
    const section = (title: string) => { const el = content.createDiv({ cls: 'readacross-settings-section' }); el.createEl('h3', { text: title }); return el; };
    const service = section('翻译服务');
    const text = (name: string, key: 'baseUrl' | 'model', description: string, placeholder: string) => new Setting(service).setName(name).setDesc(description).addText(control => {
      control.inputEl.setAttribute('aria-label', name);
      control.setPlaceholder(placeholder).setValue(s[key]).onChange(value => { s[key] = value.trim(); void this.plugin.persist(); });
    });
    text('服务地址', 'baseUrl', 'OpenAI 兼容接口；本地 Ollama 可填 http://localhost:11434/v1，云端可填 https://ollama.com/v1。', 'http://localhost:11434/v1');
    text('模型名称', 'model', '填写服务商或本地模型名称（例如 translategemma:4b）。', '选择的翻译模型');
    const keySetting = new Setting(service).setName('API 密钥').setDesc('安全保存在 Obsidian 中，本地服务可留空。');
    const hasSecret = () => !!this.app.secretStorage.getSecret(s.secretId);
    keySetting.addText(control => {
      control.inputEl.type = 'password'; control.inputEl.autocomplete = 'off';
      control.inputEl.setAttribute('aria-label', 'API 密钥');
      control.setPlaceholder(hasSecret() ? '已保存，输入新密钥可替换' : '输入 API 密钥（本地可留空）').onChange(value => {
        const trimmed = value.trim();
        // Avoid silently wiping a saved key if the user types and clears input;
        // provide an explicit Clear action instead.
        if (trimmed) this.app.secretStorage.setSecret(s.secretId, trimmed);
      });
    });
    if (hasSecret()) {
      keySetting.addButton(button => button.setButtonText('清除').onClick(() => {
        this.app.secretStorage.setSecret(s.secretId, '');
        this.display();
      }));
    }
    const connection = new Setting(service).setName('连接检查').setDesc('发送一句测试文字，不读取笔记。');
    connection.addButton(button => button.setButtonText('测试连接').onClick(async () => {
      button.setDisabled(true).setButtonText('正在测试…'); connection.descEl.setAttribute('role', 'status');
      connection.setDesc('正在检查服务地址、模型和密钥…');
      try { await this.plugin.testConnection(); connection.setDesc('连接成功，可以开始翻译。'); }
      catch (error) { connection.setDesc(error instanceof Error ? error.message : String(error)); }
      finally { button.setDisabled(false).setButtonText('测试连接'); }
    }));
    const reading = section('翻译与阅读');
    const languages: Record<string, string> = { 简体中文: '简体中文', 繁體中文: '繁體中文', English: 'English', 日本語: '日本語', 한국어: '한국어', Français: 'Français', Deutsch: 'Deutsch', Español: 'Español', Português: 'Português', Italiano: 'Italiano', Русский: 'Русский', العربية: 'العربية' };
    if (!(s.targetLanguage in languages)) languages[s.targetLanguage] = s.targetLanguage;
    new Setting(reading).setName('目标语言').addDropdown(control => {
      control.selectEl.setAttribute('aria-label', '目标语言');
      control.addOptions(languages).setValue(s.targetLanguage).onChange(value => { s.targetLanguage = value; void this.plugin.persist(); this.plugin.refreshReadingTools(); });
    });
    let custom: Setting;
    new Setting(reading).setName('翻译风格').addDropdown(control => {
      control.selectEl.setAttribute('aria-label', '翻译风格');
      control.addOptions({ General: '通用', Academic: '学术', Philosophical: '哲学', Create: '文学', Custom: '自定义' }).setValue(s.promptStyle).onChange(value => { s.promptStyle = value as PromptStyle; custom.settingEl.hidden = value !== 'Custom'; void this.plugin.persist(); });
    });
    custom = new Setting(reading).setName('翻译要求').addTextArea(control => {
      control.inputEl.setAttribute('aria-label', '翻译要求');
      control.setValue(s.customPrompt).setPlaceholder('例如：保留专业术语，使用自然的中文。').onChange(value => { s.customPrompt = value; void this.plugin.persist(); });
    });
    custom.settingEl.hidden = s.promptStyle !== 'Custom';
    reading.createEl('p', { text: '长笔记会自动分段翻译，译文单独缓存，关闭显示即恢复原笔记视图。', cls: 'readacross-settings-note' });
    const advanced = content.createEl('details', { cls: 'readacross-settings-advanced' });
    advanced.open = this.advancedOpen;
    advanced.addEventListener('toggle', () => { if (advanced.isConnected) this.advancedOpen = advanced.open; });
    advanced.createEl('summary', { text: '高级设置' });
    advanced.createEl('p', { text: '通常无需修改。仅当翻译服务要求特定的请求上限时调整。', cls: 'readacross-settings-note' });
    const budgetWarning = advanced.createEl('p', { cls: 'readacross-settings-warning' });
    const validateBudget = () => {
      const invalid = s.outputTokens < 256 || s.contextTokens < 2048 || s.contextTokens * 0.8 <= s.outputTokens + 512;
      budgetWarning.hidden = !invalid;
      if (invalid) budgetWarning.setText('上下文上限需大于输出上限的 1.25 倍并保留余量（如 8192 / 2048）。');
    };
    for (const [name, key] of [['上下文上限（tokens）', 'contextTokens'], ['输出上限（tokens）', 'outputTokens']] as const) {
      const min = key === 'contextTokens' ? 2048 : 256;
      const item = new Setting(advanced).setName(name);
      item.addText(control => {
        control.inputEl.type = 'number'; control.inputEl.min = String(min);
        control.inputEl.setAttribute('aria-label', name);
        control.setValue(String(s[key])).onChange(value => {
          const number = Number(value);
          if (Number.isInteger(number) && number >= min) {
            s[key] = number; item.setDesc(''); void this.plugin.persist(); validateBudget();
          } else {
            item.setDesc(`请输入不小于 ${min} 的整数（未保存）。`);
          }
        });
      });
    }
    validateBudget();
    new Setting(advanced).setName('文本计数方式').addDropdown(control => {
      control.selectEl.setAttribute('aria-label', '文本计数方式');
      control.addOptions({ auto: '自动', estimate: '保守估算', cl100k_base: 'cl100k_base', o200k_base: 'o200k_base' }).setValue(s.tokenizer).onChange(value => { s.tokenizer = value as typeof s.tokenizer; void this.plugin.persist(); });
    });
    new Setting(advanced).setName('默认请求参数').addButton(button => button.setButtonText('恢复默认').onClick(() => {
      s.contextTokens = DEFAULT_SETTINGS.contextTokens; s.outputTokens = DEFAULT_SETTINGS.outputTokens; s.tokenizer = DEFAULT_SETTINGS.tokenizer;
      void this.plugin.persist(); this.advancedOpen = true; this.display();
    }));
    content.createEl('p', { text: '只有主动翻译时才会发送文字。图片先在本机识别，原始图片不会发送给翻译服务。', cls: 'readacross-settings-footer' });
  }
}
