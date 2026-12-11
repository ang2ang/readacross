import { loadPdfJs, requestUrl, TFile, type App } from 'obsidian';
import { createWorker, type Worker } from 'tesseract.js';
import { sourceBlock } from './types';
import type { Rect, SourceBlock } from './types';

export const isImage = (file: TFile) => ['png', 'jpg', 'jpeg', 'webp'].includes(file.extension.toLowerCase());
export const isAttachment = (file: TFile) => file.extension.toLowerCase() === 'pdf' || isImage(file);
export async function binaryFingerprint(data: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map(n => n.toString(16).padStart(2, '0')).join('');
}
export function parsePages(input: string, count: number): number[] {
  if (!input.trim() || input.trim() === '全部') return Array.from({ length: count }, (_, i) => i + 1);
  const selected = new Set<number>();
  for (const part of input.split(/[,，]/)) {
    const match = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(part);
    if (!match) throw new Error('页码格式应为 1、1-3 或 1,3-5。');
    const first = Number(match[1]); const last = Number(match[2] || match[1]);
    if (first < 1 || last < first || last > count) throw new Error(`页码必须在 1–${count} 之间。`);
    for (let page = first; page <= last; page++) selected.add(page);
  }
  return [...selected].sort((a, b) => a - b);
}
export function referencedPage(subpath: string): number | undefined {
  const m = /(?:^#|[?&#])page=(\d+)/i.exec(subpath);
  return m && Number(m[1]) > 0 ? Number(m[1]) : undefined;
}

export async function ensureFolder(app: App, path: string) {
  let current = '';
  for (const part of path.split('/').filter(Boolean)) {
    current = current ? `${current}/${part}` : part;
    if (!await app.vault.adapter.exists(current)) {
      try { await app.vault.adapter.mkdir(current); }
      catch (error) { if (!await app.vault.adapter.exists(current)) throw error; }
    }
  }
}

export class LocalOcr {
  private worker?: Worker;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  constructor(private app: App, private directory: string, private progress: (message: string) => void) {}
  private asset(path: string) { return this.app.vault.adapter.getResourcePath(`${this.directory}/${path}`); }
  private async initialize() {
    if (this.worker) return this.worker;
    if (this.disposed) throw new Error('OCR 已停止。');
    const directory = `${this.directory}/ocr/lang`;
    await ensureFolder(this.app, directory);
    for (const lang of ['eng', 'chi_sim', 'chi_tra']) {
      const file = `${directory}/${lang}.traineddata.gz`;
      if (!await this.app.vault.adapter.exists(file)) {
        this.progress(`首次 OCR：下载 ${lang} 语言资源…`);
        const data = await requestUrl({ url: `https://tessdata.projectnaptha.com/4.0.0/${lang}.traineddata.gz` });
        if (data.status !== 200 || data.arrayBuffer.byteLength < 1024) throw new Error(`OCR 语言资源 ${lang} 下载失败。`);
        await this.app.vault.adapter.writeBinary(file, data.arrayBuffer);
      }
    }
    this.progress('正在加载本地 OCR…');
    let initializing = true;
    let rejectInitialization!: (error: Error) => void;
    const failed = new Promise<never>((_, reject) => { rejectInitialization = reject; });
    const creating = createWorker('eng+chi_sim+chi_tra', 1, {
      workerPath: this.asset('ocr/worker.min.js'), corePath: this.asset('ocr/core').replace(/[?#].*$/, ''),
      langPath: this.asset('ocr/lang').replace(/[?#].*$/, ''), gzip: true, cacheMethod: 'none', workerBlobURL: true,
      logger: message => this.progress(`${message.status} ${Math.round((message.progress || 0) * 100)}%`),
      errorHandler: error => { if (initializing) rejectInitialization(new Error(`本地 OCR 加载失败，可重新触发识别以重试：${String(error)}`)); },
    });
    // A late successful worker must not outlive a failed/disposed initialization.
    void creating.then(worker => { if (!initializing || this.disposed) void worker.terminate(); }, () => {});
    let worker: Worker;
    try { worker = await Promise.race([creating, failed]); }
    finally { initializing = false; }
    if (this.disposed) { await worker.terminate(); throw new Error('OCR 已停止。'); }
    this.worker = worker; return worker;
  }
  recognize(image: string | HTMLCanvasElement): Promise<{ text: string; regions: Rect[] }> {
    const work = this.queue.catch(() => undefined).then(async () => {
      const worker = await this.initialize();
      try {
        const result = await worker.recognize(image, {}, { text: true, blocks: true });
        return { text: result.data.text.trim(), regions: (result.data.blocks ?? []).map(block => ({ x: block.bbox.x0, y: block.bbox.y0, width: block.bbox.x1 - block.bbox.x0, height: block.bbox.y1 - block.bbox.y0 })) };
      } catch (error) { this.worker = undefined; await worker.terminate(); throw new Error(`本地 OCR 识别失败，可重试：${String(error)}`); }
    });
    this.queue = work; return work;
  }
  async dispose() { this.disposed = true; const worker = this.worker; this.worker = undefined; await worker?.terminate(); }
}

export interface PdfPage {
  getTextContent(): Promise<{ items: Array<{ str?: string; hasEOL?: boolean }> }>;
  getViewport(options: { scale: number }): { width: number; height: number };
  render(options: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number }; canvas?: HTMLCanvasElement }): { promise: Promise<unknown> };
  cleanup(): void;
}
export interface PdfDocument { numPages: number; getPage(page: number): Promise<PdfPage>; destroy(): Promise<void> }
export async function openPdf(data: ArrayBuffer): Promise<PdfDocument> {
  const pdf = await loadPdfJs() as { getDocument(options: { data: Uint8Array; isEvalSupported: boolean }): { promise: Promise<PdfDocument> } };
  return pdf.getDocument({ data: new Uint8Array(data.slice(0)), isEvalSupported: false }).promise;
}
function safeSource(text: string) { return text.replace(/<!--\s*\/?readacross:/gi, '&lt;!-- readacross:'); }
export async function* pdfBlocks(doc: PdfDocument, pages: number[], id: string, name: string, ocr: LocalOcr, forceOcr: boolean, checkpoint: () => Promise<void>, progress: (message: string) => void): AsyncGenerator<SourceBlock> {
  for (const number of pages) {
    await checkpoint(); progress(`正在提取第 ${number}／${doc.numPages} 页…`);
    const page = await doc.getPage(number);
    try {
      let text = '';
      if (!forceOcr) {
        const content = await page.getTextContent();
        text = content.items.map(item => (item.str || '') + (item.hasEOL ? '\n' : ' ')).join('').trim();
      }
      if (forceOcr || text.replace(/\s/g, '').length < 20 || !/\p{L}/u.test(text)) {
        await checkpoint(); progress(`第 ${number} 页：本地 OCR…`);
        const native = page.getViewport({ scale: 1 });
        const scale = Math.min(2, 3200 / Math.max(native.width, native.height));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas'); canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext('2d');
        if (!context) throw new Error('无法创建 PDF OCR 画布。');
        try {
          await page.render({ canvasContext: context, viewport, canvas }).promise;
          text = (await ocr.recognize(canvas)).text;
        } finally { canvas.width = 0; canvas.height = 0; }
      }
      await checkpoint();
      if (text.trim()) yield sourceBlock(safeSource(text), { type: 'pdf', page: number }, `${name} · 第 ${number} 页`, `${id}-p-${number}`);
      else progress(`第 ${number} 页未检出文字，已跳过。`);
    } finally { page.cleanup(); }
  }
}
