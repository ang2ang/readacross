import { ChangeSet, EditorSelection, StateEffect, StateField, type ChangeSpec, type EditorState } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { editorInfoField, editorLivePreviewField } from 'obsidian';
import { livePreviewRanges, parseMarkdown } from './markdown';
import { currentFailure, renderBlockError, type FailureLookup, type RetryBlock } from './block-errors';
import type { BlockFailure } from './types';

export const refreshTranslations = StateEffect.define<null>();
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

export function livePreviewExtension(visible: (path: string) => boolean, failures: FailureLookup = () => ({}), retry: RetryBlock = () => {}) {
  const build = (state: EditorState): DecorationSet => {
    const path = state.field(editorInfoField, false)?.file?.path;
    if (!path || !state.field(editorLivePreviewField, false)) return Decoration.none;
    const text = state.doc.toString();
    const decorations = livePreviewRanges(text, !visible(path)).map(range => Decoration.replace({ block: true, inclusive: false }).range(range.from, range.to));
    const errors = failures(path);
    if (Object.keys(errors).length) {
      try { for (const block of parseMarkdown(text).groups) { const failure = currentFailure(errors, block.id, block.sourceHash); if (failure) decorations.push(Decoration.widget({ block: true, side: 1, widget: new BlockErrorWidget(path, block.id, failure, retry) }).range(block.sourceTo)); } }
      catch { /* Damaged source remains visible for repair. */ }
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
    provide: field => [EditorView.decorations.from(field), EditorView.atomicRanges.of(view => view.state.field(field))],
  });
  return field;
}

export function refreshEditor(cm: EditorView, hiding: boolean, moveSelection = true) {
  const previous = cm.state.selection;
  const ranges = moveSelection && cm.state.field(editorLivePreviewField, false) ? livePreviewRanges(cm.state.doc.toString(), hiding) : [];
  const changes = previous.ranges.map(selection => {
    let anchor = selection.anchor; let head = selection.head;
    for (const range of ranges) {
      if (anchor >= range.from && anchor < range.to) anchor = Math.max(0, range.from - 2);
      if (head >= range.from && head < range.to) head = Math.max(0, range.from - 2);
    }
    return anchor === selection.anchor && head === selection.head ? selection : EditorSelection.range(anchor, head);
  });
  const moved = changes.some((selection, index) => selection !== previous.ranges[index]);
  // Setting an unchanged selection can make Obsidian synchronize the hidden
  // source editor's position back into the reading pane. Only move when needed.
  cm.dispatch({ effects: refreshTranslations.of(null), ...(moved ? { selection: EditorSelection.create(changes, previous.mainIndex) } : {}), scrollIntoView: false });
}
