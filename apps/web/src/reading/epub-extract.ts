import { normalizeText, splitTextIntoChunks } from './policy';
import type { EpubOutlineItem } from './types';

export interface RawTocItem {
    label: string;
    href: string;
    subitems?: RawTocItem[];
}

export interface SemanticBlock<TNode = unknown> {
    text: string;
    isHeading: boolean;
    startNode: TNode;
    endNode: TNode;
}

export interface GroupedSemanticChunk<TNode = unknown> {
    text: string;
    startNode: TNode;
    endNode: TNode;
}

/**
 * Flatten a recursive EPUB TOC into ordered outline items with resolved spine indices and anchors.
 */
export function flattenToc(
    items: RawTocItem[],
    resolveSectionIndex: (href: string) => number | null
): EpubOutlineItem[] {
    const result: EpubOutlineItem[] = [];
    let counter = 0;

    const visit = (list: RawTocItem[], depth: number) => {
        for (const item of list) {
            const href = (item.href || '').trim();
            const hash = href.indexOf('#');
            const pathPart = hash >= 0 ? href.slice(0, hash) : href;
            let anchorId: string | null = null;
            if (hash >= 0) {
                const rawAnchor = href.slice(hash + 1);
                try { anchorId = decodeURIComponent(rawAnchor) || null; }
                catch { anchorId = rawAnchor || null; }
            }
            const sectionIndex = resolveSectionIndex(href) ?? resolveSectionIndex(pathPart);
            if (sectionIndex !== null && sectionIndex >= 0) {
                result.push({
                    id: `toc-${counter++}`,
                    label: (item.label || '').replace(/\s+/g, ' ').trim() || `Section ${sectionIndex + 1}`,
                    href,
                    depth,
                    sectionIndex,
                    anchorId,
                });
            }
            if (item.subitems?.length) visit(item.subitems, depth + 1);
        }
    };

    visit(items, 0);
    return result;
}

/**
 * Determine the ending anchor boundary for an outline item when another outline item
 * starts later in the exact same spine XHTML section.
 */
export function resolveSectionEndAnchor(
    outline: EpubOutlineItem[],
    itemIndex: number,
    selectedIds?: Set<string>
): string | null {
    const current = outline[itemIndex];
    if (!current) return null;
    for (let i = itemIndex + 1; i < outline.length; i++) {
        const next = outline[i];
        if (next.sectionIndex !== current.sectionIndex) return null;
        const stopsHere = next.depth <= current.depth || Boolean(selectedIds?.has(next.id));
        if (stopsHere && next.anchorId && next.anchorId !== current.anchorId) return next.anchorId;
    }
    return null;
}

/**
 * Group ordered semantic paragraph blocks into zoom-independent translation chunks.
 * Starts a fresh chunk on headings (when buffer has body text) and splits oversized single paragraphs cleanly.
 */
export function groupSemanticBlocks<TNode>(
    blocks: SemanticBlock<TNode>[],
    targetChars: number,
    maxChars: number
): GroupedSemanticChunk<TNode>[] {
    const chunks: GroupedSemanticChunk<TNode>[] = [];
    let buffer: SemanticBlock<TNode>[] = [];
    let bufferLength = 0;

    const flush = () => {
        if (!buffer.length) return;
        chunks.push({
            text: buffer.map(item => item.text).join('\n\n'),
            startNode: buffer[0].startNode,
            endNode: buffer[buffer.length - 1].endNode,
        });
        buffer = [];
        bufferLength = 0;
    };

    for (const rawBlock of blocks) {
        const text = normalizeText(rawBlock.text);
        if (!text) continue;
        const block: SemanticBlock<TNode> = { ...rawBlock, text };

        if (block.text.length > maxChars) {
            flush();
            for (const part of splitTextIntoChunks(block.text, targetChars, maxChars)) {
                chunks.push({ text: part, startNode: block.startNode, endNode: block.endNode });
            }
            continue;
        }

        const projected = bufferLength ? bufferLength + 2 + block.text.length : block.text.length;
        const hasBodyInBuffer = buffer.some(item => !item.isHeading);
        if (buffer.length && (projected > maxChars || (block.isHeading && hasBodyInBuffer) || bufferLength >= targetChars)) {
            flush();
        }

        buffer.push(block);
        bufferLength = bufferLength ? bufferLength + 2 + block.text.length : block.text.length;
    }

    flush();
    return chunks;
}

const BLOCK_SELECTOR = 'h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,dd,dt,tr';
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

function isAfterOrAt(node: Node, boundary: Node): boolean {
    if (node === boundary) return true;
    const pos = boundary.compareDocumentPosition(node);
    return Boolean(pos & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY | Node.DOCUMENT_POSITION_CONTAINS));
}

function isBeforeBoundary(node: Node, boundary: Node): boolean {
    if (node === boundary) return false;
    const pos = node.compareDocumentPosition(boundary);
    return Boolean(pos & Node.DOCUMENT_POSITION_FOLLOWING) && !(pos & Node.DOCUMENT_POSITION_CONTAINED_BY);
}

/**
 * Extract leaf semantic blocks from an EPUB section's Document, optionally sliced
 * between startAnchor (inclusive) and endAnchor (exclusive).
 */
export function extractDocumentSemanticBlocks(
    doc: Document,
    startAnchor?: string | null,
    endAnchor?: string | null
): SemanticBlock<Element>[] {
    const root = doc.body || doc.documentElement;
    if (!root) return [];

    const startEl = startAnchor ? doc.getElementById(startAnchor) : null;
    const endEl = endAnchor ? doc.getElementById(endAnchor) : null;

    const candidates = [...root.querySelectorAll(BLOCK_SELECTOR)];
    // Keep only leaf semantic elements (exclude wrapper blockquotes/list items that contain nested <p>/<li>).
    const leaves = candidates.filter(el => !el.querySelector(BLOCK_SELECTOR));

    const blocks: SemanticBlock<Element>[] = [];
    for (const el of leaves) {
        if (startEl && !isAfterOrAt(el, startEl)) continue;
        if (endEl && !isBeforeBoundary(el, endEl)) break;
        const text = normalizeText(el.textContent || '');
        if (!text) continue;
        blocks.push({
            text,
            isHeading: HEADING_TAGS.has(el.tagName.toUpperCase()),
            startNode: el,
            endNode: el,
        });
    }

    // Fallback for flat XHTML sections without standard block tags.
    if (!blocks.length && !startEl && !endEl) {
        const fallback = normalizeText(root.textContent || '');
        if (fallback) {
            blocks.push({ text: fallback, isHeading: false, startNode: root, endNode: root });
        }
    }

    return blocks;
}

export function rangeForElements(doc: Document, startEl: Element, endEl: Element): Range {
    const range = doc.createRange();
    const firstText = (el: Element): Text | null => {
        const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode() as Text | null;
        while (node && !node.textContent?.trim()) node = walker.nextNode() as Text | null;
        return node;
    };
    const lastText = (el: Element): Text | null => {
        const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let last: Text | null = null;
        let node = walker.nextNode() as Text | null;
        while (node) {
            if (node.textContent?.trim()) last = node;
            node = walker.nextNode() as Text | null;
        }
        return last;
    };

    const startText = firstText(startEl);
    const endText = lastText(endEl);
    if (startText) range.setStart(startText, 0);
    else range.setStartBefore(startEl);

    if (endText) range.setEnd(endText, endText.textContent?.length ?? 0);
    else range.setEndAfter(endEl);

    return range;
}
