import { useI18n } from '../../i18n/useI18n';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Check, ChevronDown, ChevronRight, Copy, Download, Layers, Loader2, LocateFixed, MapPin, PanelRightClose, Pause, Play, RotateCcw, Sparkles, Square, Trash2, X } from 'lucide-react';
import { buildSystemPrompt, translateText } from '@readacross/core';
import type { PromptStyle } from '@readacross/core';
import { useSettingsStore } from '../../store/useSettingsStore';
import { useFileStore } from '../../store/useFileStore';
import { useReadingStore } from '../../store/useReadingStore';
import { useTranslationJobStore } from '../../store/useTranslationJobStore';
import type { BatchJobItem } from '../../store/useTranslationJobStore';
import { compareRecords, digest, locatorOverlapsViewport, normalizeText } from '../../reading/policy';
import { buildReadingMarkdown } from '../../reading/markdown';
import { RangeTranslateModal } from './RangeTranslateModal';
import type { RangeSelection, TranslationRecord, TranslationSettings } from '../../reading/types';

interface TranslationPanelProps {
    onClose: () => void;
    isOpen: boolean;
    autoTranslate?: boolean;
    onAutoTranslateConsumed?: () => void;
    getLatestSelection?: () => string;
}
interface Draft { revision: number; text: string; translation: string; loading: boolean }

function splitChunkLabel(label?: string): { base: string; part: string } {
    if (!label) return { base: '', part: '' };
    const match = /^(.*?)\s*\((\d+\/\d+)\)$/.exec(label);
    return match ? { base: match[1].trim(), part: match[2] } : { base: label.trim(), part: '' };
}

export function TranslationPanel({ onClose, isOpen, autoTranslate, onAutoTranslateConsumed, getLatestSelection }: TranslationPanelProps) {
    const { t, locationLabel } = useI18n();
    const settings = useSettingsStore();
    const { file, inputMode, pastedText, images, selection, getPageText, newContentStart, clearNewContentStart } = useFileStore();
    const { revision, session, document: savedDocument, entries: savedEntries, ready, status, error: storageError, bridge, outline, viewport } = useReadingStore();
    const job = useTranslationJobStore();

    const [temporary, setTemporary] = useState<{ session: number; entries: TranslationRecord[] }>({ session, entries: [] });
    const [tempDraft, setTempDraft] = useState<Draft | null>(null);
    const [failure, setFailure] = useState<{ revision: number; message: string } | null>(null);
    const [feedback, setFeedback] = useState<{ revision: number; message: string } | null>(null);
    const [expanded, setExpanded] = useState<Set<string>>(new Set());
    const [copied, setCopied] = useState('');
    const [jumpedEntryId, setJumpedEntryId] = useState('');
    const [exportOpen, setExportOpen] = useState(false);
    const [rangeOpen, setRangeOpen] = useState(false);
    const [showFailedItems, setShowFailedItems] = useState(false);
    const [followingReading, setFollowingReading] = useState(true);
    const [newOutput, setNewOutput] = useState({ session, value: false });
    const [windowSelection, setWindowSelection] = useState(false);
    const scroll = useRef<HTMLDivElement>(null);
    const exportArea = useRef<HTMLDivElement>(null);
    const exportButton = useRef<HTMLButtonElement>(null);
    const tempRequest = useRef<{ controller: AbortController; revision: number } | null>(null);
    const followingBottom = useRef(true);
    const restored = useRef<number | null>(null);
    const observedOutput = useRef({ session: -1, characters: 0, count: 0 });
    const lastViewportKey = useRef<string>('');
    const locatedEntryId = useRef<string | null>(null);

    const jobMatchesDocument = !!file && job.revision === revision;
    const jobDraft = jobMatchesDocument ? job.activeDraft : null;
    const activePriorityDraft = file ? (jobDraft?.kind === 'priority' ? jobDraft : null) : (tempDraft?.revision === revision ? tempDraft : null);
    const activeBatchDraft = file && jobDraft?.kind === 'batch' ? jobDraft : null;
    const priorityLoading = file ? (job.priorityActive || job.priorityQueued > 0) : !!activePriorityDraft?.loading;
    const entries = useMemo(
        () => (file ? savedEntries : temporary.session === session ? temporary.entries : []),
        [file, savedEntries, temporary, session]
    );
    const history = useMemo(() => [...entries].sort(compareRecords), [entries]);
    const error = failure?.revision === revision ? failure.message : (jobMatchesDocument ? job.error : null);
    const info = feedback?.revision === revision ? feedback.message : null;
    const hasSelection = !!selection.trim() || windowSelection;

    // Background job metrics
    const batchCounts = useMemo(() => {
        if (!jobMatchesDocument || job.status === 'idle') return null;
        let done = 0; let cached = 0; let skipped = 0; let failed = 0; let queued = 0;
        let runningItem: BatchJobItem | undefined;
        let firstResultEntryId: string | null = null;
        for (const item of job.items) {
            if (item.status === 'done') {
                done++;
                if (!firstResultEntryId && item.entryId) firstResultEntryId = item.entryId;
            } else if (item.status === 'cached') {
                cached++;
                if (!firstResultEntryId && item.entryId) firstResultEntryId = item.entryId;
            } else if (item.status === 'skipped') skipped++;
            else if (item.status === 'failed') failed++;
            else if (item.status === 'queued') queued++;
            else if (item.status === 'running') runningItem = item;
        }
        const total = job.items.length;
        const settled = done + cached + skipped + failed;
        const failedItems = job.items.filter(item => item.status === 'failed');
        return { done, cached, skipped, failed, queued, total, settled, runningItem, failedItems, firstResultEntryId };
    }, [jobMatchesDocument, job.items, job.status]);

    // Active viewport matching (for PDF page & zoom-invariant EPUB CFI overlap)
    const viewportMatches = useMemo(() => {
        const matched = new Set<string>();
        if (!file || !viewport) return { set: matched, firstId: null as string | null };
        let firstId: string | null = null;
        for (const entry of history) {
            if (locatorOverlapsViewport(entry.locator, viewport)) {
                matched.add(entry.id);
                if (!firstId) firstId = entry.id;
            }
        }
        return { set: matched, firstId };
    }, [file, viewport, history]);

    const batchDraftInViewport = !!activeBatchDraft && locatorOverlapsViewport(activeBatchDraft.locator, viewport);

    const scrollToEntry = useCallback((entryId: string, smooth = true) => {
        const element = document.getElementById(`translation-${entryId}`);
        if (element && scroll.current) {
            const top = Math.max(0, element.offsetTop - scroll.current.offsetTop - 12);
            if (smooth && typeof scroll.current.scrollTo === 'function') {
                scroll.current.scrollTo({ top, behavior: 'smooth' });
            } else {
                scroll.current.scrollTop = top;
            }
        }
    }, []);

    useEffect(() => {
        const check = () => {
            const value = window.getSelection();
            const reader = document.getElementById('reader-content');
            setWindowSelection(!!(value?.toString().trim() && value.anchorNode && reader?.contains(value.anchorNode)));
        };
        document.addEventListener('selectionchange', check);
        return () => document.removeEventListener('selectionchange', check);
    }, []);
    useEffect(() => () => { tempRequest.current?.controller.abort(); tempRequest.current = null; }, [revision]);
    useEffect(() => {
        if (!exportOpen) return;
        const pointer = (event: PointerEvent) => {
            if (!exportArea.current?.contains(event.target as Node)) setExportOpen(false);
        };
        const key = (event: KeyboardEvent) => {
            if (event.key === 'Escape') { setExportOpen(false); exportButton.current?.focus(); }
        };
        document.addEventListener('pointerdown', pointer); document.addEventListener('keydown', key);
        return () => { document.removeEventListener('pointerdown', pointer); document.removeEventListener('keydown', key); };
    }, [exportOpen]);
    useLayoutEffect(() => {
        if (!isOpen || !scroll.current || (file && !ready) || restored.current === session) return;
        scroll.current.scrollTop = savedDocument?.translationScroll || 0;
        followingBottom.current = scroll.current.scrollHeight - scroll.current.clientHeight - scroll.current.scrollTop < 80;
        restored.current = session;
        observedOutput.current = { session, characters: activePriorityDraft?.translation.length || 0, count: entries.length };
    }, [isOpen, file, ready, savedDocument, session, activePriorityDraft?.translation.length, entries.length]);

    // Auto-scroll to bottom ONLY for interactive priority/temporary output (never hijack on background batch completion or pause).
    useEffect(() => {
        if (!isOpen || restored.current !== session) return;
        const previous = observedOutput.current;
        const characters = activePriorityDraft?.translation.length || 0;
        const count = file ? previous.count : entries.length;
        if (previous.session === session && previous.characters === characters && previous.count === count) return;
        observedOutput.current = { session, characters, count };
        const frame = requestAnimationFrame(() => {
            if (followingBottom.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
            else if (activePriorityDraft?.translation || (!file && entries.length)) setNewOutput({ session, value: true });
        });
        return () => cancelAnimationFrame(frame);
    }, [activePriorityDraft?.translation, entries.length, isOpen, session, file]);

    // Follow reading viewport on left page turn / zoom reflow.
    useEffect(() => {
        if (!isOpen || !file || !viewport || !followingReading || !viewportMatches.firstId) return;
        const key = viewport.type === 'pdf'
            ? `pdf:${viewport.page}`
            : `epub:${viewport.section}:${viewport.cfi}:${viewport.endCfi}`;
        if (lastViewportKey.current === key) return;
        lastViewportKey.current = key;
        const targetId = viewportMatches.firstId;
        const frame = requestAnimationFrame(() => scrollToEntry(targetId, true));
        return () => cancelAnimationFrame(frame);
    }, [isOpen, file, viewport, followingReading, viewportMatches.firstId, scrollToEntry]);

    const run = useCallback(async (scope: 'selection' | 'page') => {
        if (file) {
            if (!ready || priorityLoading) return;
            setFailure(null); setFeedback(null);
            try {
                const snapshot = scope === 'page' ? await bridge?.readSource() : useReadingStore.getState().selection;
                const originalText = snapshot?.text || (scope === 'selection' ? selection : '');
                const result = await useTranslationJobStore.getState().runPriority({
                    scope,
                    text: originalText,
                    locator: snapshot?.locator,
                });
                if (useReadingStore.getState().revision !== revision) return;
                if (result.kind === 'cached') {
                    setFeedback({
                        revision,
                        message: result.needsSave
                            ? 'Showing the existing translation · not saved.'
                            : 'Showing the saved translation.',
                    });
                    requestAnimationFrame(() => scrollToEntry(result.entryId, false));
                } else if (result.kind === 'aborted') {
                    setFailure({ revision, message: 'Translation stopped. Unfinished output was not saved.' });
                } else if (result.kind === 'error') {
                    setFailure({ revision, message: result.message });
                } else if (result.kind === 'done') {
                    requestAnimationFrame(() => scrollToEntry(result.entry.id, true));
                }
            } catch (cause) {
                if (useReadingStore.getState().revision !== revision) return;
                setFailure({ revision, message: cause instanceof Error ? cause.message : 'Translation failed.' });
            }
            return;
        }

        // Temporary text / image OCR sessions (unchanged immediate flow)
        if (tempRequest.current) return;
        const controller = new AbortController();
        const task = { controller, revision };
        tempRequest.current = task;
        const valid = () => tempRequest.current === task && useReadingStore.getState().revision === revision && !controller.signal.aborted;
        setFailure(null); setFeedback(null);
        setTempDraft({ revision, text: '', translation: '', loading: true });
        let originalText = '';
        let fullTranslation = '';
        try {
            if (scope === 'selection') originalText = getLatestSelection?.() || selection;
            else {
                originalText = await getPageText?.() || '';
                if (inputMode === 'text' && newContentStart !== null && pastedText) {
                    originalText = pastedText.slice(newContentStart); clearNewContentStart();
                }
            }
            if (!valid()) return;
            originalText = normalizeText(originalText);
            if (!originalText) throw new Error(scope === 'selection' ? 'Please select text in the original to translate.' : 'No text found on the current page.');
            setTempDraft({ revision, text: originalText, translation: '', loading: true });
            const systemPrompt = buildSystemPrompt(settings.promptStyle, settings.targetLanguage, settings.getActiveCustomPrompt());
            const configuration: TranslationSettings = {
                provider: settings.provider, model: settings.model,
                targetLanguage: settings.targetLanguage, promptStyle: settings.promptStyle, temperature: settings.temperature,
                systemPrompt, endpointHash: await digest(settings.baseUrl || ''),
            };
            if (!valid()) return;
            if (!settings.apiKey && settings.provider !== 'local' && settings.provider !== 'hosted') throw new Error('Please configure an API key in settings first.');
            await translateText(originalText, {
                provider: settings.provider, apiKey: settings.apiKey, baseUrl: settings.baseUrl,
                model: settings.model, temperature: settings.temperature, systemPrompt,
                targetLanguage: settings.targetLanguage, signal: controller.signal,
                onStream: chunk => {
                    if (!valid()) return;
                    fullTranslation += chunk;
                    setTempDraft({ revision, text: originalText, translation: fullTranslation, loading: true });
                },
            });
            if (!valid()) return;
            if (!fullTranslation.trim()) throw new Error('The model returned an empty translation. Please try again.');
            const entry: TranslationRecord = {
                id: crypto.randomUUID(),
                originalText, translation: fullTranslation, createdAt: new Date().toISOString(), scope,
                settings: configuration,
            };
            setTempDraft(null);
            setTemporary(previous => ({ session, entries: [...(previous.session === session ? previous.entries : []), entry] }));
        } catch (cause) {
            if (tempRequest.current !== task || useReadingStore.getState().revision !== revision) return;
            setTempDraft(fullTranslation ? { revision, text: originalText, translation: fullTranslation, loading: false } : null);
            setFailure({ revision, message: controller.signal.aborted ? 'Translation stopped. Unfinished output was not saved.' : cause instanceof Error ? cause.message : 'Translation failed.' });
        } finally {
            if (tempRequest.current === task) tempRequest.current = null;
        }
    }, [file, ready, priorityLoading, revision, bridge, selection, getLatestSelection, getPageText, inputMode, newContentStart, pastedText, clearNewContentStart, settings, session, scrollToEntry]);

    useEffect(() => {
        if (!file && autoTranslate && isOpen && getPageText && !priorityLoading) {
            onAutoTranslateConsumed?.();
            void run('page');
        }
    }, [file, autoTranslate, isOpen, getPageText, priorityLoading, onAutoTranslateConsumed, run]);

    const handleStartRange = (selectedRange: RangeSelection) => {
        setFailure(null);
        setFeedback(null);
        setShowFailedItems(false);
        void useTranslationJobStore.getState().startRangeJob(selectedRange);
    };

    const exportNote = () => buildReadingMarkdown(file?.name || (inputMode === 'text' ? 'Pasted Text' : `${images.length} Image OCR`),
        file ? savedDocument?.type.toUpperCase() || 'FILE' : inputMode === 'image' ? 'OCR' : 'Text', entries, savedDocument?.id);
    const exportMarkdown = async (download: boolean) => {
        setExportOpen(false);
        try {
            const note = exportNote();
            if (download) {
                const url = URL.createObjectURL(new Blob([note.markdown], { type: 'text/markdown;charset=utf-8' }));
                const anchor = document.createElement('a'); anchor.href = url; anchor.download = note.fileName; anchor.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            } else await navigator.clipboard.writeText(note.markdown);
            setFeedback({ revision, message: download ? 'Markdown downloaded.' : 'Markdown copied.' });
            setTimeout(() => setFeedback(null), 2500);
        } catch { setFailure({ revision, message: 'Could not export Markdown. Please try again.' }); }
    };
    const jumpToNew = () => {
        if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
        followingBottom.current = true; setNewOutput({ session, value: false });
    };
    const syncToReading = () => {
        setFollowingReading(true);
        lastViewportKey.current = '';
        if (viewportMatches.firstId) scrollToEntry(viewportMatches.firstId, true);
    };
    const jumpToBatchResult = () => {
        const targetId = batchCounts?.firstResultEntryId;
        if (!targetId) return;
        setFollowingReading(false);
        scrollToEntry(targetId, true);
        setJumpedEntryId(targetId);
        setTimeout(() => setJumpedEntryId(current => current === targetId ? '' : current), 1800);
    };
    const stopInteractive = () => {
        if (file) useTranslationJobStore.getState().stopPriority();
        else tempRequest.current?.controller.abort();
    };

    return <div className="flex flex-col h-full w-full min-w-0">
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-100 bg-blue-50/60">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-700"><Sparkles className="w-4 h-4 text-blue-500" />{t("AI Translation")}</div>
            <div className="flex items-center gap-1">
                {!file && entries.length > 0 && <button aria-label={t("Clear temporary translations")} title={t("Clear temporary translations")} className="p-2 text-slate-400 hover:text-red-500" onClick={() => { setTemporary({ session, entries: [] }); setTempDraft(null); }}><Trash2 className="w-4 h-4" /></button>}
                <div className="relative" ref={exportArea}>
                    <button ref={exportButton} disabled={!entries.length} aria-haspopup="menu" aria-expanded={exportOpen}
                        className="flex items-center gap-1 text-xs px-2 py-1.5 rounded border border-slate-200 bg-white disabled:opacity-40 hover:bg-slate-50" onClick={() => setExportOpen(value => !value)}
                        onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setExportOpen(true); requestAnimationFrame(() => exportArea.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()); } }}>{t("Export")}<ChevronDown className="w-3 h-3" /></button>
                    {exportOpen && <div role="menu" aria-label={t("Export completed translations")} className="absolute right-0 top-full mt-1 z-30 w-48 p-1 bg-white rounded-lg border border-slate-200 shadow-lg"
                        onKeyDown={event => {
                            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
                            event.preventDefault(); const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
                            const index = items.indexOf(document.activeElement as HTMLButtonElement);
                            items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
                        }}>
                        {file && <p className="px-2 py-1 text-[11px] text-slate-400">{t("Completed translations in this file")}</p>}
                        <button role="menuitem" onClick={() => void exportMarkdown(false)} className="w-full flex gap-2 items-center rounded px-2 py-2 text-xs text-slate-600 hover:bg-slate-50 focus:bg-slate-50"><Copy className="w-3.5 h-3.5" />{t("Copy Markdown")}</button>
                        <button role="menuitem" onClick={() => void exportMarkdown(true)} className="w-full flex gap-2 items-center rounded px-2 py-2 text-xs text-slate-600 hover:bg-slate-50 focus:bg-slate-50"><Download className="w-3.5 h-3.5" />{t("Download .md")}</button>
                    </div>}
                </div>
                <button data-close-translation onClick={onClose} aria-label={t("Close sidebar")} title={t("Close sidebar")} className="p-2 text-slate-400 hover:text-slate-600"><PanelRightClose className="w-4 h-4" /></button>
            </div>
        </div>
        {file && <div className="px-4 py-2 text-xs text-slate-400" role="status">{status === 'loading' ? t("Saving / restoring…") : status === 'saved' ? t("Saved on this device") : status === 'translations-only' ? t("Translations saved · original file not retained") : t("Not saved on this device")}{storageError && <p className="mt-1 text-amber-700">{t(storageError)}</p>}</div>}

        <div
            ref={scroll}
            className="flex-1 min-h-0 overflow-auto p-4 space-y-4 relative"
            onWheel={() => { if (file && followingReading) setFollowingReading(false); }}
            onTouchStart={() => { if (file && followingReading) setFollowingReading(false); }}
            onPointerDown={() => { if (file && followingReading) setFollowingReading(false); }}
            onScroll={event => {
                const element = event.currentTarget;
                followingBottom.current = element.scrollHeight - element.clientHeight - element.scrollTop < 80;
                if (followingBottom.current) setNewOutput({ session, value: false });
                if (file && ready && restored.current === session) useReadingStore.getState().setTranslationScroll(element.scrollTop);
            }}
        >
            {history.map((entry, index) => {
                const isActive = viewportMatches.set.has(entry.id);
                const isPdfEntry = entry.locator?.type === 'pdf';
                const parsedLabel = splitChunkLabel(entry.label);
                const prevEntry = index > 0 ? history[index - 1] : null;
                const prevChapter = prevEntry?.scope === 'chapter' ? splitChunkLabel(prevEntry.label).base : '';
                const showChapterHeading = entry.scope === 'chapter' && !!parsedLabel.base && parsedLabel.base !== prevChapter;
                const pdfPrefix = isPdfEntry && entry.locator ? locationLabel(entry.locator) : '';
                const trailingBadge = entry.scope === 'chapter'
                    ? parsedLabel.part
                    : (!isPdfEntry && entry.locator ? locationLabel(entry.locator) : '');
                const fullTooltip = entry.label || (entry.locator ? locationLabel(entry.locator) : undefined);

                return <div key={entry.id} id={`translation-${entry.id}`} tabIndex={entry.locator ? 0 : undefined}
                    className="space-y-1.5 outline-offset-4 focus-visible:outline-blue-400"
                    onMouseEnter={() => {
                        if (locatedEntryId.current !== entry.id) locatedEntryId.current = null;
                        bridge?.highlight(entry.locator || null);
                    }}
                    onMouseLeave={() => {
                        if (locatedEntryId.current !== entry.id) bridge?.highlight(null);
                    }}
                    onFocus={() => {
                        if (locatedEntryId.current !== entry.id) locatedEntryId.current = null;
                        bridge?.highlight(entry.locator || null);
                    }}
                    onBlur={event => {
                        if (!event.currentTarget.contains(event.relatedTarget) && locatedEntryId.current !== entry.id) {
                            bridge?.highlight(null);
                        }
                    }}>
                    {showChapterHeading && (
                        <div className="pt-1 text-[11px] font-medium text-slate-500 truncate" title={parsedLabel.base}>
                            {parsedLabel.base}
                        </div>
                    )}
                    <button
                        title={fullTooltip}
                        className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-600 w-full min-w-0 text-left"
                        onClick={() => setExpanded(previous => { const next = new Set(previous); if (next.has(entry.id)) next.delete(entry.id); else next.add(entry.id); return next; })}
                    >
                        {expanded.has(entry.id) ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
                        <span className="truncate flex-1 min-w-0">
                            {pdfPrefix && `${pdfPrefix} · `}{entry.originalText.slice(0, 90)}
                        </span>
                        {trailingBadge && (
                            <span className="text-[11px] text-slate-400/80 shrink-0 tabular-nums">
                                {trailingBadge}
                            </span>
                        )}
                    </button>
                    {expanded.has(entry.id) && <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-sm leading-relaxed text-slate-600 whitespace-pre-wrap">{entry.originalText}</div>}
                    <div className={`p-4 rounded-lg border text-slate-800 transition-colors ${jumpedEntryId === entry.id ? 'bg-blue-50 border-blue-400 ring-2 ring-blue-200/80' : isActive ? 'bg-blue-50/80 border-blue-300' : 'bg-blue-50/45 border-blue-100'}`}>
                        <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">{entry.translation}</p>
                        <div className="flex justify-end gap-2 mt-2 text-xs text-slate-400">
                            <button aria-label={t("Copy translation")} title={t("Copy translation")} className="p-1.5 hover:text-blue-600 focus-visible:text-blue-600" onClick={async () => {
                                try { await navigator.clipboard.writeText(entry.translation); setCopied(entry.id); setTimeout(() => setCopied(''), 2000); }
                                catch { setFailure({ revision, message: 'Could not copy the translation.' }); }
                            }}>{copied === entry.id ? <Check className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5" />}</button>
                            {entry.locator && <button className="flex gap-1 items-center hover:text-blue-600" onClick={() => {
                                locatedEntryId.current = entry.id;
                                void useReadingStore.getState().locate(entry.locator!);
                                if (window.innerWidth < 1024) onClose();
                            }}><MapPin className="w-3 h-3" />{t("Locate source")}</button>}
                        </div>
                    </div>
                </div>;
            })}

            {activeBatchDraft && batchDraftInViewport && (
                <div className="rounded-lg border border-blue-200 bg-blue-50/70 p-4 text-sm leading-relaxed text-slate-800 whitespace-pre-wrap break-words space-y-1.5">
                    <div className="text-[11px] font-medium text-blue-600 flex items-center gap-1.5">
                        <Loader2 className="w-3 h-3 animate-spin" />
                        {activeBatchDraft.locator?.type === 'pdf' ? locationLabel(activeBatchDraft.locator) : activeBatchDraft.label}
                    </div>
                    {activeBatchDraft.translation || <span className="text-slate-400 text-xs">{t("Translating…")}</span>}
                </div>
            )}

            {activePriorityDraft && <div className="rounded-lg border border-blue-100 bg-blue-50/60 p-4 text-sm leading-relaxed text-slate-800 whitespace-pre-wrap break-words">
                {activePriorityDraft.translation || <span className="flex gap-2 items-center text-slate-400"><Loader2 className="w-4 h-4 animate-spin" />{t("Translating…")}</span>}
                {!activePriorityDraft.loading && <p className="mt-2 text-xs text-amber-700">{t("Incomplete · not saved or exported")}</p>}
            </div>}

            {file && job.priorityQueued > 0 && !activePriorityDraft && (
                <div className="rounded-lg border border-blue-100 bg-blue-50/40 px-3 py-2 text-xs text-blue-700 flex items-center gap-2">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    {t('Queued next after current block…')}
                </div>
            )}

            {error && <div role="alert" className="flex gap-2 text-xs text-red-600 bg-red-50 border border-red-100 rounded-lg p-3"><X className="w-4 h-4 shrink-0" />{t(error)}</div>}
            {info && <p role="status" className="text-xs text-emerald-700">{t(info)}</p>}
            {!entries.length && !activePriorityDraft && !activeBatchDraft && !error && !batchCounts && <p className="py-12 text-center text-sm text-slate-400">{t("Select text or translate the current page.")}</p>}
        </div>

        <div className="flex items-center justify-center gap-2 empty:hidden mb-2 px-3">
            {file && !followingReading && viewportMatches.firstId && (
                <button type="button" onClick={syncToReading} className="px-3 py-1.5 text-xs rounded-full border border-slate-200 bg-white text-slate-600 hover:text-blue-600 hover:border-blue-200 shadow-sm flex items-center gap-1">
                    <LocateFixed className="w-3 h-3" />
                    {t('Sync to reading')}
                </button>
            )}
            {newOutput.session === session && newOutput.value && (
                <button onClick={jumpToNew} className="px-3 py-1.5 text-xs rounded-full border border-blue-100 bg-white text-blue-600 shadow-sm flex items-center gap-1">
                    {t("New translation")}<ArrowDown className="w-3 h-3" />
                </button>
            )}
        </div>

        {/* Quiet bottom background-job status strip (docked above action footer, out of reading focal area) */}
        {batchCounts && (
            <div className="border-t border-slate-100 bg-slate-50/90 text-xs shrink-0" role="status">
                {(job.status === 'running' || job.status === 'paused' || job.status === 'extracting') && batchCounts.total > 0 && (
                    <div className="w-full h-[2px] bg-slate-200/70 overflow-hidden">
                        <div
                            className={`h-full transition-[width] duration-300 ${job.status === 'paused' ? 'bg-slate-400/70' : 'bg-blue-500/75'}`}
                            style={{ width: `${Math.round((batchCounts.settled / batchCounts.total) * 100)}%` }}
                        />
                    </div>
                )}
                <div className="px-3 py-1.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex items-center gap-1.5 text-slate-600">
                            {(job.status === 'running' || job.status === 'extracting') && <Loader2 className="w-3 h-3 animate-spin text-slate-400 shrink-0" />}
                            {job.status === 'done' && <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                            <span className="truncate">
                                {job.status === 'extracting'
                                    ? t('Preparing range…')
                                    : job.status === 'running'
                                        ? (batchCounts.runningItem
                                            ? t('Translating {label} ({done}/{total})', {
                                                label: batchCounts.runningItem.scope === 'page' && batchCounts.runningItem.locator.type === 'pdf'
                                                    ? locationLabel(batchCounts.runningItem.locator)
                                                    : splitChunkLabel(batchCounts.runningItem.label).base || batchCounts.runningItem.label,
                                                done: batchCounts.settled,
                                                total: batchCounts.total,
                                            })
                                            : t('Background translating ({done}/{total})', { done: batchCounts.settled, total: batchCounts.total }))
                                        : job.status === 'paused'
                                            ? t('Paused ({done}/{total})', { done: batchCounts.settled, total: batchCounts.total })
                                            : job.status === 'stopped'
                                                ? t('Stopped ({done}/{total})', { done: batchCounts.settled, total: batchCounts.total })
                                                : t('Range complete ({done}/{total})', { done: batchCounts.done + batchCounts.cached, total: batchCounts.total })}
                            </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                            {batchCounts.firstResultEntryId && (
                                <button
                                    type="button"
                                    onClick={jumpToBatchResult}
                                    className="px-1.5 py-0.5 rounded text-[11px] font-medium text-blue-600 hover:bg-blue-50 transition-colors"
                                >
                                    {job.status === 'running' ? t('View') : t('View results')}
                                </button>
                            )}
                            {job.status === 'running' && (
                                <button type="button" onClick={() => job.pause()} title={t('Pause')} aria-label={t('Pause')}
                                    className="p-1 rounded hover:bg-slate-200/70 text-slate-500 hover:text-slate-700">
                                    <Pause className="w-3.5 h-3.5" />
                                </button>
                            )}
                            {(job.status === 'paused' || (job.status === 'stopped' && batchCounts.queued > 0)) && (
                                <button type="button" onClick={() => job.resume()} title={t('Resume')} aria-label={t('Resume')}
                                    className="p-1 rounded hover:bg-blue-50 text-blue-600">
                                    <Play className="w-3.5 h-3.5" />
                                </button>
                            )}
                            {(job.status === 'running' || job.status === 'extracting' || job.status === 'paused') && (
                                <button type="button" onClick={() => job.stopBatch()} title={t('Stop')} aria-label={t('Stop')}
                                    className="p-1 rounded hover:bg-rose-50 text-rose-500 hover:text-rose-600">
                                    <Square className="w-3.5 h-3.5" />
                                </button>
                            )}
                            {job.status !== 'running' && job.status !== 'extracting' && batchCounts.failed > 0 && (
                                <button type="button" onClick={() => job.retryFailed()}
                                    className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-white border border-slate-200 text-[11px] text-blue-600 hover:bg-blue-50">
                                    <RotateCcw className="w-3 h-3" />
                                    {t('Retry failed')}
                                </button>
                            )}
                            {(job.status === 'done' || job.status === 'stopped') && (
                                <button type="button" onClick={() => job.dismissJob()} title={t('Close')} aria-label={t('Close')}
                                    className="p-1 rounded hover:bg-slate-200/70 text-slate-400 hover:text-slate-600">
                                    <X className="w-3.5 h-3.5" />
                                </button>
                            )}
                        </div>
                    </div>
                    {(batchCounts.cached > 0 || batchCounts.skipped > 0 || batchCounts.failed > 0) && (
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400">
                            {batchCounts.cached > 0 && <span>{t('{count} cached', { count: batchCounts.cached })}</span>}
                            {batchCounts.skipped > 0 && <span>{t('{count} skipped', { count: batchCounts.skipped })}</span>}
                            {batchCounts.failed > 0 && (
                                <button type="button" onClick={() => setShowFailedItems(value => !value)} className="text-red-600 hover:underline">
                                    {t('{count} failed', { count: batchCounts.failed })}
                                </button>
                            )}
                        </div>
                    )}
                    {showFailedItems && batchCounts.failedItems.length > 0 && (
                        <ul className="pt-1 border-t border-slate-200/70 space-y-1 text-[11px] text-red-600 max-h-24 overflow-y-auto">
                            {batchCounts.failedItems.map(item => (
                                <li key={item.key} className="truncate" title={item.error ? t(item.error) : ''}>
                                    {item.scope === 'page' && item.locator.type === 'pdf' ? locationLabel(item.locator) : item.label}: {item.error ? t(item.error) : ''}
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            </div>
        )}

        <div className="border-t border-slate-100 bg-slate-50 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
                <select aria-label={t("Translation style")} className="min-w-0 max-w-[60%] text-xs py-1 px-2 border border-slate-200 rounded bg-white text-slate-600"
                    value={settings.promptStyle === 'Custom' && settings.selectedCustomPromptId ? `custom:${settings.selectedCustomPromptId}` : settings.promptStyle}
                    onChange={event => { const value = event.target.value; if (value.startsWith('custom:')) { settings.setPromptStyle('Custom'); settings.selectCustomPrompt(value.slice(7)); } else settings.setPromptStyle(value as PromptStyle); }}>
                    <option value="General">{t("General")}</option><option value="Academic">{t("Academic")}</option><option value="Create">{t("Creative")}</option><option value="Philosophical">{t("Philosophical")}</option>
                    {settings.customPrompts.map(prompt => <option key={prompt.id} value={`custom:${prompt.id}`}>{prompt.name}</option>)}
                </select><span className="text-xs text-slate-400 truncate">{settings.model}</span>
            </div>
            {priorityLoading ? <button onClick={stopInteractive} className="w-full flex justify-center items-center gap-2 rounded-lg py-2 text-sm text-rose-600 bg-rose-50 border border-rose-100"><Square className="w-3.5 h-3.5" />{t("Stop")}</button>
                : <div className="flex gap-2">
                    <button disabled={!hasSelection || !!(file && !ready)} onClick={() => void run('selection')} className="flex-1 flex justify-center items-center gap-1.5 px-2 py-2 rounded-lg border border-slate-200 text-sm text-slate-600 bg-white disabled:opacity-40"><Play className="w-3.5 h-3.5" />{t("Selection")}</button>
                    <button disabled={file ? !ready || !bridge : !getPageText} onClick={() => void run('page')} className="flex-1 flex justify-center items-center gap-1.5 px-2 py-2 rounded-lg bg-blue-600 text-sm text-white disabled:opacity-40"><Play className="w-3.5 h-3.5" />{file && savedDocument?.type === 'epub' ? t("Current view") : t("Page")}</button>
                    {file && (
                        <button
                            type="button"
                            disabled={!ready || !bridge?.readUnits || !outline}
                            onClick={() => setRangeOpen(true)}
                            title={t('Translate range')}
                            className="flex justify-center items-center gap-1 px-2.5 py-2 rounded-lg border border-slate-200 text-sm text-slate-600 bg-white hover:bg-slate-50 disabled:opacity-40 shrink-0"
                        >
                            <Layers className="w-3.5 h-3.5" />
                            <span>{t('Range')}</span>
                        </button>
                    )}
                </div>}
        </div>

        <RangeTranslateModal isOpen={rangeOpen} onClose={() => setRangeOpen(false)} onStart={handleStartRange} />
    </div>;
}
