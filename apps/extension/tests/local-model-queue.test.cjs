const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { test } = require("node:test")
const { setImmediate } = require("node:timers/promises")
const vm = require("node:vm")
const ts = require("typescript")

const background = ts.transpileModule(readFileSync(`${__dirname}/../src/background.ts`, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText

function fixture(provider) {
  const calls = []
  const keepAlives = new Set()
  let listener
  let connectListener
  const settings = { PROVIDER: provider, API_KEY_DEEPSEEK: "test-key" }

  vm.runInNewContext(background, {
    exports: {},
    AbortController,
    console: { error() {} },
    self: { addEventListener() {} },
    setInterval(callback, delay) {
      assert.equal(delay, 20_000)
      keepAlives.add(callback)
      return callback
    },
    clearInterval(callback) {
      assert.ok(keepAlives.delete(callback))
    },
    chrome: {
      runtime: {
        onInstalled: { addListener() {} },
        onConnect: { addListener: handler => { connectListener = handler } },
        onMessage: { addListener: handler => { listener = handler } }
      },
      tabs: {
        get: (id, callback) => callback({ id }),
        sendMessage: async () => {}
      }
    },
    require(id) {
      if (id === "@plasmohq/storage") return {
        Storage: class {
          async get(key) { return settings[key] }
          async getMany(keys) { return Object.fromEntries(keys.map(key => [key, settings[key]])) }
        }
      }
      if (id === "./hooks/useExtensionSettings") {
        return { STORAGE_KEYS: new Proxy({}, { get: (_, key) => key }) }
      }
      if (id === "@readacross/core") {
        return {
          buildSystemPrompt: () => "Translate the text",
          translateText: (text, options) => new Promise((resolve, reject) => {
            options.signal?.addEventListener("abort", () => reject(options.signal.reason), { once: true })
            calls.push({
              text,
              signal: options.signal,
              reject,
              complete(translation) {
                options.onStream?.(translation)
                resolve(translation)
              }
            })
          })
        }
      }
      throw new Error(`Unexpected import: ${id}`)
    }
  })

  function send(request, tabId) {
    return new Promise(resolve => {
      assert.equal(listener(request, { tab: { id: tabId } }, result => resolve(structuredClone(result))), true)
    })
  }

  function connect(text) {
    let onMessage
    let cancel
    const response = new Promise(resolve => {
      connectListener({
        name: "readacross-local-page-translation",
        onDisconnect: { addListener: handler => { cancel = handler } },
        onMessage: {
          addListener: handler => { onMessage = handler },
          removeListener: handler => { assert.equal(handler, onMessage) }
        },
        postMessage: result => resolve(structuredClone(result))
      })
    })
    onMessage({ text })
    return { cancel, response }
  }

  return { calls, send, connect, keepAlives }
}

test("local page and subtitle requests share one queue across tabs and continue after a failure", async () => {
  const { calls, send, keepAlives } = fixture("local")
  const first = send({ type: "TRANSLATE_TEXT", text: "First paragraph" }, 1)
  const batch = send({ type: "TRANSLATE_BATCH", lines: ["One subtitle"] }, 2)
  const last = send({ type: "TRANSLATE_TEXT", text: "Last paragraph" }, 3)
  await setImmediate()
  assert.deepEqual(calls.map(call => call.text), ["First paragraph"])
  assert.equal(keepAlives.size, 1)

  calls[0].reject(new Error("Timed out"))
  assert.deepEqual(await first, { error: "Timed out" })
  await setImmediate()
  assert.deepEqual(calls.map(call => call.text), ["First paragraph", "1. One subtitle"])
  assert.equal(keepAlives.size, 1)

  calls[1].complete("1. 字幕")
  assert.deepEqual(await batch, { translations: ["字幕"] })
  await setImmediate()
  assert.deepEqual(calls.map(call => call.text), ["First paragraph", "1. One subtitle", "Last paragraph"])
  calls[2].complete("最后一段")
  assert.deepEqual(await last, { result: "最后一段" })
  assert.equal(keepAlives.size, 0)
})

test("remote requests still run concurrently", async () => {
  const { calls, send, keepAlives } = fixture("deepseek")
  const first = send({ type: "TRANSLATE_TEXT", text: "First paragraph" }, 1)
  const second = send({ type: "TRANSLATE_TEXT", text: "Second paragraph" }, 1)
  await setImmediate()
  assert.deepEqual(calls.map(call => call.text), ["First paragraph", "Second paragraph"])
  assert.equal(keepAlives.size, 0)
  calls[0].complete("第一段")
  calls[1].complete("第二段")
  assert.deepEqual(await Promise.all([first, second]), [{ result: "第一段" }, { result: "第二段" }])
})

test("closing page ports cancels active and queued local work and allows an immediate restart", async () => {
  const { calls, connect, keepAlives } = fixture("local")
  const active = connect("First paragraph")
  const waiting = connect("Discarded paragraph")
  await setImmediate()
  assert.deepEqual(calls.map(call => call.text), ["First paragraph"])

  waiting.cancel()
  active.cancel()
  const restarted = connect("First paragraph")
  await setImmediate()
  assert.equal(calls[0].signal.aborted, true)
  assert.deepEqual(calls.map(call => call.text), ["First paragraph", "First paragraph"])
  assert.equal(keepAlives.size, 1)

  const duplicate = connect("First paragraph")
  await setImmediate()
  calls[1].complete("第一段")
  assert.deepEqual(await restarted.response, { result: "第一段" })
  assert.deepEqual(await duplicate.response, { result: "第一段" })
  assert.equal(calls.length, 2)
  assert.equal(keepAlives.size, 0)
})
