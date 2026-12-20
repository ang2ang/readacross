export class PageRangeError extends Error {
    readonly key: string;
    readonly values?: Record<string, string | number>;

    constructor(key: string, values?: Record<string, string | number>) {
        const message = values
            ? key.replace(/\{(\w+)\}/g, (placeholder, name: string) => Object.hasOwn(values, name) ? String(values[name]) : placeholder)
            : key;
        super(message);
        this.name = 'PageRangeError';
        this.key = key;
        this.values = values;
    }
}

/**
 * Parse a page range expression (e.g. "5-10", "1, 3-5, 8") into sorted unique 1-based page numbers.
 */
export function parsePageRange(input: string, totalPages: number): number[] {
    if (totalPages < 1) throw new PageRangeError('This PDF has no readable pages.');
    const trimmed = input.trim();
    if (!trimmed) throw new PageRangeError('Enter page numbers such as 1-5 or 1, 3-5.');

    const selected = new Set<number>();
    for (const rawPart of trimmed.split(/[,，]/)) {
        const part = rawPart.trim();
        if (!part) continue;
        const match = /^(\d+)\s*(?:[-–—]\s*(\d+))?$/.exec(part);
        if (!match) throw new PageRangeError('Use page numbers like 1, 1-5, or 1, 3-5.');
        const first = Number(match[1]);
        const last = Number(match[2] ?? match[1]);
        if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last > totalPages) {
            throw new PageRangeError('Page numbers must be between 1 and {total}.', { total: totalPages });
        }
        for (let page = first; page <= last; page++) selected.add(page);
    }

    if (!selected.size) throw new PageRangeError('Enter page numbers such as 1-5 or 1, 3-5.');
    return [...selected].sort((a, b) => a - b);
}

/**
 * Format sorted page numbers compactly (e.g. [1, 2, 3, 5] -> "1-3, 5").
 */
export function formatPageRange(pages: number[]): string {
    if (!pages.length) return '';
    const sorted = [...new Set(pages)].sort((a, b) => a - b);
    const parts: string[] = [];
    let start = sorted[0];
    let prev = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i] === prev + 1) {
            prev = sorted[i];
        } else {
            parts.push(start === prev ? String(start) : `${start}-${prev}`);
            start = prev = sorted[i];
        }
    }
    parts.push(start === prev ? String(start) : `${start}-${prev}`);
    return parts.join(', ');
}

/**
 * Resolve the next inclusive [start, end] index range when a user changes either
 * the start or end chapter selector. Preserves the other bound only when it remains
 * ordered with the newly chosen value; otherwise collapses to [value, value].
 */
export function resolveChapterRangeSelection(
    currentIndices: number[],
    changed: 'start' | 'end',
    value: number
): [number, number] {
    const isContiguous = currentIndices.length > 0
        && currentIndices.every((idx, i) => idx === currentIndices[0] + i);
    if (!isContiguous) return [value, value];

    const currentStart = currentIndices[0];
    const currentEnd = currentIndices[currentIndices.length - 1];
    if (changed === 'start') {
        return currentEnd >= value ? [value, currentEnd] : [value, value];
    }
    return currentStart <= value ? [currentStart, value] : [value, value];
}
