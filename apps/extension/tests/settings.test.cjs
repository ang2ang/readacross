const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { test } = require("node:test")
const vm = require("node:vm")
const ts = require("typescript")

const compiled = ts.transpileModule(readFileSync(`${__dirname}/../src/hooks/useExtensionSettings.ts`, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText

function fixture(saved = {}) {
  const values = { ...saved }
  let failNextWrite = false
  const module = { exports: {} }
  vm.runInNewContext(compiled, {
    exports: module.exports,
    require(id) {
      if (id === "@plasmohq/storage") return {
        Storage: class {
          async getMany(keys) {
            return Object.fromEntries(keys.map(key => [key, values[key]]))
          }
          async setMany(changes) {
            if (failNextWrite) {
              failNextWrite = false
              throw new Error("Storage unavailable")
            }
            Object.assign(values, changes)
          }
        }
      }
      if (id === "@plasmohq/storage/hook") return {
        useStorage: (key, fallback) => [
          values[key] ?? fallback,
          async value => { values[key] = value }
        ]
      }
      throw new Error(`Unexpected import: ${id}`)
    }
  })
  return {
    read: module.exports.useExtensionSettings,
    values,
    failNextWrite() { failNextWrite = true }
  }
}

test("provider switches retain legacy models, keep each provider independent and survive reopening", async () => {
  const { read, values } = fixture({ settings_provider: "local", settings_model: "translategemma:4b" })
  const models = {
    openai: "google/gemma-4-31b-it:free",
    deepseek: "deepseek-custom",
    ollama: "ollama-custom",
    hosted: "hosted-custom"
  }
  for (const [provider, model] of Object.entries(models)) {
    await read().setProvider(provider)
    await read().setModel(model)
  }
  for (const [provider, model] of Object.entries({ local: "translategemma:4b", ...models })) {
    await read().setProvider(provider)
    assert.equal(read().model, model)
    await read().setProvider(provider)
    assert.equal(read().model, model)
  }
  const reopened = fixture(values)
  await reopened.read().setProvider("local")
  assert.equal(reopened.read().effectiveModel, "translategemma:4b")
})

test("rapid switches finish on the last selected provider", async () => {
  const { read } = fixture({ settings_provider: "local", settings_model: "translategemma:4b" })
  const settings = read()
  await Promise.all([settings.setProvider("openai"), settings.setProvider("local")])
  assert.equal(read().provider, "local")
  assert.equal(read().model, "translategemma:4b")
})

test("an intentionally empty model keeps the provider default after switching back", async () => {
  const { read } = fixture({ settings_provider: "local", settings_model: "translategemma:4b" })
  await read().setProvider("openai")
  await read().setModel("")
  await read().setProvider("local")
  await read().setProvider("openai")
  assert.equal(read().model, "")
  assert.equal(read().effectiveModel, read().defaultModel)
})

test("a failed switch preserves the selection and a later switch can succeed", async () => {
  const settings = fixture({ settings_provider: "local", settings_model: "translategemma:4b" })
  settings.failNextWrite()
  await assert.rejects(settings.read().setProvider("openai"), /Storage unavailable/)
  assert.equal(settings.read().provider, "local")
  assert.equal(settings.read().model, "translategemma:4b")
  await settings.read().setProvider("openai")
  await settings.read().setProvider("local")
  assert.equal(settings.read().model, "translategemma:4b")
})
