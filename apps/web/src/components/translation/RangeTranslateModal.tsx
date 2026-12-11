import { useMemo, useRef, useState } from 'react';
import { Layers, X, AlertCircle } from 'lucide-react';
import { useI18n } from '../../i18n/useI18n';
import { useReadingStore } from '../../store/useReadingStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { formatPageRange, PageRangeError, parsePageRange } from '../../reading/range';
import type { DocumentOutline, RangeSelection } from '../../reading/types';

interface RangeTranslateModalProps {
    isOpen: boolean;
    onClose: () => void;
    onStart: (selection: RangeSelection) => void;
}

type ModalError = { key: string; values?: Record<string, string | number> } | null;

export function RangeTranslateModal({ isOpen, onClose, onStart }: RangeTranslateModalProps) {
    const outline = useReadingStore(state => state.outline);
    if (!isOpen || !outline) return null;
    return <RangeTranslateDialog outline={outline} onClose={onClose} onStart={onStart} />;
}

function RangeTranslateDialog({
    outline,
    onClose,
    onStart,
}: {
    outline: DocumentOutline;
    onClose: () => void;
    onStart: (selection: RangeSelection) => void;
}) {
    const { t } = useI18n();
    const entries = useReadingStore(state => state.entries);
    const settings = useSettingsStore();

    // PDF state: string inputs let users clear/retype freely without fighting backspace.
    const initialFrom = outline.type === 'pdf' ? outline.currentPage : 1;
    const initialTo = outline.type === 'pdf' ? Math.min(outline.totalPages, outline.currentPage + 4) : 1;
    const [pdfMode, setPdfMode] = useState<'range' | 'custom'>('range');
    const [fromInput, setFromInput] = useState(() => String(initialFrom));
    const [toInput, setToInput] = useState(() => String(initialTo));
    const [pageExpr, setPageExpr] = useState(() =>
        outline.type === 'pdf'
            ? (initialFrom === initialTo ? String(initialFrom) : `${initialFrom}-${initialTo}`)
            : ''
    );

    // EPUB state: single source of truth (`selectedIds`) keeps dropdowns and checkboxes 100% synced.
    const initialEpubIndex = useMemo(() => {
        if (outline.type !== 'epub' || !outline.items.length) return 0;
        const idx = outline.items.findIndex(item => item.sectionIndex === outline.currentSection);
        return idx >= 0 ? idx : 0;
    }, [outline]);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(() => {
        if (outline.type !== 'epub' || !outline.items.length) return new Set();
        return new Set([outline.items[initialEpubIndex].id]);
    });
    const lastClickedIdx = useRef<number | null>(initialEpubIndex);

    const epubSelection = useMemo(() => {
        if (outline.type !== 'epub') {
            return { indices: [] as number[], isContiguous: false, startValue: '', endValue: '' };
        }
        const indices: number[] = [];
        for (let i = 0; i < outline.items.length; i++) {
            if (selectedIds.has(outline.items[i].id)) indices.push(i);
        }
        if (!indices.length) {
            return { indices, isContiguous: false, startValue: '', endValue: '' };
        }
        const isContiguous = indices.every((idx, i) => idx === indices[0] + i);
        return {
            indices,
            isContiguous,
            startValue: isContiguous ? String(indices[0]) : '__custom__',
            endValue: isContiguous ? String(indices[indices.length - 1]) : '__custom__',
        };
    }, [outline, selectedIds]);

    // Cached PDF page count for current provider/model/target/style/temperature
    const cachedPdfPages = useMemo(() => {
        const pages = new Set<number>();
        if (outline.type !== 'pdf') return pages;
        for (const entry of entries) {
            if (entry.scope === 'page' && entry.locator?.type === 'pdf'
                && entry.settings.provider === settings.provider
                && entry.settings.model === settings.model
                && entry.settings.targetLanguage === settings.targetLanguage
                && entry.settings.promptStyle === settings.promptStyle
                && entry.settings.temperature === settings.temperature) {
                pages.add(entry.locator.page);
            }
        }
        return pages;
    }, [entries, outline.type, settings.model, settings.promptStyle, settings.provider, settings.targetLanguage, settings.temperature]);

    const pdfParse = useMemo((): { pages: number[]; error: ModalError } => {
        if (outline.type !== 'pdf') return { pages: [], error: null };
        if (outline.totalPages < 1) {
            return { pages: [], error: { key: 'This PDF has no readable pages.' } };
        }
        if (pdfMode === 'range') {
            const rawFrom = fromInput.trim();
            const rawTo = toInput.trim();
            if (!rawFrom || !rawTo) {
                return { pages: [], error: { key: 'Enter start and end page numbers.' } };
            }
            if (!/^\d+$/.test(rawFrom) || !/^\d+$/.test(rawTo)) {
                return { pages: [], error: { key: 'Page numbers must be between 1 and {total}.', values: { total: outline.totalPages } } };
            }
            const first = Number(rawFrom);
            const last = Number(rawTo);
            if (first < 1 || last < 1 || first > outline.totalPages || last > outline.totalPages) {
                return { pages: [], error: { key: 'Page numbers must be between 1 and {total}.', values: { total: outline.totalPages } } };
            }
            if (first > last) {
                return { pages: [], error: { key: 'Start page must be less than or equal to end page.' } };
            }
            const pages: number[] = [];
            for (let page = first; page <= last; page++) pages.push(page);
            return { pages, error: null };
        }
        try {
            return { pages: parsePageRange(pageExpr, outline.totalPages), error: null };
        } catch (err) {
            if (err instanceof PageRangeError) {
                return { pages: [], error: { key: err.key, values: err.values } };
            }
            return {
                pages: [],
                error: { key: err instanceof Error ? err.message : 'Use page numbers like 1, 1-5, or 1, 3-5.' },
            };
        }
    }, [outline, pdfMode, fromInput, toInput, pageExpr]);

    const pdfCachedCount = useMemo(() =>
        pdfParse.pages.filter(page => cachedPdfPages.has(page)).length,
        [pdfParse.pages, cachedPdfPages]
    );
    const pdfPendingCount = Math.max(0, pdfParse.pages.length - pdfCachedCount);

    const switchPdfMode = (nextMode: 'range' | 'custom') => {
        if (nextMode === pdfMode) return;
        if (nextMode === 'custom' && pdfParse.pages.length) {
            setPageExpr(formatPageRange(pdfParse.pages));
        } else if (nextMode === 'range' && pdfParse.pages.length) {
            setFromInput(String(pdfParse.pages[0]));
            setToInput(String(pdfParse.pages[pdfParse.pages.length - 1]));
        }
        setPdfMode(nextMode);
    };

    const applyEpubRange = (start: number, end: number) => {
        if (outline.type !== 'epub') return;
        const low = Math.max(0, Math.min(start, end));
        const high = Math.min(outline.items.length - 1, Math.max(start, end));
        setSelectedIds(new Set(outline.items.slice(low, high + 1).map(item => item.id)));
        lastClickedIdx.current = high;
    };

    const toggleEpubItem = (index: number, shiftKey: boolean) => {
        if (outline.type !== 'epub') return;
        const item = outline.items[index];
        if (!item) return;
        if (shiftKey && lastClickedIdx.current !== null) {
            const low = Math.min(lastClickedIdx.current, index);
            const high = Math.max(lastClickedIdx.current, index);
            setSelectedIds(prev => {
                const next = new Set(prev);
                for (let i = low; i <= high; i++) next.add(outline.items[i].id);
                return next;
            });
            lastClickedIdx.current = index;
            return;
        }
        setSelectedIds(prev => {
            const next = new Set(prev);
            if (next.has(item.id)) next.delete(item.id);
            else next.add(item.id);
            return next;
        });
        lastClickedIdx.current = index;
    };

    const canStart = outline.type === 'pdf'
        ? pdfParse.pages.length > 0 && !pdfParse.error
        : selectedIds.size > 0;

    const handleStart = () => {
        if (!canStart) return;
        if (outline.type === 'pdf') {
            onStart({ type: 'pdf', pages: pdfParse.pages });
        } else {
            const orderedIds = outline.items.filter(item => selectedIds.has(item.id)).map(item => item.id);
            onStart({ type: 'epub', itemIds: orderedIds });
        }
        onClose();
    };

    const isLargeRange = outline.type === 'pdf' ? pdfPendingCount > 20 : selectedIds.size > 5;

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
            onClick={onClose}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-label={t('Translate range')}
                data-reader-modal
                className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md max-h-[85vh] flex flex-col overflow-hidden"
                onClick={event => event.stopPropagation()}
                onKeyDown={event => {
                    if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
                }}
            >
                <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100 bg-slate-50 shrink-0">
                    <div className="flex items-center gap-2 font-semibold text-sm text-slate-800">
                        <Layers className="w-4 h-4 text-blue-600" />
                        {outline.type === 'pdf' ? t('Translate page range') : t('Translate chapters')}
                    </div>
                    <button
                        type="button"
                        autoFocus
                        aria-label={t('Close')}
                        onClick={onClose}
                        className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-200/70 rounded-full transition-colors"
                    >
                        <X className="w-4 h-4" />
                    </button>
                </div>

                <div className="p-4 space-y-4 overflow-y-auto flex-1 min-h-0">
                    <p className="text-xs text-slate-500">
                        {t('Runs in the background while you keep reading. Flipping pages will not interrupt it.')}
                    </p>

                    {outline.type === 'pdf' ? (
                        <div className="space-y-3">
                            <div className="inline-flex rounded-lg bg-slate-100 p-0.5 text-xs">
                                <button
                                    type="button"
                                    onClick={() => switchPdfMode('range')}
                                    className={`px-3 py-1 rounded-md font-medium transition-colors ${pdfMode === 'range' ? 'bg-white text-slate-800 shadow-xs' : 'text-slate-500 hover:text-slate-700'}`}
                                >
                                    {t('Continuous range')}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => switchPdfMode('custom')}
                                    className={`px-3 py-1 rounded-md font-medium transition-colors ${pdfMode === 'custom' ? 'bg-white text-slate-800 shadow-xs' : 'text-slate-500 hover:text-slate-700'}`}
                                >
                                    {t('Custom pages')}
                                </button>
                            </div>

                            {pdfMode === 'range' ? (
                                <div className="space-y-1.5">
                                    <div className="grid grid-cols-2 gap-3">
                                        <label className="space-y-1 text-xs font-medium text-slate-600">
                                            <span>{t('From page')}</span>
                                            <input
                                                type="number"
                                                inputMode="numeric"
                                                min={1}
                                                max={outline.totalPages}
                                                value={fromInput}
                                                onChange={e => setFromInput(e.target.value)}
                                                className="w-full px-2.5 py-1.5 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500"
                                            />
                                        </label>
                                        <label className="space-y-1 text-xs font-medium text-slate-600">
                                            <span>{t('To page')}</span>
                                            <input
                                                type="number"
                                                inputMode="numeric"
                                                min={1}
                                                max={outline.totalPages}
                                                value={toInput}
                                                onChange={e => setToInput(e.target.value)}
                                                className="w-full px-2.5 py-1.5 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500"
                                            />
                                        </label>
                                    </div>
                                    <span className="block text-[11px] text-slate-400">
                                        {t('Total {total} pages', { total: outline.totalPages })}
                                    </span>
                                </div>
                            ) : (
                                <label className="block space-y-1 text-xs font-medium text-slate-600">
                                    <span>{t('Custom page range')}</span>
                                    <input
                                        type="text"
                                        value={pageExpr}
                                        onChange={e => setPageExpr(e.target.value)}
                                        placeholder={`1, 3-${Math.min(5, outline.totalPages)}`}
                                        className="w-full px-2.5 py-1.5 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500"
                                    />
                                    <span className="block text-[11px] font-normal text-slate-400">
                                        {t('Total {total} pages · e.g. 5-10 or 1, 3-5', { total: outline.totalPages })}
                                    </span>
                                </label>
                            )}

                            {pdfParse.error ? (
                                <p role="alert" className="text-xs text-red-600 flex items-center gap-1.5">
                                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                    {t(pdfParse.error.key, pdfParse.error.values)}
                                </p>
                            ) : (
                                <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-600 space-y-0.5">
                                    <div>
                                        {t('{count} page(s) selected', { count: pdfParse.pages.length })}
                                        {pdfCachedCount > 0 && ` · ${t('{count} cached (skipped)', { count: pdfCachedCount })}`}
                                    </div>
                                    {pdfMode === 'custom' && (
                                        <div className="text-[11px] text-slate-400 truncate">
                                            {formatPageRange(pdfParse.pages)}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    ) : (
                        <div className="space-y-3">
                            {outline.items.length > 1 && (
                                <div className="grid grid-cols-2 gap-2">
                                    <label className="space-y-1 text-xs font-medium text-slate-600">
                                        <span>{t('Start chapter')}</span>
                                        <select
                                            value={epubSelection.startValue}
                                            onChange={e => {
                                                const nextStart = Number(e.target.value);
                                                if (!Number.isInteger(nextStart)) return;
                                                const nextEnd = epubSelection.isContiguous
                                                    ? epubSelection.indices[epubSelection.indices.length - 1]
                                                    : nextStart;
                                                applyEpubRange(nextStart, nextEnd);
                                            }}
                                            className="w-full px-2 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-700"
                                        >
                                            {!epubSelection.indices.length && (
                                                <option value="" disabled>{t('Select chapter')}</option>
                                            )}
                                            {epubSelection.indices.length > 0 && !epubSelection.isContiguous && (
                                                <option value="__custom__" disabled>
                                                    {t('Custom selection ({count})', { count: epubSelection.indices.length })}
                                                </option>
                                            )}
                                            {outline.items.map((item, idx) => (
                                                <option key={item.id} value={String(idx)}>{item.label}</option>
                                            ))}
                                        </select>
                                    </label>
                                    <label className="space-y-1 text-xs font-medium text-slate-600">
                                        <span>{t('End chapter')}</span>
                                        <select
                                            value={epubSelection.endValue}
                                            onChange={e => {
                                                const nextEnd = Number(e.target.value);
                                                if (!Number.isInteger(nextEnd)) return;
                                                const nextStart = epubSelection.isContiguous
                                                    ? epubSelection.indices[0]
                                                    : nextEnd;
                                                applyEpubRange(nextStart, nextEnd);
                                            }}
                                            className="w-full px-2 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-700"
                                        >
                                            {!epubSelection.indices.length && (
                                                <option value="" disabled>{t('Select chapter')}</option>
                                            )}
                                            {epubSelection.indices.length > 0 && !epubSelection.isContiguous && (
                                                <option value="__custom__" disabled>
                                                    {t('Custom selection ({count})', { count: epubSelection.indices.length })}
                                                </option>
                                            )}
                                            {outline.items.map((item, idx) => (
                                                <option key={item.id} value={String(idx)}>{item.label}</option>
                                            ))}
                                        </select>
                                    </label>
                                </div>
                            )}

                            <div className="flex items-center justify-between text-xs">
                                <span className="text-slate-500">
                                    {t('{count} chapter(s) selected', { count: selectedIds.size })}
                                </span>
                                <div className="flex items-center gap-2">
                                    <button
                                        type="button"
                                        onClick={() => applyEpubRange(initialEpubIndex, initialEpubIndex)}
                                        className="text-blue-600 hover:underline"
                                    >
                                        {t('Current chapter')}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setSelectedIds(new Set())}
                                        className="text-slate-400 hover:text-slate-600"
                                    >
                                        {t('Clear')}
                                    </button>
                                </div>
                            </div>

                            <div className="border border-slate-200 rounded-lg max-h-56 overflow-y-auto divide-y divide-slate-100">
                                {outline.items.map((item, idx) => {
                                    const checked = selectedIds.has(item.id);
                                    const isCurrent = item.sectionIndex === outline.currentSection;
                                    return (
                                        <label
                                            key={item.id}
                                            className={`flex items-center gap-2 px-3 py-2 text-xs cursor-pointer hover:bg-slate-50 ${checked ? 'bg-blue-50/40' : ''}`}
                                            style={{ paddingLeft: `${12 + Math.min(item.depth, 3) * 14}px` }}
                                            onClick={e => {
                                                if (e.shiftKey) {
                                                    e.preventDefault();
                                                    toggleEpubItem(idx, true);
                                                }
                                            }}
                                        >
                                            <input
                                                type="checkbox"
                                                checked={checked}
                                                onChange={() => toggleEpubItem(idx, false)}
                                                className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 shrink-0"
                                            />
                                            <span className="truncate flex-1 text-slate-700" title={item.label}>
                                                {item.label}
                                            </span>
                                            {isCurrent && (
                                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 shrink-0">
                                                    {t('Current')}
                                                </span>
                                            )}
                                        </label>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    {settings.provider === 'local' && (
                        <p className="text-[11px] text-slate-400">
                            {t('Local model mode splits long content into smaller chunks for stability.')}
                        </p>
                    )}

                    {isLargeRange && (
                        <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
                            {t('Large range selected. Translation runs step by step and can be paused or stopped anytime.')}
                        </div>
                    )}
                </div>

                <div className="px-4 py-3 border-t border-slate-100 bg-slate-50 flex justify-end gap-2 shrink-0">
                    <button
                        type="button"
                        onClick={onClose}
                        className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70 rounded-lg transition-colors"
                    >
                        {t('Cancel')}
                    </button>
                    <button
                        type="button"
                        disabled={!canStart}
                        onClick={handleStart}
                        className="px-3.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                        {t('Start background translation')}
                    </button>
                </div>
            </div>
        </div>
    );
}
