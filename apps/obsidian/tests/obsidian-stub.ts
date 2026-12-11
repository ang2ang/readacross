import { StateField } from '@codemirror/state';
export const editorInfoField = StateField.define({ create: () => ({ file: { path: 'test.md' } }), update: value => value });
export const editorLivePreviewField = StateField.define({ create: () => true, update: value => value });
export class TFile {}
export const requestUrl = (request: unknown) => (globalThis as unknown as { requestHook: (request: unknown) => unknown }).requestHook(request);
export const loadPdfJs = () => { throw new Error('PDF rendering requires the real Obsidian runtime'); };
