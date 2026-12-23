import type { PromptStyle } from '@readacross/core';

export type Locator = { type: 'markdown' } | { type: 'pdf'; page: number } | { type: 'image'; regions?: Rect[] };
export interface Rect { x: number; y: number; width: number; height: number }
export interface SourceBlock {
  id: string;
  text: string;
  sourceHash: string;
  context: string;
  locator: Locator;
}
export interface BlockMeta {
  version: 1;
  id: string;
  sourceHash: string;
  generatedHash: string;
  language: string;
  model: string;
  created: string;
  locator: Locator;
  configuration?: string;
}
export interface TranslationEntry { meta: BlockMeta; original: string; translation: string }
export interface StoredBlockTranslation {
  id: string;
  sourceHash: string;
  translation: string;
  language: string;
  model: string;
  configuration?: string;
  created: string;
  manual?: boolean;
}
export interface NoteTranslationFile {
  version: 1;
  path: string;
  updated: string;
  entries: Record<string, StoredBlockTranslation>;
}
export interface ModelSettings {
  baseUrl: string;
  model: string;
  secretId: string;
  targetLanguage: string;
  promptStyle: PromptStyle;
  customPrompt: string;
  contextTokens: number;
  outputTokens: number;
  tokenizer: 'auto' | 'cl100k_base' | 'o200k_base' | 'estimate';
  temperature: number;
}
export interface PluginData {
  settings: ModelSettings;
  visibility: Record<string, boolean>;
  tasks: Record<string, TaskState>;
  blockFailures: Record<string, Record<string, BlockFailure>>;
  attachments: Record<string, { path: string; note: string; fingerprint: string }>;
}
export interface BlockFailure { sourceHash: string; message: string; retrying?: boolean }
export interface BlockProgress { block: SourceBlock; status: 'queued' | 'running' | 'saved' | 'failed'; message?: string }
export interface TaskState {
  id: string;
  path: string;
  status: 'running' | 'paused' | 'stopped' | 'complete' | 'failed' | 'interrupted';
  total: number;
  saved: number;
  failed: number;
  errors: string[];
  attachment?: { pages: number[]; forceOcr: boolean; fingerprint: string };
}
export interface SourceAdapter { extract(): AsyncIterable<SourceBlock> }
export type SaveOutcome = boolean | 'saved' | 'skipped' | 'conflict';
export interface TranslationWriter { save(block: SourceBlock, translation: string): Promise<SaveOutcome> }
export interface TranslationTransport { request(text: string, system: string, outputTokens: number): Promise<string> }
export const DEFAULT_SETTINGS: ModelSettings = {
  baseUrl: 'https://api.deepseek.com/v1', model: '', secretId: 'readacross-api-key',
  targetLanguage: '简体中文', promptStyle: 'General', customPrompt: '',
  contextTokens: 8192, outputTokens: 2048, tokenizer: 'auto', temperature: 0.2,
};
export const DEFAULT_DATA = (): PluginData => ({ settings: { ...DEFAULT_SETTINGS }, visibility: {}, tasks: {}, blockFailures: {}, attachments: {} });
export function configurationKey(settings: ModelSettings) {
  return fingerprint(JSON.stringify([settings.baseUrl.replace(/\/+$/, ''), settings.model, settings.targetLanguage, settings.promptStyle, settings.customPrompt, settings.temperature]));
}

// Synchronous fingerprints also work inside editor transactions and Vault.process.
export function fingerprint(value: string): string {
  let a = 0x811c9dc5; let b = 0x9e3779b9;
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ value.charCodeAt(i), 0x85ebca6b);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}
export function sourceBlock(text: string, locator: Locator, context = '', id: string = crypto.randomUUID()): SourceBlock {
  return { id, text, sourceHash: fingerprint(text), context, locator };
}
