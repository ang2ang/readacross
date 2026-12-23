import type { App } from 'obsidian';
import { ensureFolder } from './attachments';
import { fingerprint } from './types';
import type { NoteTranslationFile, SourceBlock, StoredBlockTranslation } from './types';

export interface StorageAdapter {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
}

/** Collision-resistant 128-bit filename key for a vault-relative note path. */
export function noteStoreKey(notePath: string): string {
  const reversed = [...notePath].reverse().join('');
  return `${fingerprint(notePath)}-${fingerprint(reversed + ':' + notePath.length)}`;
}

export function storedNeedsTranslation(
  entry: StoredBlockTranslation | undefined,
  block: Pick<SourceBlock, 'sourceHash'>,
  language: string,
  model: string,
  configuration?: string,
): boolean {
  if (!entry) return true;
  return entry.sourceHash !== block.sourceHash
    || entry.language !== language
    || entry.model !== model
    || (configuration !== undefined && entry.configuration !== configuration);
}

/**
 * Non-invasive sidecar store for Markdown note translations.
 * Translations are kept inside `<pluginDir>/translations/<key>.json` so the
 * user's original `.md` notes are never modified or polluted with comments.
 */
export class TranslationStore {
  private cache = new Map<string, NoteTranslationFile>();
  private loading = new Map<string, Promise<NoteTranslationFile>>();
  private writes = new Map<string, Promise<unknown>>();
  private dirReady = false;
  private adapter: StorageAdapter;
  private baseDir: string;

  constructor(private app: App | null, pluginDir: string, adapter?: StorageAdapter) {
    this.adapter = adapter ?? app!.vault.adapter;
    this.baseDir = `${pluginDir.replace(/\/+$/, '')}/translations`;
  }

  filePath(notePath: string): string {
    return `${this.baseDir}/${noteStoreKey(notePath)}.json`;
  }

  isLoaded(notePath: string): boolean {
    return this.cache.has(notePath);
  }

  peek(notePath: string): NoteTranslationFile | undefined {
    return this.cache.get(notePath);
  }

  async load(notePath: string): Promise<NoteTranslationFile> {
    const cached = this.cache.get(notePath);
    if (cached) return cached;
    const inflight = this.loading.get(notePath);
    if (inflight) return inflight;
    const task = (async (): Promise<NoteTranslationFile> => {
      const target = this.filePath(notePath);
      try {
        if (await this.adapter.exists(target)) {
          const parsed = JSON.parse(await this.adapter.read(target)) as Partial<NoteTranslationFile>;
          if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
            const record: NoteTranslationFile = {
              version: 1,
              path: notePath,
              updated: typeof parsed.updated === 'string' ? parsed.updated : new Date().toISOString(),
              entries: parsed.entries,
            };
            this.cache.set(notePath, record);
            return record;
          }
        }
      } catch {
        // Corrupt or unreadable cache falls back to an empty in-memory record;
        // the user's original note is completely unaffected.
      }
      const empty: NoteTranslationFile = { version: 1, path: notePath, updated: '', entries: {} };
      this.cache.set(notePath, empty);
      return empty;
    })();
    this.loading.set(notePath, task);
    try { return await task; }
    finally { if (this.loading.get(notePath) === task) this.loading.delete(notePath); }
  }

  getEntry(notePath: string, block: Pick<SourceBlock, 'id' | 'sourceHash'>): StoredBlockTranslation | undefined {
    const record = this.cache.get(notePath);
    if (!record) return undefined;
    const direct = record.entries[block.id];
    if (direct && direct.sourceHash === block.sourceHash) return direct;
    // Fallback by sourceHash so inserting/removing an identical paragraph
    // earlier in the note still reuses the matching translation cleanly.
    for (const entry of Object.values(record.entries)) {
      if (entry.sourceHash === block.sourceHash) return entry;
    }
    return undefined;
  }

  countMatching(notePath: string, blocks: Array<Pick<SourceBlock, 'id' | 'sourceHash'>>): number {
    const record = this.cache.get(notePath);
    if (!record || !Object.keys(record.entries).length) return 0;
    let matched = 0;
    for (const block of blocks) if (this.getEntry(notePath, block)) matched++;
    return matched;
  }

  hasAny(notePath: string): boolean {
    const record = this.cache.get(notePath);
    return !!record && Object.keys(record.entries).length > 0;
  }

  private async ensureDir() {
    if (this.dirReady) return;
    if (this.app) await ensureFolder(this.app, this.baseDir);
    else {
      let current = '';
      for (const part of this.baseDir.split('/').filter(Boolean)) {
        current = current ? `${current}/${part}` : part;
        if (!await this.adapter.exists(current)) {
          try { await this.adapter.mkdir(current); }
          catch (error) { if (!await this.adapter.exists(current)) throw error; }
        }
      }
    }
    this.dirReady = true;
  }

  private enqueueWrite(notePath: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.writes.get(notePath) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.writes.set(notePath, next);
    return next.finally(() => {
      if (this.writes.get(notePath) === next) this.writes.delete(notePath);
    });
  }

  async setEntry(notePath: string, entry: StoredBlockTranslation): Promise<void> {
    const record = await this.load(notePath);
    record.entries[entry.id] = entry;
    record.updated = new Date().toISOString();
    const snapshot = JSON.stringify(record);
    await this.enqueueWrite(notePath, async () => {
      await this.ensureDir();
      await this.adapter.write(this.filePath(notePath), snapshot);
    });
  }

  async setMany(notePath: string, entries: StoredBlockTranslation[]): Promise<void> {
    if (!entries.length) return;
    const record = await this.load(notePath);
    for (const entry of entries) record.entries[entry.id] = entry;
    record.updated = new Date().toISOString();
    const snapshot = JSON.stringify(record);
    await this.enqueueWrite(notePath, async () => {
      await this.ensureDir();
      await this.adapter.write(this.filePath(notePath), snapshot);
    });
  }

  async clear(notePath: string): Promise<void> {
    this.cache.set(notePath, { version: 1, path: notePath, updated: '', entries: {} });
    await this.enqueueWrite(notePath, async () => {
      const target = this.filePath(notePath);
      if (await this.adapter.exists(target)) await this.adapter.remove(target);
    });
  }

  async remove(notePath: string): Promise<void> {
    this.cache.delete(notePath);
    await this.enqueueWrite(notePath, async () => {
      const target = this.filePath(notePath);
      if (await this.adapter.exists(target)) await this.adapter.remove(target);
    });
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    if (oldPath === newPath) return;
    const oldTarget = this.filePath(oldPath);
    let record = this.cache.get(oldPath);
    if (!record && await this.adapter.exists(oldTarget)) {
      record = await this.load(oldPath);
    }
    this.cache.delete(oldPath);
    if (!record || !Object.keys(record.entries).length) return;
    const moved: NoteTranslationFile = { ...record, path: newPath, updated: new Date().toISOString() };
    this.cache.set(newPath, moved);
    const snapshot = JSON.stringify(moved);
    await this.enqueueWrite(newPath, async () => {
      await this.ensureDir();
      await this.adapter.write(this.filePath(newPath), snapshot);
      if (await this.adapter.exists(oldTarget)) await this.adapter.remove(oldTarget);
    });
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.writes.values()]);
  }

  dropMemory(retainPaths?: Set<string>) {
    if (!retainPaths) { this.cache.clear(); return; }
    for (const key of this.cache.keys()) if (!retainPaths.has(key)) this.cache.delete(key);
  }
}
