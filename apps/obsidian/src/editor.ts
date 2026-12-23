import { ChangeSet, EditorSelection, StateEffect, StateField, type ChangeSpec, type EditorState } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { editorInfoField, editorLivePreviewField } from 'obsidian';
import { extractBlocks, hasLegacyMarkers, livePreviewRanges, parseMarkdown } from './markdown';
import { currentFailure, renderBlockError, type FailureLookup, type RetryBlock } from './block-errors';
import type { BlockFailure, SourceBlock } from './types';

export const refreshTranslations = StateEffect.define<null>();
export type TranslationLookup = (path: string, block: Pick<SourceBlock, 'id' | 'sourceHash'>) => string | undefined;
export type TranslationRenderer = (container: HTMLElement, path: string, markdown: string) => () => void;
export type ActiveLookup = (path: string, id: string) => boolean;

const widgetCleanups = new WeakMap<HTMLElement, () => void>();

export function documentChanges(before: string, after: string, edits?: ChangeSpec): ChangeSet {
  if (!edits) {
    let from = 0; let suffix = 0;
    // Preserve the complete following source marker in the unchanged suffix.
    // A prefix-first diff can mistake its shared '<!-- readacross:' prefix for
    // the new translation marker and anchor the viewport before the insertion.
    while (suffix < before.length && suffix < after.length && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
    while (from < before.length - suffix && from < after.length - suffix && before[from] === after[from]) from++;
    edits = { from, to: before.length - suffix, insert: after.slice(from, after.length - suffix) };
  }
  return ChangeSet.of(edits, before.length);
}
export function updateEditor(cm: EditorView, after: string, edits?: ChangeSpec) {
  const before = cm.state.doc.toString();
  if (before === after) return;
  const changes = documentChanges(before, after, edits);
  // Obsidian's Editor.transaction always sets scrollIntoView=true. Translate
  // in the background without following the (possibly off-screen) cursor.
  const scroll = cm.scrollSnapshot().map(changes);
  cm.dispatch({ changes, effects: scroll ? [scroll] : [], scrollIntoView: false });
}

class BlockErrorWidget extends WidgetType {
  constructor(private path: string, private id: string, private failure: BlockFailure, private retry: RetryBlock) { super(); }
  eq(other: BlockErrorWidget) { return this.path === other.path && this.id === other.id && JSON.stringify(this.failure) === JSON.stringify(other.failure); }
  toDOM(view: EditorView) { const slot = view.dom.ownerDocument.createElement('div'); slot.className = 'readacross-error-slot'; slot.dataset.readacrossBlock = this.id; renderBlockError(slot, this.path, this.id, this.failure, this.retry); return slot; }
  ignoreEvent() { return true; }
}

class BlockLoadingWidget extends WidgetType {
  constructor(private id: string) { super(); }
  eq(other: BlockLoadingWidget) { return this.id === other.id; }
  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const root = doc.createElement('div');
    root.className = 'readacross-block-loading';
    root.dataset.readacrossBlock = this.id;
    root.setAttribute('role', 'status');
    const dot = doc.createElement('span'); dot.className = 'readacross-pulse-dot'; dot.setAttribute('aria-hidden', 'true');
    const label = doc.createElement('span'); label.textContent = '正在翻译这一段…';
    root.append(dot, label);
    return root;
  }
  ignoreEvent() { return true; }
}

class TranslationBlockWidget extends WidgetType {
  constructor(private path: string, private id: string, private translation: string, private render: TranslationRenderer) { super(); }
  eq(other: TranslationBlockWidget) { return this.path === other.path && this.id === other.id && this.translation === other.translation; }
  toDOM(view: EditorView) {
    const root = view.dom.ownerDocument.createElement('div');
    root.className = 'readacross-translation readacross-live-translation';
    root.dataset.readacrossBlock = this.id;
    const cleanup = this.render(root, this.path, this.translation);
    widgetCleanups.set(root, cleanup);
    return root;
  }
  destroy(dom: HTMLElement) {
    const cleanup = widgetCleanups.get(dom);
    if (cleanup) { cleanup(); widgetCleanups.delete(dom); }
  }
  ignoreEvent() { return true; }
}

const defaultRenderer: TranslationRenderer = (container, _path, markdown) => {
  const p = container.ownerDocument.createElement('p');
  p.textContent = markdown;
  container.append(p);
  return () => {};
};

export function livePreviewExtension(
  visible: (path: string) => boolean,
  failures: FailureLookup = () => ({}),
  retry: RetryBlock = () => {},
  translationLookup?: TranslationLookup,
  renderTranslation: TranslationRenderer = defaultRenderer,
  isBlockActive: ActiveLookup = () => false,
) {
  const build = (state: EditorState): DecorationSet => {
    const path = state.field(editorInfoField, false)?.file?.path;
    if (!path || !state.field(editorLivePreviewField, false)) return Decoration.none;
    const text = state.doc.toString();
    const isVisible = visible(path);
    const errors = failures(path);
    const decorations = [];
    if (hasLegacyMarkers(text)) {
      for (const range of livePreviewRanges(text, !isVisible)) {
        decorations.push(Decoration.replace({ block: true, inclusive: false }).range(range.from, range.to));
      }
      if (isVisible && Object.keys(errors).length) {
        try {
          for (const block of parseMarkdown(text).groups) {
            const failure = currentFailure(errors, block.id, block.sourceHash);
            if (failure) decorations.push(Decoration.widget({ block: true, side: 1, widget: new BlockErrorWidget(path, block.id, failure, retry) }).range(block.sourceTo));
          }
        } catch { /* Damaged source remains visible for repair. */ }
      }
      return Decoration.set(decorations, true);
    }
    // Non-invasive mode: when translations are hidden, attach zero decorations
    // so Live Preview returns to 100% native Obsidian state.
    if (!isVisible) return Decoration.none;
    const hasErrors = Object.keys(errors).length > 0;
    const blocks = extractBlocks(text);
    for (const block of blocks) {
      const translated = translationLookup?.(path, block);
      const active = isBlockActive(path, block.id);
      if (active) {
        decorations.push(Decoration.widget({ block: true, side: 1, widget: new BlockLoadingWidget(block.id) }).range(block.to));
      } else if (translated) {
        decorations.push(Decoration.widget({ block: true, side: 1, widget: new TranslationBlockWidget(path, block.id, translated, renderTranslation) }).range(block.to));
      } else if (hasErrors) {
        const failure = currentFailure(errors, block.id, block.sourceHash);
        if (failure) decorations.push(Decoration.widget({ block: true, side: 1, widget: new BlockErrorWidget(path, block.id, failure, retry) }).range(block.to));
      }
    }
    return Decoration.set(decorations, true);
  };
  const field = StateField.define<DecorationSet>({
    create: build,
    update(previous, transaction) {
      return transaction.docChanged || transaction.effects.some(effect => effect.is(refreshTranslations))
        || transaction.startState.field(editorLivePreviewField, false) !== transaction.state.field(editorLivePreviewField, false)
        || transaction.startState.field(editorInfoField, false)?.file?.path !== transaction.state.field(editorInfoField, false)?.file?.path
        ? build(transaction.state) : previous;
    },
    provide: field => [
      EditorView.decorations.from(field),
      // Only legacy replace decorations need atomic ranges; pure block widgets
      // in non-invasive mode sit outside the document text and never trap cursors.
      EditorView.atomicRanges.of(view => {
        const ranges: ReturnType<Decoration['range']>[] = [];
        view.state.field(field).between(0, view.state.doc.length, (from, to, value) => {
          if (to > from) ranges.push(value.range(from, to));
        });
        return Decoration.set(ranges, true);
      }),
    ],
  });
  return field;
}

export function refreshEditor(cm: EditorView, hiding: boolean, moveSelection = true) {
  const previous = cm.state.selection;
  const doc = cm.state.doc.toString();
  const ranges = moveSelection && hasLegacyMarkers(doc) && cm.state.field(editorLivePreviewField, false) ? livePreviewRanges(doc, hiding) : [];
  const escapeHidden = (pos: number) => {
    let current = pos;
    for (let step = 0; step < 8; step++) {
      const hit = ranges.find(range => current >= range.from && current < range.to);
      if (!hit) break;
      current = Math.max(0, hit.from - 1);
      if (current === 0) break;
    }
    return current;
  };
  const changes = previous.ranges.map(selection => {
    const anchor = escapeHidden(selection.anchor);
    const head = escapeHidden(selection.head);
    return anchor === selection.anchor && head === selection.head ? selection : EditorSelection.range(anchor, head);
  });
  const moved = changes.some((selection, index) => selection !== previous.ranges[index]);
  // Setting an unchanged selection can make Obsidian synchronize the hidden
  // source editor's position back into the reading pane. Only move when needed.
  cm.dispatch({ effects: refreshTranslations.of(null), ...(moved ? { selection: EditorSelection.create(changes, previous.mainIndex) } : {}), scrollIntoView: false });
}
