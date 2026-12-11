export interface RelativeRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export type SourceLocator =
    | { type: 'pdf'; page: number; x?: number; y?: number; anchor?: 'center'; quote?: string; rects?: RelativeRect[] }
    | { type: 'epub'; cfi: string; endCfi?: string; quote?: string; section?: number };

export type ViewportRange =
    | { type: 'pdf'; page: number }
    | { type: 'epub'; cfi: string; endCfi: string; section: number };

export interface EpubOutlineItem {
    id: string;
    label: string;
    href: string;
    depth: number;
    sectionIndex: number;
    anchorId: string | null;
}

export type DocumentOutline =
    | { type: 'pdf'; totalPages: number; currentPage: number }
    | { type: 'epub'; items: EpubOutlineItem[]; currentSection: number };

export type RangeSelection =
    | { type: 'pdf'; pages: number[] }
    | { type: 'epub'; itemIds: string[] };

export interface ExtractedUnit {
    key: string;
    label: string;
    scope: 'page' | 'chapter';
    text: string;
    locator: SourceLocator;
    empty?: boolean;
}

export interface ReadUnitsOptions {
    targetChars: number;
    maxChars: number;
    signal?: AbortSignal;
}

export interface SourceSnapshot {
    text: string;
    locator: SourceLocator;
}

export interface ReaderBridge {
    readSource: () => Promise<SourceSnapshot>;
    getLocation: () => SourceLocator | null;
    navigate: (locator: SourceLocator) => Promise<'range' | void>;
    highlight: (locator: SourceLocator | null) => void;
    getOutline?: () => DocumentOutline | null;
    readUnits?: (selection: RangeSelection, options: ReadUnitsOptions) => Promise<ExtractedUnit[]>;
}

export interface TranslationSettings {
    provider: string;
    model: string;
    targetLanguage: string;
    promptStyle: string;
    temperature: number;
    systemPrompt: string;
    endpointHash: string;
}

export interface TranslationRecord {
    id: string;
    documentId?: string;
    originalText: string;
    translation: string;
    createdAt: string;
    scope: 'selection' | 'page' | 'chapter';
    label?: string;
    locator?: SourceLocator;
    settings: TranslationSettings;
}

export interface DocumentRecord {
    id: string;
    name: string;
    type: 'pdf' | 'epub';
    lastOpenedAt: number;
    position: SourceLocator | null;
    fontSize: number;
    pdfFitWidth?: boolean;
    translationScroll: number;
    fileBytes: number;
    translationBytes: number;
    translationCount: number;
    storageVersion?: string;
}

export type SaveStatus = 'loading' | 'saved' | 'translations-only' | 'unsaved';

export function locationLabel(locator?: SourceLocator | null): string {
    if (!locator) return '';
    return locator.type === 'pdf' ? `Page ${locator.page}` : `EPUB${locator.section === undefined ? '' : ` · Section ${locator.section + 1}`}`;
}
