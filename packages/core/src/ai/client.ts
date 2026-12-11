import type { TranslationOptions } from '../types/index.js';

const REQUEST_TIMEOUT_MS = 45000;
const LOCAL_REQUEST_TIMEOUT_MS = 120000;
const STREAM_IDLE_TIMEOUT_MS = 15000;

type ChatCompletionResponse = {
    choices?: Array<{
        message?: {
            content?: unknown;
        };
        delta?: {
            content?: unknown;
        };
    }>;
    message?: {
        content?: unknown;
    };
    error?: {
        message?: string;
    } | string;
};

function resolveChatCompletionsEndpoint(resolvedBaseUrl: string): string {
    const endpoint = new URL(resolvedBaseUrl);
    let path = endpoint.pathname.replace(/\/+$/, '');

    if (!/\/chat\/completions$/i.test(path)) {
        path += '/chat/completions';
    }

    endpoint.pathname = path;
    endpoint.hash = '';
    return endpoint.href;
}

function resolveLocalChatEndpoint(baseUrl: string, resolvedBaseUrl: string): string {
    const endpoint = new URL(resolvedBaseUrl);
    let path = endpoint.pathname.replace(/\/+$/, '');

    if (!/\/chat\/completions$/i.test(path)) {
        // Absolute addresses use the Ollama defaults. Relative paths already name a proxy.
        if (/^https?:\/\//i.test(baseUrl.trim()) && !/\/(?:v1|api\/openai)$/i.test(path)) {
            path += /\/api$/i.test(path) ? '/openai' : '/v1';
        }
        path += '/chat/completions';
    }

    endpoint.pathname = path;
    endpoint.hash = '';
    return endpoint.href;
}

function isCrossOriginBrowserRequest(resolvedBaseUrl: string): boolean {
    if (typeof window === 'undefined' || !window.location?.origin) {
        return false;
    }

    try {
        return new URL(resolvedBaseUrl).origin !== window.location.origin;
    } catch {
        return false;
    }
}

function normalizeProviderError(
    error: unknown,
    resolvedBaseUrl: string,
    abortReason?: unknown,
    isOllamaProvider = false
): Error {
    if (!(error instanceof Error)) {
        return new Error(String(error));
    }

    if (error.name === 'AbortError') {
        const message = error.message || '';
        const reasonText = typeof abortReason === 'string'
            ? abortReason
            : abortReason instanceof Error
                ? abortReason.message
                : '';
        if (
            message.includes('timed out') ||
            message.includes('timeout') ||
            reasonText.includes('timed out') ||
            reasonText.includes('timeout')
        ) {
            return new Error(
                `The translation request timed out while waiting for the ${isOllamaProvider ? 'Ollama ' : ''}response from ${new URL(resolvedBaseUrl).origin}.`
            );
        }
    }

    return error;
}

function extractTextContent(content: unknown): string {
    if (typeof content === 'string') {
        return content;
    }

    if (Array.isArray(content)) {
        return (content as Array<{ type?: string; text?: string }>)
            .filter(item => item.type === 'text' && typeof item.text === 'string')
            .map(item => item.text as string)
            .join('');
    }

    return '';
}

function parseErrorText(responseText: string): string {
    try {
        const parsed = JSON.parse(responseText) as ChatCompletionResponse;
        if (typeof parsed.error === 'string') {
            return parsed.error;
        }
        if (parsed.error?.message) {
            return parsed.error.message;
        }
    } catch {
        // Fall through to raw text.
    }

    return responseText.trim().slice(0, 800);
}

function createRequestController(signal?: AbortSignal): {
    signal: AbortSignal;
    abort: (reason?: string) => void;
    cleanup: () => void;
} {
    const controller = new AbortController();

    const onAbort = () => {
        const reason = typeof signal?.reason === 'string' ? signal.reason : 'Aborted';
        controller.abort(new DOMException(reason, 'AbortError'));
    };

    if (signal) {
        if (signal.aborted) {
            onAbort();
        } else {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    }

    return {
        signal: controller.signal,
        abort: (reason = 'Request timed out') => {
            if (!controller.signal.aborted) {
                controller.abort(new DOMException(reason, 'AbortError'));
            }
        },
        cleanup: () => {
            signal?.removeEventListener('abort', onAbort);
        }
    };
}

/**
 * Resolve a potentially relative baseUrl to an absolute URL.
 */
function resolveBaseUrl(baseUrl: string | undefined): string {
    if (!baseUrl) {
        throw new Error('Translation baseUrl is empty or undefined. Please check your provider settings.');
    }

    const normalizedBaseUrl = baseUrl.trim();

    if (/^https?:\/\//i.test(normalizedBaseUrl)) {
        return normalizedBaseUrl;
    }

    if (typeof window !== 'undefined' && window.location?.origin) {
        return `${window.location.origin}${normalizedBaseUrl.startsWith('/') ? '' : '/'}${normalizedBaseUrl}`;
    }

    throw new Error(
        `Cannot resolve relative baseUrl "${normalizedBaseUrl}" — no window.location.origin available. ` +
        'Use an absolute URL (e.g. https://example.com/api/openai).'
    );
}

export const translateText = async (
    text: string,
    options: TranslationOptions
): Promise<string> => {
    const { provider, apiKey, baseUrl, model, temperature, systemPrompt, signal, onStream } = options;

    const resolvedBaseUrl = resolveBaseUrl(baseUrl);
    const requestController = createRequestController(signal);
    const isOllamaProvider = provider === 'local' || provider === 'hosted' || provider === 'ollama';

    let requestTimeoutId: ReturnType<typeof setTimeout> | undefined;
    let streamIdleTimeoutId: ReturnType<typeof setTimeout> | undefined;

    requestTimeoutId = setTimeout(() => {
        requestController.abort('Request timed out');
    }, provider === 'local' ? LOCAL_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS);

    if (isOllamaProvider) {
        try {
            const headers: Record<string, string> = {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
            };

            if (apiKey) {
                headers.Authorization = `Bearer ${apiKey}`;
            }

            // Ollama Cloud API uses /api/chat (native format);
            // local/hosted use /chat/completions (OpenAI-compatible).
            // For web app CORS bypass: when using the default ollama.com URL,
            // route through our own /api/ollama/chat proxy instead.
            const isOllamaCloud = provider === 'ollama';
            let chatEndpoint: string;
            if (isOllamaCloud) {
                const isDefaultOllamaUrl = /^https?:\/\/(www\.)?ollama\.com\/?$/i.test(resolvedBaseUrl.replace(/\/+$/, ''));
                if (isDefaultOllamaUrl && typeof window !== 'undefined') {
                    chatEndpoint = '/api/ollama/chat';
                } else {
                    chatEndpoint = `${resolvedBaseUrl.replace(/\/+$/, '')}/api/chat`;
                }
            } else if (provider === 'local') {
                chatEndpoint = resolveLocalChatEndpoint(baseUrl, resolvedBaseUrl);
            } else {
                chatEndpoint = resolveChatCompletionsEndpoint(resolvedBaseUrl);
            }

            const requestBody = isOllamaCloud
                ? {
                    model,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: text },
                    ],
                    stream: false,
                    options: { temperature },
                }
                : {
                    model,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: text },
                    ],
                    stream: false,
                    temperature,
                    think: false,
                };

            const response = await fetch(chatEndpoint, {
                method: 'POST',
                headers,
                signal: requestController.signal,
                body: JSON.stringify(requestBody),
            }).catch((error: unknown) => {
                if (provider === 'local' && error instanceof TypeError && isCrossOriginBrowserRequest(resolvedBaseUrl)) {
                    throw new Error(
                        'Could not reach the local model server. Check that it is running, that CORS allows this site (OLLAMA_ORIGINS for Ollama), and that the browser allows local network access.',
                        { cause: error }
                    );
                }
                throw error;
            });

            const responseText = await response.text();
            if (!response.ok) {
                const details = parseErrorText(responseText);
                throw new Error(`Ollama proxy returned ${response.status}${details ? `: ${details}` : ''}`);
            }

            let parsed: ChatCompletionResponse;
            try {
                parsed = JSON.parse(responseText) as ChatCompletionResponse;
            } catch {
                throw new Error(`Ollama proxy returned invalid JSON: ${responseText.trim().slice(0, 800)}`);
            }

            const fullTranslation = extractTextContent(parsed.choices?.[0]?.message?.content)
                || extractTextContent(parsed.message?.content);

            if (!fullTranslation) {
                throw new Error('Ollama returned an empty translation response.');
            }

            onStream?.(fullTranslation);
            return fullTranslation;
        } catch (error) {
            throw normalizeProviderError(error, resolvedBaseUrl, requestController.signal.reason, true);
        } finally {
            if (requestTimeoutId) {
                clearTimeout(requestTimeoutId);
            }
            requestController.cleanup();
        }
    }

    let fullTranslation = '';

    const resetStreamIdleTimeout = () => {
        if (streamIdleTimeoutId) {
            clearTimeout(streamIdleTimeoutId);
        }
        streamIdleTimeoutId = setTimeout(() => {
            requestController.abort('Response stream timed out');
        }, STREAM_IDLE_TIMEOUT_MS);
    };

    const chatEndpoint = resolveChatCompletionsEndpoint(resolvedBaseUrl);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let finished = false;

    try {
        const response = await fetch(chatEndpoint, {
            method: 'POST',
            headers: {
                'Accept': 'text/event-stream',
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey || 'dummy-key'}`,
            },
            signal: requestController.signal,
            body: JSON.stringify({
                model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: text },
                ],
                temperature,
                stream: true,
            }),
        });

        if (!response.ok) {
            const responseText = await response.text();
            const details = parseErrorText(responseText);
            throw new Error(`Translation API returned ${response.status}${details ? `: ${details}` : ''}`);
        }

        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json') || !response.body) {
            const responseText = await response.text();
            const parsed = JSON.parse(responseText) as ChatCompletionResponse;
            const content = extractTextContent(parsed.choices?.[0]?.message?.content);
            if (content) {
                onStream?.(content);
                fullTranslation = content;
            }
            return fullTranslation;
        }

        resetStreamIdleTimeout();
        reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';

        const processLine = (rawLine: string): boolean => {
            const line = rawLine.trim();
            if (!line || !line.startsWith('data:')) {
                return false;
            }
            const payload = line.slice(5).trim();
            if (!payload) {
                return false;
            }
            if (payload === '[DONE]') {
                return true;
            }

            let parsed: ChatCompletionResponse;
            try {
                parsed = JSON.parse(payload) as ChatCompletionResponse;
            } catch {
                return false;
            }

            if (parsed.error) {
                const message = typeof parsed.error === 'string'
                    ? parsed.error
                    : parsed.error.message || 'Translation stream error';
                throw new Error(message);
            }

            const content = extractTextContent(parsed.choices?.[0]?.delta?.content);
            if (content) {
                onStream?.(content);
                fullTranslation += content;
            }
            return false;
        };

        while (!finished) {
            const { value, done } = await reader.read();
            if (requestController.signal.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }
            if (done) {
                break;
            }

            resetStreamIdleTimeout();
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';

            for (const line of lines) {
                if (processLine(line)) {
                    finished = true;
                    break;
                }
            }
        }

        if (!finished) {
            buffer += decoder.decode();
            for (const line of buffer.split(/\r?\n/)) {
                if (processLine(line)) {
                    break;
                }
            }
        }
    } catch (error) {
        throw normalizeProviderError(error, resolvedBaseUrl, requestController.signal.reason, false);
    } finally {
        if (reader) {
            if (requestController.signal.aborted || finished) {
                void reader.cancel().catch(() => {});
            } else {
                reader.releaseLock();
            }
        }
        if (requestTimeoutId) {
            clearTimeout(requestTimeoutId);
        }
        if (streamIdleTimeoutId) {
            clearTimeout(streamIdleTimeoutId);
        }
        requestController.cleanup();
    }

    return fullTranslation;
};
