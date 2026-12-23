import type { BlockFailure } from './types';

export type FailureLookup = (path: string) => Record<string, BlockFailure>;
export type RetryBlock = (path: string, id: string) => void;
export function currentFailure(failures: Record<string, BlockFailure>, id: string, sourceHash: string): BlockFailure | undefined {
  const failure = failures[id];
  return failure && (failure.sourceHash === sourceHash ? failure : { sourceHash, message: '原文已修改，可以重新翻译这一段。' });
}
export function renderBlockError(slot: HTMLElement, path: string, id: string, failure: BlockFailure | undefined, retry: RetryBlock) {
  const signature = failure ? JSON.stringify(failure) : '';
  if (slot.dataset.readacrossErrorState === signature) return;
  slot.dataset.readacrossErrorState = signature; slot.replaceChildren();
  if (!failure) return;
  const doc = slot.ownerDocument;
  const root = doc.createElement('div'); root.className = 'readacross-block-error';
  root.setAttribute('role', 'group'); root.setAttribute('aria-label', '这一段的翻译');
  const message = doc.createElement('span'); message.id = 'readacross-error-' + crypto.randomUUID(); message.setAttribute('role', 'status');
  const detail = failure.message.trim() || '这一段暂时未能完成翻译。';
  message.textContent = failure.retrying ? '正在重新翻译这一段…' : detail.split(' 服务返回：')[0].slice(0, 220);
  if (detail.includes(' 服务返回：')) message.title = detail.slice(0, 400);
  const button = doc.createElement('button'); button.type = 'button'; button.textContent = failure.retrying ? '重试中…' : '重试';
  button.setAttribute('aria-label', '重试这一段翻译'); button.setAttribute('aria-describedby', message.id); button.disabled = !!failure.retrying;
  button.onclick = event => { event.preventDefault(); event.stopPropagation(); retry(path, id); };
  root.append(message, button); slot.append(root);
}
