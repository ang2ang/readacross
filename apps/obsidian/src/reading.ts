import { Text, type ChangeDesc } from '@codemirror/state';
import type { MarkdownView } from 'obsidian';

interface ReadingAnchor { line: number; block?: { element: HTMLElement; text: string; top: number } }

function sourceTextOf(el: HTMLElement): string {
  const slot = el.querySelector?.('.readacross-block-slot');
  if (!slot) return el.textContent ?? '';
  let text = '';
  for (const child of Array.from(el.childNodes)) {
    if (child instanceof HTMLElement && child.classList.contains('readacross-block-slot')) continue;
    text += child.textContent ?? '';
  }
  return text;
}

export function mapReadingLine(before: string, after: string, line: number, changes: ChangeDesc): number {
  const oldDoc = Text.of(before.split('\n')); const newDoc = Text.of(after.split('\n'));
  const whole = Math.max(0, Math.min(oldDoc.lines - 1, Math.floor(line)));
  const offset = changes.mapPos(oldDoc.line(whole + 1).from, 1);
  return newDoc.lineAt(Math.min(offset, newDoc.length)).number - 1 + (line - Math.floor(line));
}

/** Keep native, asynchronously rendered readers at their original source line. */
export class ReadingPositions {
  private pending = new Map<MarkdownView, ReadingAnchor & { text: string; cancel: () => void }>();
  capture(view: MarkdownView, before: string): ReadingAnchor | undefined {
    if (view.getMode() !== 'preview' || !view.containerEl.isShown()) return;
    const previous = this.pending.get(view);
    if (previous?.text === before) return { line: previous.line, block: previous.block };
    const line = view.previewMode.getScroll();
    if (typeof line !== 'number' || !Number.isFinite(line)) return;
    const scroller = view.containerEl.querySelector<HTMLElement>('.markdown-preview-view');
    const blocks = [...(scroller?.querySelectorAll<HTMLElement>('.markdown-preview-section > div') ?? [])];
    const element = blocks.find(el => sourceTextOf(el).trim() && !el.querySelector('.callout[data-callout="readacross"]') && el.getBoundingClientRect().bottom > scroller!.getBoundingClientRect().top);
    return { line, block: element ? { element, text: sourceTextOf(element), top: element.getBoundingClientRect().top - scroller!.getBoundingClientRect().top } : undefined };
  }
  restore(view: MarkdownView, after: string, line: number, block?: ReadingAnchor['block']): () => void {
    this.pending.get(view)?.cancel();
    const scroller = view.containerEl.querySelector<HTMLElement>('.markdown-preview-view');
    if (!scroller || !view.file) return () => {};
    const path = view.file.path; const win = scroller.ownerDocument.defaultView!;
    let frame = 0; let timer: ReturnType<typeof setTimeout>; let cancelled = false;
    const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    const cancel = () => {
      if (cancelled) return; cancelled = true;
      observer.disconnect(); win.cancelAnimationFrame(frame); clearTimeout(timer);
      for (const name of inputs) view.containerEl.removeEventListener(name, cancel, true);
      if (this.pending.get(view)?.cancel === cancel) this.pending.delete(view);
    };
    const restore = (): boolean => {
      if (cancelled) return true;
      if (view.file?.path !== path || view.getMode() !== 'preview' || !scroller.isConnected) { cancel(); return true; }
      let anchor = block?.element;
      if (block && (!anchor?.isConnected || sourceTextOf(anchor) !== block.text)) {
        const matches = [...scroller.querySelectorAll<HTMLElement>('.markdown-preview-section > div')].filter(el => sourceTextOf(el) === block.text && !el.querySelector('.callout[data-callout="readacross"]'));
        anchor = matches.length === 1 ? matches[0] : undefined;
      }
      if (anchor?.isConnected && block) {
        const delta = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - block.top;
        if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
        block.element = anchor;
        return true;
      } else if (view.previewMode.get() === after) {
        const current = view.previewMode.getScroll();
        // The native reader can briefly report NaN while replacing its virtual
        // sections. Use the saved line to bring the source anchor back in view.
        if (!Number.isFinite(current) || Math.abs(current - line) > 0.02) view.previewMode.applyScroll(line);
      }
      return false;
    };
    const schedule = () => { if (!cancelled && !frame) frame = win.requestAnimationFrame(() => { frame = 0; if (!restore()) schedule(); }); };
    // Rendering may be deferred for long Markdown. Observe its actual DOM
    // update before paint, without forcing a full rerender or blocking saves.
    // The observer also works when background windows defer animation frames.
    const observer = new MutationObserver(() => { restore(); schedule(); });
    observer.observe(view.containerEl, { childList: true, subtree: true, attributes: true });
    for (const name of inputs) view.containerEl.addEventListener(name, cancel, { capture: true, passive: true });
    this.pending.set(view, { text: after, line, block, cancel });
    timer = setTimeout(cancel, 1000); restore(); schedule();
    return cancel;
  }
  clear() { for (const state of [...this.pending.values()]) state.cancel(); }
}
