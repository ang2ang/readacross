import { create } from 'zustand';
import { buildSystemPrompt, translateText } from '@readacross/core';
import type { Provider } from '@readacross/core';
import { chunkBudgetForProvider, digest, normalizeText, splitTextIntoChunks, translationKey } from '../reading/policy';
import type { RangeSelection, SourceLocator, TranslationRecord, TranslationSettings } from '../reading/types';
import { useReadingStore } from './useReadingStore';
import { useSettingsStore } from './useSettingsStore';

export type JobStatus = 'idle' | 'extracting' | 'running' | 'paused' | 'done' | 'stopped';
export type JobItemStatus = 'queued' | 'running' | 'done' | 'cached' | 'skipped' | 'failed';

export interface BatchJobItem {
    key: string;
    label: string;
    scope: 'page' | 'chapter';
    text: string;
    locator: SourceLocator;
    status: JobItemStatus;
    entryId?: string;
    error?: string;
}

export interface ActiveDraft {
    revision: number;
    kind: 'priority' | 'batch';
    itemKey?: string;
    label: string;
    text: string;
    translation: string;
    locator?: SourceLocator;
    loading: boolean;
}

export interface JobConfigSnapshot {
    provider: Provider;
    apiKey: string;
    baseUrl: string;
    model: string;
    temperature: number;
    systemPrompt: string;
    settings: TranslationSettings;
}

export type PriorityResult =
    | { kind: 'cached'; entryId: string; needsSave: boolean }
    | { kind: 'done'; entry: TranslationRecord }
    | { kind: 'aborted'; partial: string }
    | { kind: 'error'; message: string }
    | { kind: 'cancelled' };

interface PriorityTask {
    id: string;
    revision: number;
    documentId: string;
    scope: 'selection' | 'page';
    text: string;
    locator?: SourceLocator;
    label?: string;
    entryId: string;
    config: JobConfigSnapshot;
    resolve: (result: PriorityResult) => void;
}

interface TranslationJobState {
    jobId: number;
    revision: number;
    status: JobStatus;
    error: string | null;
    items: BatchJobItem[];
    activeDraft: ActiveDraft | null;
    priorityActive: boolean;
    priorityQueued: number;
    startRangeJob: (selection: RangeSelection) => Promise<void>;
    runPriority: (input: {
        scope: 'selection' | 'page';
        text: string;
        locator?: SourceLocator;
        label?: string;
    }) => Promise<PriorityResult>;
    pause: () => void;
    resume: () => void;
    stopBatch: () => void;
    stopPriority: () => void;
    retryFailed: () => void;
    dismissJob: () => void;
    clearDraft: () => void;
    resetForRevision: () => void;
}

let nextJobId = 0;
let activeBatchConfig: JobConfigSnapshot | null = null;
let activeBatchDocumentId: string | null = null;
let activeController: AbortController | null = null;
let activeKind: 'priority' | 'batch' | null = null;
let extractController: AbortController | null = null;
let pumping = false;
const priorityQueue: PriorityTask[] = [];

const isAuthError = (message: string) => /\b(401|403)\b|invalid.*api.?key|incorrect api key|unauthorized/i.test(message);
const isRateLimitError = (message: string) => /\b429\b|rate.?limit|too many requests/i.test(message);

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
        const onAbort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

async function captureConfigSnapshot(): Promise<JobConfigSnapshot> {
    const s = useSettingsStore.getState();
    const systemPrompt = buildSystemPrompt(s.promptStyle, s.targetLanguage, s.getActiveCustomPrompt());
    const endpointHash = await digest(s.baseUrl || '');
    return {
        provider: s.provider,
        apiKey: s.apiKey,
        baseUrl: s.baseUrl,
        model: s.model,
        temperature: s.temperature,
        systemPrompt,
        settings: {
            provider: s.provider,
            model: s.model,
            targetLanguage: s.targetLanguage,
            promptStyle: s.promptStyle,
            temperature: s.temperature,
            systemPrompt,
            endpointHash,
        },
    };
}

async function translateWithRetry(
    text: string,
    config: JobConfigSnapshot,
    signal: AbortSignal,
    onStream: (chunk: string) => void
): Promise<string> {
    let attempt = 0;
    for (;;) {
        let output = '';
        try {
            output = await translateText(text, {
                provider: config.provider,
                apiKey: config.apiKey,
                baseUrl: config.baseUrl,
                model: config.model,
                temperature: config.temperature,
                systemPrompt: config.systemPrompt,
                targetLanguage: config.settings.targetLanguage,
                signal,
                onStream,
            });
            if (!output.trim()) throw new Error('The model returned an empty translation. Please try again.');
            return output;
        } catch (error) {
            if (signal.aborted) throw error;
            const message = error instanceof Error ? error.message : 'Translation failed.';
            if (isRateLimitError(message) && attempt < 2) {
                attempt++;
                await abortableSleep(2000 * attempt, signal);
                continue;
            }
            throw error;
        }
    }
}

async function translateUnitText(
    text: string,
    scope: 'selection' | 'page' | 'chapter',
    locator: SourceLocator | undefined,
    config: JobConfigSnapshot,
    signal: AbortSignal,
    onProgress: (accumulated: string) => void
): Promise<string> {
    const budget = chunkBudgetForProvider(config.provider);
    const shouldSubChunk = scope === 'page'
        && locator?.type === 'pdf'
        && text.length > budget.pdfSubChunkThreshold;

    const pieces = shouldSubChunk
        ? splitTextIntoChunks(text, budget.targetChars, budget.maxChars)
        : [text];

    if (pieces.length <= 1) {
        let accumulated = '';
        return translateWithRetry(text, config, signal, chunk => {
            accumulated += chunk;
            onProgress(accumulated);
        });
    }

    const translatedParts: string[] = [];
    for (const piece of pieces) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const prefix = translatedParts.length ? `${translatedParts.join('\n\n')}\n\n` : '';
        let partStream = '';
        const partResult = await translateWithRetry(piece, config, signal, chunk => {
            partStream += chunk;
            onProgress(prefix + partStream);
        });
        translatedParts.push(partResult.trim());
        onProgress(translatedParts.join('\n\n'));
    }
    return translatedParts.join('\n\n');
}

async function pumpQueue() {
    if (pumping) return;
    pumping = true;
    try {
        for (;;) {
            // 1. Always serve interactive priority translations first.
            const nextPriority = priorityQueue.shift();
            if (nextPriority) {
                useTranslationJobStore.setState({ priorityQueued: priorityQueue.length });
                const reading = useReadingStore.getState();
                if (reading.revision !== nextPriority.revision) {
                    nextPriority.resolve({ kind: 'cancelled' });
                    continue;
                }
                const controller = new AbortController();
                activeController = controller;
                activeKind = 'priority';
                let latestTranslation = '';
                useTranslationJobStore.setState({
                    priorityActive: true,
                    activeDraft: {
                        revision: nextPriority.revision,
                        kind: 'priority',
                        label: nextPriority.label || '',
                        text: nextPriority.text,
                        translation: '',
                        locator: nextPriority.locator,
                        loading: true,
                    },
                });
                try {
                    const full = await translateUnitText(
                        nextPriority.text,
                        nextPriority.scope,
                        nextPriority.locator,
                        nextPriority.config,
                        controller.signal,
                        accumulated => {
                            latestTranslation = accumulated;
                            if (useReadingStore.getState().revision === nextPriority.revision && !controller.signal.aborted) {
                                useTranslationJobStore.setState({
                                    activeDraft: {
                                        revision: nextPriority.revision,
                                        kind: 'priority',
                                        label: nextPriority.label || '',
                                        text: nextPriority.text,
                                        translation: accumulated,
                                        locator: nextPriority.locator,
                                        loading: true,
                                    },
                                });
                            }
                        }
                    );
                    if (useReadingStore.getState().revision !== nextPriority.revision || controller.signal.aborted) {
                        nextPriority.resolve({ kind: 'cancelled' });
                        continue;
                    }
                    const entry: TranslationRecord = {
                        id: nextPriority.entryId,
                        documentId: nextPriority.documentId,
                        originalText: nextPriority.text,
                        translation: full,
                        createdAt: new Date().toISOString(),
                        scope: nextPriority.scope,
                        label: nextPriority.label,
                        locator: nextPriority.locator,
                        settings: nextPriority.config.settings,
                    };
                    useTranslationJobStore.setState({ activeDraft: null, priorityActive: false });
                    await useReadingStore.getState().addEntry(entry, nextPriority.revision);
                    nextPriority.resolve({ kind: 'done', entry });
                } catch (cause) {
                    if (useReadingStore.getState().revision !== nextPriority.revision) {
                        nextPriority.resolve({ kind: 'cancelled' });
                    } else if (controller.signal.aborted) {
                        useTranslationJobStore.setState({
                            priorityActive: false,
                            activeDraft: latestTranslation ? {
                                revision: nextPriority.revision,
                                kind: 'priority',
                                label: nextPriority.label || '',
                                text: nextPriority.text,
                                translation: latestTranslation,
                                locator: nextPriority.locator,
                                loading: false,
                            } : null,
                        });
                        nextPriority.resolve({ kind: 'aborted', partial: latestTranslation });
                    } else {
                        const message = cause instanceof Error ? cause.message : 'Translation failed.';
                        useTranslationJobStore.setState({
                            priorityActive: false,
                            activeDraft: latestTranslation ? {
                                revision: nextPriority.revision,
                                kind: 'priority',
                                label: nextPriority.label || '',
                                text: nextPriority.text,
                                translation: latestTranslation,
                                locator: nextPriority.locator,
                                loading: false,
                            } : null,
                        });
                        nextPriority.resolve({ kind: 'error', message });
                    }
                } finally {
                    if (activeController === controller) {
                        activeController = null;
                        activeKind = null;
                    }
                    useTranslationJobStore.setState({ priorityActive: false });
                }
                continue;
            }

            // 2. Continue active background batch job if running.
            const state = useTranslationJobStore.getState();
            if (state.status !== 'running' || !activeBatchConfig || !activeBatchDocumentId) break;
            const reading = useReadingStore.getState();
            if (reading.revision !== state.revision) {
                useTranslationJobStore.getState().resetForRevision();
                break;
            }

            const itemIndex = state.items.findIndex(item => item.status === 'queued');
            if (itemIndex < 0) {
                useTranslationJobStore.setState({ status: 'done', activeDraft: null });
                break;
            }

            const item = state.items[itemIndex];
            const jobId = state.jobId;
            const jobRevision = state.revision;
            const config = activeBatchConfig;
            const documentId = activeBatchDocumentId;

            // Re-check cache right before translating in case a priority task just translated this unit.
            const existing = item.entryId
                ? reading.entries.find(entry => entry.id === item.entryId)
                : undefined;
            if (existing) {
                const needsSave = reading.unsavedEntries.includes(existing.id);
                if (needsSave) {
                    await useReadingStore.getState().addEntry(existing, jobRevision);
                }
                if (useTranslationJobStore.getState().jobId !== jobId) continue;
                useTranslationJobStore.setState(current => ({
                    items: current.items.map((entry, idx) => idx === itemIndex ? { ...entry, status: 'cached' } : entry),
                }));
                continue;
            }

            const controller = new AbortController();
            activeController = controller;
            activeKind = 'batch';
            useTranslationJobStore.setState(current => ({
                items: current.items.map((entry, idx) => idx === itemIndex ? { ...entry, status: 'running', error: undefined } : entry),
                activeDraft: {
                    revision: jobRevision,
                    kind: 'batch',
                    itemKey: item.key,
                    label: item.label,
                    text: item.text,
                    translation: '',
                    locator: item.locator,
                    loading: true,
                },
            }));

            try {
                const full = await translateUnitText(
                    item.text,
                    item.scope,
                    item.locator,
                    config,
                    controller.signal,
                    accumulated => {
                        const live = useTranslationJobStore.getState();
                        if (live.jobId === jobId && useReadingStore.getState().revision === jobRevision && !controller.signal.aborted) {
                            useTranslationJobStore.setState({
                                activeDraft: {
                                    revision: jobRevision,
                                    kind: 'batch',
                                    itemKey: item.key,
                                    label: item.label,
                                    text: item.text,
                                    translation: accumulated,
                                    locator: item.locator,
                                    loading: true,
                                },
                            });
                        }
                    }
                );

                if (useTranslationJobStore.getState().jobId !== jobId || useReadingStore.getState().revision !== jobRevision || controller.signal.aborted) {
                    continue;
                }

                const entryId = item.entryId || await translationKey(documentId, item.scope, item.text, item.locator, config.settings);
                const entry: TranslationRecord = {
                    id: entryId,
                    documentId,
                    originalText: item.text,
                    translation: full,
                    createdAt: new Date().toISOString(),
                    scope: item.scope,
                    label: item.scope === 'chapter' ? item.label : undefined,
                    locator: item.locator,
                    settings: config.settings,
                };
                await useReadingStore.getState().addEntry(entry, jobRevision);
                if (useTranslationJobStore.getState().jobId !== jobId) continue;

                useTranslationJobStore.setState(current => ({
                    activeDraft: null,
                    items: current.items.map((row, idx) => idx === itemIndex ? { ...row, status: 'done', entryId } : row),
                }));
            } catch (cause) {
                if (useTranslationJobStore.getState().jobId !== jobId || useReadingStore.getState().revision !== jobRevision) {
                    continue;
                }
                if (controller.signal.aborted) {
                    useTranslationJobStore.setState(current => ({
                        activeDraft: null,
                        items: current.items.map((row, idx) => idx === itemIndex && row.status === 'running' ? { ...row, status: 'queued' } : row),
                    }));
                    continue;
                }
                const message = cause instanceof Error ? cause.message : 'Translation failed.';
                useTranslationJobStore.setState(current => ({
                    activeDraft: null,
                    error: isAuthError(message) ? message : current.error,
                    status: isAuthError(message) ? 'stopped' : current.status,
                    items: current.items.map((row, idx) => idx === itemIndex ? { ...row, status: 'failed', error: message } : row),
                }));
            } finally {
                if (activeController === controller) {
                    activeController = null;
                    activeKind = null;
                }
            }
        }
    } finally {
        pumping = false;
        if (priorityQueue.length || useTranslationJobStore.getState().status === 'running') {
            queueMicrotask(() => { void pumpQueue(); });
        }
    }
}

export const useTranslationJobStore = create<TranslationJobState>((set, get) => ({
    jobId: 0,
    revision: 0,
    status: 'idle',
    error: null,
    items: [],
    activeDraft: null,
    priorityActive: false,
    priorityQueued: 0,

    startRangeJob: async selection => {
        const reading = useReadingStore.getState();
        if (!reading.ready || !reading.document || !reading.bridge?.readUnits) {
            set({ error: 'The document is still loading.' });
            return;
        }
        const revision = reading.revision;
        const documentId = reading.document.id;
        const config = await captureConfigSnapshot();
        if (useReadingStore.getState().revision !== revision) return;
        if (!config.apiKey && config.provider !== 'local' && config.provider !== 'hosted') {
            set({ error: 'Please configure an API key in settings first.' });
            return;
        }

        // Cancel any previous batch job (do not touch an active priority task).
        extractController?.abort();
        if (activeKind === 'batch') {
            activeController?.abort();
        }
        const jobId = ++nextJobId;
        activeBatchConfig = config;
        activeBatchDocumentId = documentId;
        const currentExtract = new AbortController();
        extractController = currentExtract;

        set({ jobId, revision, status: 'extracting', error: null, items: [], activeDraft: null });

        try {
            const budget = chunkBudgetForProvider(config.provider);
            const units = await reading.bridge.readUnits(selection, {
                targetChars: budget.targetChars,
                maxChars: budget.maxChars,
                signal: currentExtract.signal,
            });
            if (get().jobId !== jobId || useReadingStore.getState().revision !== revision || currentExtract.signal.aborted) {
                return;
            }

            const existingEntries = new Map(useReadingStore.getState().entries.map(entry => [entry.id, entry]));
            const unsavedSet = new Set(useReadingStore.getState().unsavedEntries);
            const items: BatchJobItem[] = [];

            for (const unit of units) {
                const text = normalizeText(unit.text);
                if (unit.empty || !text) {
                    items.push({
                        key: unit.key,
                        label: unit.label,
                        scope: unit.scope,
                        text: '',
                        locator: unit.locator,
                        status: 'skipped',
                        error: 'No selectable text on this page.',
                    });
                    continue;
                }
                const entryId = await translationKey(documentId, unit.scope, text, unit.locator, config.settings);
                if (get().jobId !== jobId || useReadingStore.getState().revision !== revision) return;
                const alreadySaved = existingEntries.has(entryId) && !unsavedSet.has(entryId);
                items.push({
                    key: unit.key,
                    label: unit.label,
                    scope: unit.scope,
                    text,
                    locator: unit.locator,
                    status: alreadySaved ? 'cached' : 'queued',
                    entryId,
                });
            }

            const hasQueued = items.some(item => item.status === 'queued');
            set({ items, status: hasQueued ? 'running' : 'done', error: null });
            if (hasQueued) void pumpQueue();
        } catch (cause) {
            if (get().jobId !== jobId || useReadingStore.getState().revision !== revision || currentExtract.signal.aborted) return;
            const message = cause instanceof Error ? cause.message : 'Could not extract content for this range.';
            set({ status: 'stopped', error: message });
        } finally {
            if (extractController === currentExtract) {
                extractController = null;
            }
        }
    },

    runPriority: async input => {
        const reading = useReadingStore.getState();
        if (!reading.ready || !reading.document) {
            return { kind: 'error', message: 'The document is still loading.' };
        }
        const revision = reading.revision;
        const documentId = reading.document.id;
        const text = normalizeText(input.text);
        if (!text) {
            return {
                kind: 'error',
                message: input.scope === 'selection'
                    ? 'Please select text in the original to translate.'
                    : 'No text found on the current page.',
            };
        }

        const config = await captureConfigSnapshot();
        if (useReadingStore.getState().revision !== revision) return { kind: 'cancelled' };
        const entryId = await translationKey(documentId, input.scope, text, input.locator, config.settings);
        if (useReadingStore.getState().revision !== revision) return { kind: 'cancelled' };

        // Cache hit returns immediately without blocking on a running background batch.
        const cached = useReadingStore.getState().entries.find(entry => entry.id === entryId);
        if (cached) {
            const needsSave = useReadingStore.getState().unsavedEntries.includes(entryId);
            if (needsSave) {
                await useReadingStore.getState().addEntry(cached, revision);
            }
            return { kind: 'cached', entryId, needsSave: useReadingStore.getState().unsavedEntries.includes(entryId) };
        }

        if (!config.apiKey && config.provider !== 'local' && config.provider !== 'hosted') {
            return { kind: 'error', message: 'Please configure an API key in settings first.' };
        }

        return new Promise<PriorityResult>(resolve => {
            priorityQueue.push({
                id: crypto.randomUUID(),
                revision,
                documentId,
                scope: input.scope,
                text,
                locator: input.locator,
                label: input.label,
                entryId,
                config,
                resolve,
            });
            set({ priorityQueued: priorityQueue.length });
            void pumpQueue();
        });
    },

    pause: () => {
        if (get().status !== 'running') return;
        set(current => ({
            status: 'paused',
            activeDraft: current.activeDraft?.kind === 'batch' ? null : current.activeDraft,
            items: current.items.map(item => item.status === 'running' ? { ...item, status: 'queued' } : item),
        }));
        if (activeKind === 'batch') {
            activeController?.abort();
        }
    },

    resume: () => {
        if (get().status === 'paused' || get().status === 'stopped') {
            const hasQueued = get().items.some(item => item.status === 'queued');
            if (!hasQueued) return;
            set({ status: 'running', error: null });
            void pumpQueue();
        }
    },

    stopBatch: () => {
        extractController?.abort();
        if (activeKind === 'batch') {
            activeController?.abort();
        }
        set(current => ({
            status: current.status === 'idle' ? 'idle' : 'stopped',
            activeDraft: current.activeDraft?.kind === 'batch' ? null : current.activeDraft,
            items: current.items.map(item => item.status === 'running' ? { ...item, status: 'queued' } : item),
        }));
    },

    stopPriority: () => {
        while (priorityQueue.length) {
            priorityQueue.shift()?.resolve({ kind: 'cancelled' });
        }
        set({ priorityQueued: 0 });
        if (activeKind === 'priority') {
            activeController?.abort();
        }
    },

    retryFailed: () => {
        const current = get();
        if (!current.items.some(item => item.status === 'failed') || !activeBatchConfig) return;
        set({
            status: 'running',
            error: null,
            items: current.items.map(item => item.status === 'failed'
                ? { ...item, status: 'queued', error: undefined }
                : item),
        });
        void pumpQueue();
    },

    dismissJob: () => {
        extractController?.abort();
        if (activeKind === 'batch') {
            activeController?.abort();
        }
        activeBatchConfig = null;
        activeBatchDocumentId = null;
        set(current => ({
            jobId: ++nextJobId,
            status: 'idle',
            error: null,
            items: [],
            activeDraft: current.activeDraft?.kind === 'batch' ? null : current.activeDraft,
        }));
    },

    clearDraft: () => set({ activeDraft: null }),

    resetForRevision: () => {
        extractController?.abort();
        extractController = null;
        activeController?.abort();
        activeController = null;
        activeKind = null;
        activeBatchConfig = null;
        activeBatchDocumentId = null;
        while (priorityQueue.length) {
            priorityQueue.shift()?.resolve({ kind: 'cancelled' });
        }
        set({
            jobId: ++nextJobId,
            revision: useReadingStore.getState().revision,
            status: 'idle',
            error: null,
            items: [],
            activeDraft: null,
            priorityActive: false,
            priorityQueued: 0,
        });
    },
}));

// Keep background translation jobs strictly isolated to the current document revision.
let observedRevision = useReadingStore.getState().revision;
useReadingStore.subscribe(state => {
    if (state.revision !== observedRevision) {
        observedRevision = state.revision;
        useTranslationJobStore.getState().resetForRevision();
    }
});
