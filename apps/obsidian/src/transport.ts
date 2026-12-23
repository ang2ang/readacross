import { requestUrl } from 'obsidian';
import { TranslationError } from './runner';
import type { ModelSettings, TranslationTransport } from './types';

export function isLocalEndpoint(baseUrl: string): boolean {
  try {
    const { hostname } = new URL(baseUrl);
    return hostname === 'localhost'
      || hostname === '127.0.0.1'
      || hostname === '0.0.0.0'
      || hostname === '::1'
      || hostname === '[::1]'
      || hostname.endsWith('.local');
  } catch {
    return false;
  }
}

export function completionEndpoint(baseUrl: string): string {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new TranslationError('请填写绝对地址的 OpenAI 兼容接口。', 'permanent'); }
  if (!['https:', 'http:'].includes(url.protocol)) throw new TranslationError('接口仅支持 HTTP 或 HTTPS。', 'permanent');
  let path = url.pathname.replace(/\/+$/, '');
  // Ollama's cloud root and local Ollama default port (11434) serve their
  // OpenAI-compatible API under /v1; custom gateways retain their paths.
  const isLocalOllama = isLocalEndpoint(baseUrl) && url.port === '11434';
  if ((url.hostname === 'ollama.com' || isLocalOllama) && !path) path = '/v1';
  if (!/\/chat\/completions$/i.test(path)) path += '/chat/completions';
  url.pathname = path;
  url.hash = '';
  return url.href;
}

/** Strip thinking tags and accidental outer code fences from LLM outputs. */
export function cleanModelOutput(raw: string, originalHasFence = false): string {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!originalHasFence) {
    const fenced = /^```(?:markdown|md|text|txt)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
    if (fenced) text = fenced[1].trim();
  }
  return text;
}

function httpMessage(status: number, detail: string): string {
  const suffix = detail ? ` 服务返回：${detail}` : '';
  if (status === 401) return `密钥验证失败（HTTP 401）。请检查密钥是否属于当前翻译服务、是否仍有效。${suffix}`;
  if (status === 403) return `服务拒绝访问（HTTP 403）。请检查账号的模型访问权限。${suffix}`;
  if (status === 404) return /model.*(?:not found|does not exist)|模型.*不存在/i.test(detail)
    ? `找不到模型（HTTP 404）。请核对服务商提供的模型名称。${suffix}`
    : `翻译接口不存在（HTTP 404）。请检查服务地址是否包含正确的 API 路径（通常为 /v1），并核对模型名称。${suffix}`;
  if (status === 429) return `请求受限（HTTP 429）。服务可能限流或额度不足，请查看账号额度后重试。${suffix}`;
  return `翻译服务请求失败（HTTP ${status}）。${suffix}`;
}

export class ObsidianTransport implements TranslationTransport {
  constructor(private settings: ModelSettings, private apiKey: string) { this.apiKey = apiKey.trim(); }
  async request(text: string, system: string, outputTokens: number): Promise<string> {
    const endpoint = completionEndpoint(this.settings.baseUrl);
    // Local models (especially 14B–32B or reasoning models) can take longer
    // per block than cloud APIs; avoid premature timeouts while still bounded.
    const timeoutMs = isLocalEndpoint(this.settings.baseUrl) ? 180_000 : 90_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        requestUrl({ url: endpoint, method: 'POST', throw: false, headers: {
          'Content-Type': 'application/json', ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        }, body: JSON.stringify({ model: this.settings.model, messages: [{ role: 'system', content: system }, { role: 'user', content: text }], temperature: this.settings.temperature, max_tokens: outputTokens, stream: false }) }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TranslationError('翻译请求超时；迟到结果不会保存。', 'temporary')), timeoutMs); }),
      ]);
      let data: { error?: string | { message?: string }; choices?: Array<{ finish_reason?: string; message?: { content?: string } }> } | null = {};
      try { data = JSON.parse(response.text); }
      catch { if (response.status < 400) throw new TranslationError('接口没有返回有效 JSON。', 'invalid'); }
      if (response.status >= 400) {
        const raw = typeof data?.error === 'string' ? data.error : typeof data?.error?.message === 'string' ? data.error.message : '';
        const message = this.apiKey ? raw.split(this.apiKey).join('[已隐藏密钥]') : raw;
        const kind = response.status === 401 || response.status === 403 ? 'auth'
          : response.status === 429 ? 'rate'
          : /context|token.{0,30}(limit|exceed|maximum)|maximum.{0,30}token/i.test(message) || response.status === 413 ? 'context'
          : response.status >= 500 ? 'temporary' : 'permanent';
        const retry = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
        const retryAfter = retry ? (/^\d+$/.test(retry) ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - Date.now())) : 0;
        throw new TranslationError(httpMessage(response.status, message).slice(0, 600), kind, Number.isFinite(retryAfter) ? retryAfter : 0);
      }
      const choice = data?.choices?.[0];
      const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason.toLowerCase() : '';
      if (finishReason === 'length' || finishReason === 'max_tokens') throw new TranslationError('模型输出达到上限，正在缩小内容重试。', 'truncated');
      if (!['stop', 'end_turn', 'eos'].includes(finishReason)) throw new TranslationError(`模型未正常完成：${choice?.finish_reason || '缺少完成状态'}`, 'invalid');
      const rawContent = typeof choice?.message?.content === 'string' ? choice.message.content : '';
      if (!rawContent.trim()) throw new TranslationError('模型返回空译文。', 'invalid');
      return rawContent;
    } catch (error) {
      if (error instanceof TranslationError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new TranslationError(this.apiKey ? message.split(this.apiKey).join('[已隐藏密钥]') : message, 'temporary');
    } finally { if (timer) clearTimeout(timer); }
  }
}
