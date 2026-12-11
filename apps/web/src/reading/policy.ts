import type { DocumentRecord, SourceLocator, TranslationRecord, TranslationSettings, ViewportRange } from './types';

export const STORAGE_BUDGET = 100 * 1024 * 1024;
export const FILE_LIMIT = 5;
export const DAY = 24 * 60 * 60 * 1000;
export const FILE_TTL = 10 * DAY;

export const normalizeText = (text: string) => text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
export const quoteText = (text: string) => text.replace(/\s+/g, ' ').trim();
export const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

export async function digest(value: string | ArrayBuffer): Promise<string> {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    const result = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function locatorIdentity(locator: SourceLocator | undefined): unknown {
    if (!locator) return null;
    if (locator.type === 'epub') return [locator.type, locator.cfi, locator.endCfi || ''];
    return [locator.type, locator.page, locator.quote ? locator.rects?.map(rect =>
        [rect.x, rect.y, rect.width, rect.height].map(value => Math.round(value * 1000) / 1000)) : null];
}

export function translationKey(documentId: string, scope: TranslationRecord['scope'], text: string,
    locator: SourceLocator | undefined, settings: TranslationSettings) {
    return digest(JSON.stringify([1, documentId, scope, normalizeText(text), locatorIdentity(locator), settings]));
}

export const documentBytes = (record: DocumentRecord) => jsonBytes(record) + record.fileBytes + record.translationBytes;

// Return a proposal first: callers must not evict anything if the write still cannot fit.
export function retentionPlan(records: DocumentRecord[], protectedId: string | null, now: number,
    budget = STORAGE_BUDGET, checkExpiry = true) {
    const copies = records.map(record => ({ ...record }));
    const removed = new Set<string>();
    const candidates = copies.filter(record => record.fileBytes && record.id !== protectedId)
        .sort((a, b) => a.lastOpenedAt - b.lastOpenedAt || a.id.localeCompare(b.id));
    const remove = (record: DocumentRecord) => { record.fileBytes = 0; removed.add(record.id); };
    if (checkExpiry) candidates.filter(record => now - record.lastOpenedAt > FILE_TTL).forEach(remove);
    for (const record of candidates) {
        if (copies.filter(item => item.fileBytes > 0).length <= FILE_LIMIT) break;
        if (record.fileBytes) remove(record);
    }
    for (const record of candidates) {
        if (copies.reduce((total, item) => total + documentBytes(item), 0) <= budget) break;
        if (record.fileBytes) remove(record);
    }
    const bytes = copies.reduce((total, record) => total + documentBytes(record), 0);
    return { records: copies, removed: [...removed], bytes, fits: bytes <= budget };
}

function splitCfiRange(cfi: string): { start: string; end: string } {
    const match = /^epubcfi\(([^,]+),([^,]+),([^)]+)\)$/.exec(cfi.trim());
    if (!match) return { start: cfi, end: cfi };
    return { start: `epubcfi(${match[1]}${match[2]})`, end: `epubcfi(${match[1]}${match[3]})` };
}

function cfiSteps(cfi: string): number[] {
    return (cfi.replace(/\[[^\]]*\]/g, '').match(/\d+/g) || []).map(Number);
}

export function compareCfi(a: string, b: string): number {
    const left = cfiSteps(splitCfiRange(a).start);
    const right = cfiSteps(splitCfiRange(b).start);
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        if (left[index] !== right[index]) return left[index] - right[index];
    }
    return left.length - right.length;
}

export function locatorOverlapsViewport(locator: SourceLocator | undefined, viewport: ViewportRange | null): boolean {
    if (!locator || !viewport || locator.type !== viewport.type) return false;
    if (locator.type === 'pdf' && viewport.type === 'pdf') return locator.page === viewport.page;
    if (locator.type === 'epub' && viewport.type === 'epub') {
        const entryStart = splitCfiRange(locator.cfi).start;
        const entryEnd = locator.endCfi ? splitCfiRange(locator.endCfi).end : splitCfiRange(locator.cfi).end;
        const viewStart = splitCfiRange(viewport.cfi).start;
        const viewEnd = splitCfiRange(viewport.endCfi).end;
        if (!cfiSteps(entryStart).length || !cfiSteps(viewStart).length || !cfiSteps(viewEnd).length) {
            return locator.section !== undefined && locator.section === viewport.section;
        }
        return compareCfi(entryStart, viewEnd) <= 0 && compareCfi(entryEnd, viewStart) >= 0;
    }
    return false;
}

export function compareRecords(a: TranslationRecord, b: TranslationRecord) {
    const left = a.locator;
    const right = b.locator;
    if (left?.type === 'pdf' && right?.type === 'pdf' && left.page !== right.page) return left.page - right.page;
    if (left?.type === 'epub' && right?.type === 'epub') {
        const order = compareCfi(left.cfi, right.cfi);
        if (order !== 0) return order;
    }
    return a.createdAt.localeCompare(b.createdAt);
}

export function clampPanelWidth(width: number, available: number) {
    return Math.max(320, Math.min(width, 640, Math.max(320, available - 480)));
}

export function chunkBudgetForProvider(provider: string): {
    targetChars: number;
    maxChars: number;
    pdfSubChunkThreshold: number;
} {
    if (provider === 'local') {
        return { targetChars: 450, maxChars: 700, pdfSubChunkThreshold: 900 };
    }
    return { targetChars: 900, maxChars: 1500, pdfSubChunkThreshold: Infinity };
}

const ABBREVIATIONS = new Set([
    'mr', 'mrs', 'ms', 'dr', 'prof', 'jr', 'sr', 'st', 'vs', 'etc',
    'fig', 'eq', 'no', 'vol', 'al', 'ch', 'sec', 'pp', 'p', 'ed', 'eds', 'inc', 'ltd', 'co',
]);

function splitIntoSentences(segment: string): string[] {
    const result: string[] = [];
    let start = 0;
    let i = 0;
    while (i < segment.length) {
        const ch = segment[i];
        const isCjkEnd = ch === '。' || ch === '！' || ch === '？';
        const isLatinEnd = ch === '.' || ch === '!' || ch === '?';
        if (!isCjkEnd && !isLatinEnd) {
            i++;
            continue;
        }
        let end = i + 1;
        while (end < segment.length && /[.!?。！？"'”’)\]]/.test(segment[end])) {
            end++;
        }
        if (isLatinEnd && ch === '.') {
            // Skip decimal numbers (e.g. 3.14) and mid-word dots (e.g. e.g., U.S., node.js).
            if (end < segment.length && !/\s/.test(segment[end])) {
                i = end;
                continue;
            }
            const before = segment.slice(start, i);
            const wordMatch = /([A-Za-z.]+)$/.exec(before);
            const token = wordMatch ? wordMatch[1] : '';
            if (token) {
                const lower = token.toLowerCase();
                // Single-letter initials (e.g. "K. Eric Drexler", "Mark S. Miller"), dotted acronyms ("e.g."), or common abbreviations.
                if (/^[A-Z]$/.test(token) || token.includes('.') || ABBREVIATIONS.has(lower)) {
                    i = end;
                    continue;
                }
            }
        }
        while (end < segment.length && (segment[end] === ' ' || segment[end] === '\t')) {
            end++;
        }
        result.push(segment.slice(start, end));
        start = end;
        i = end;
    }
    if (start < segment.length) {
        result.push(segment.slice(start));
    }
    return result.length ? result : [segment];
}

/**
 * Split long plain text into bounded chunks along paragraph, sentence, or whitespace boundaries.
 */
export function splitTextIntoChunks(text: string, targetChars: number, maxChars: number): string[] {
    const normalized = normalizeText(text);
    if (!normalized) return [];
    if (normalized.length <= maxChars) return [normalized];

    const paragraphs = normalized.split(/\n{2,}/).map(part => part.trim()).filter(Boolean);
    const chunks: string[] = [];
    let current = '';

    const pushOversized = (segment: string) => {
        const sentences = splitIntoSentences(segment);
        let piece = '';
        for (const raw of sentences) {
            if (!raw.trim()) continue;
            const trimmed = raw.trim();
            if (piece && piece.length + trimmed.length > maxChars) {
                chunks.push(piece.trim());
                piece = '';
            }
            if (trimmed.length <= maxChars) {
                piece = piece ? `${piece}${raw}` : raw.trimStart();
                continue;
            }
            if (piece) { chunks.push(piece.trim()); piece = ''; }
            let remaining = trimmed;
            while (remaining.length > maxChars) {
                let cut = remaining.lastIndexOf(' ', maxChars);
                if (cut < Math.floor(maxChars * 0.5)) cut = maxChars;
                chunks.push(remaining.slice(0, cut).trim());
                remaining = remaining.slice(cut).trim();
            }
            if (remaining) piece = remaining;
        }
        if (piece.trim()) chunks.push(piece.trim());
    };

    for (const paragraph of paragraphs) {
        if (paragraph.length > maxChars) {
            if (current) { chunks.push(current); current = ''; }
            pushOversized(paragraph);
            continue;
        }
        if (current && (current.length + 2 + paragraph.length > maxChars || current.length >= targetChars)) {
            chunks.push(current);
            current = paragraph;
        } else {
            current = current ? `${current}\n\n${paragraph}` : paragraph;
        }
    }
    if (current) chunks.push(current);
    return chunks;
}
