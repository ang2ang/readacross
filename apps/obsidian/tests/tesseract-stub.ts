export const createWorker = (...args: unknown[]) => (globalThis as unknown as { ocrHook: (...args: unknown[]) => unknown }).ocrHook(...args);
