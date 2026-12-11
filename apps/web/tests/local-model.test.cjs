const test = require('node:test');
const assert = require('node:assert/strict');
const loadSource = require('./load-source.cjs');
const load = loadSource();
const { translateText } = load('../../../packages/core/src/ai/client.ts');
const { translate } = load('../src/i18n/messages.ts');

const options = {
  provider: 'local',
  apiKey: '',
  baseUrl: 'http://localhost:11434/v1',
  model: 'translategemma:4b',
  systemPrompt: 'Translate into Simplified Chinese.',
  temperature: 1.3,
};

function mockBrowser(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { origin: 'https://readacross.example' } },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else delete globalThis.window;
  });
}

test('local URLs use the chat endpoint exactly once and retain gateway query parameters', async t => {
  mockBrowser(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: '译文' } }] }));
  for (const [baseUrl, endpoint] of [
    ['http://localhost:11434', 'http://localhost:11434/v1/chat/completions'],
    [' http://localhost:11434/v1/ ', 'http://localhost:11434/v1/chat/completions'],
    ['http://localhost:11434/v1/chat/completions', 'http://localhost:11434/v1/chat/completions'],
    ['https://gateway.example/custom/chat/completions/?route=local#settings', 'https://gateway.example/custom/chat/completions?route=local'],
    ['https://gateway.example/v1?route=local', 'https://gateway.example/v1/chat/completions?route=local'],
    ['https://gateway.example/api/', 'https://gateway.example/api/openai/chat/completions'],
    ['/api/openai', 'https://readacross.example/api/openai/chat/completions'],
  ]) {
    assert.equal(await translateText('Original text', { ...options, baseUrl }), '译文');
    const [url, request] = fetch.mock.calls.at(-1).arguments;
    assert.equal(url, endpoint);
    assert.equal(request.method, 'POST');
    assert.equal(JSON.parse(request.body).model, options.model);
  }
});

test('cross-origin network failures show localized local-model setup guidance', async t => {
  mockBrowser(t);
  const failure = new TypeError('Failed to fetch');
  t.mock.method(globalThis, 'fetch', async () => { throw failure; });
  await assert.rejects(translateText('Original text', options), error => {
    assert.equal(error.cause, failure);
    assert.match(translate('zh-CN', error.message), /无法连接本地模型服务.*OLLAMA_ORIGINS/);
    return true;
  });
});

test('an HTTP error retains its status and model server details', async t => {
  mockBrowser(t);
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { message: 'model not found' } }, { status: 404 }));
  await assert.rejects(translateText('Original text', options), /404: model not found/);
});

test('local models have a longer response deadline than hosted models', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((resolve, reject) => {
    signals.push(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const local = assert.rejects(translateText('Original text', options), /timed out/);
  const hosted = assert.rejects(translateText('Original text', { ...options, provider: 'hosted' }), /timed out/);

  t.mock.timers.tick(45_000);
  await hosted;
  assert.equal(signals[0].aborted, false);

  t.mock.timers.tick(74_999);
  assert.equal(signals[0].aborted, false);
  t.mock.timers.tick(1);
  await local;
});

test('OpenAI-compatible providers stream SSE deltas across chunk boundaries', async t => {
  const encoder = new TextEncoder();
  const chunks = [
    'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
    'data: {"choices":[{"delta":',
    '{"content":"好"}}]}\n\ndata: [DONE]\n\n',
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));

  const streamed = [];
  const result = await translateText('Hello', {
    ...options,
    provider: 'openai',
    apiKey: 'sk-test',
    baseUrl: 'https://api.openai.com/v1/',
    model: 'gpt-4o',
    onStream: chunk => streamed.push(chunk),
  });

  assert.equal(result, '你好');
  assert.deepEqual(streamed, ['你', '好']);
  const [url, request] = fetch.mock.calls.at(-1).arguments;
  assert.equal(url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(request.headers.Authorization, 'Bearer sk-test');
  assert.equal(JSON.parse(request.body).stream, true);
});

test('OpenAI-compatible HTTP errors surface status and error details', async t => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { message: 'Incorrect API key' } }, { status: 401 }));
  await assert.rejects(translateText('Hello', {
    ...options,
    provider: 'deepseek',
    apiKey: 'bad',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
  }), /401: Incorrect API key/);
});

test('TranslateGemma uses canonical single user prompt with zh-Hans and clamped temperature', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: '人工智能作为一种资源。' } }] }));

  await translateText('Intelligence as a resource.', {
    ...options,
    model: 'translategemma:4b',
    targetLanguage: '简体中文',
    temperature: 1.3,
  });

  const body = JSON.parse(fetch.mock.calls.at(-1).arguments[1].body);
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].role, 'user');
  assert.match(body.messages[0].content, /English \(en\) to Chinese \(Simplified\) \(zh-Hans\) translator/);
  assert.ok(body.messages[0].content.endsWith('\n\n\nIntelligence as a resource.'));
  assert.equal(body.temperature, 0.3);

  // Non-TranslateGemma local models keep standard [system, user] messages and temperature.
  await translateText('Intelligence as a resource.', {
    ...options,
    model: 'qwen2.5:7b',
    targetLanguage: '简体中文',
    temperature: 1.3,
  });
  const qwenBody = JSON.parse(fetch.mock.calls.at(-1).arguments[1].body);
  assert.equal(qwenBody.messages.length, 2);
  assert.equal(qwenBody.messages[0].role, 'system');
  assert.equal(qwenBody.messages[1].role, 'user');
  assert.equal(qwenBody.temperature, 1.3);
});
