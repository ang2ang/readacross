import { useStorage } from "@plasmohq/storage/hook"
import { Storage } from "@plasmohq/storage"
import type { Provider, PromptStyle } from "@readacross/core"

const providerStorage = new Storage()
let providerChangeTail: Promise<unknown> = Promise.resolve()

// Default hosted proxy URL — change this to your deployed site
export const DEFAULT_HOSTED_BASE_URL = "https://readacross.pages.dev/api/openai"

export const PROVIDER_DEFAULTS: Record<Provider, { baseUrl: string; model: string }> = {
  hosted: { baseUrl: DEFAULT_HOSTED_BASE_URL, model: "qwen3.5:9b" },
  deepseek: { baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  ollama: { baseUrl: "https://ollama.com", model: "deepseek-v4-flash" },
  local: { baseUrl: "http://localhost:11434/v1", model: "qwen2.5:7b" }
}

export const STORAGE_KEYS = {
  PROVIDER: "settings_provider",
  API_KEY_OPENAI: "settings_api_key_openai",
  API_KEY_DEEPSEEK: "settings_api_key_deepseek",
  BASE_URL_OPENAI: "settings_base_url_openai",
  BASE_URL_DEEPSEEK: "settings_base_url_deepseek",
  API_KEY_LOCAL: "settings_api_key_local",
  BASE_URL_LOCAL: "settings_base_url_local",
  API_KEY_OLLAMA: "settings_api_key_ollama",
  BASE_URL_OLLAMA: "settings_base_url_ollama",
  BASE_URL_HOSTED: "settings_base_url_hosted",
  MODEL: "settings_model",
  PROMPT_STYLE: "settings_prompt_style",
  TARGET_LANG: "settings_target_lang",
  TEMPERATURE: "settings_temperature",
  IS_TRANSLATION_ENABLED: "settings_is_translation_enabled",
  ALWAYS_TRANSLATE_SITES: "settings_always_translate_sites"
}

export function useExtensionSettings() {
  const [provider] = useStorage<Provider>(STORAGE_KEYS.PROVIDER, "hosted")
  const [openAiKey, setOpenAiKey] = useStorage<string>(STORAGE_KEYS.API_KEY_OPENAI, "")
  const [deepseekKey, setDeepseekKey] = useStorage<string>(STORAGE_KEYS.API_KEY_DEEPSEEK, "")
  const [localKey, setLocalKey] = useStorage<string>(STORAGE_KEYS.API_KEY_LOCAL, "")
  const [ollamaKey, setOllamaKey] = useStorage<string>(STORAGE_KEYS.API_KEY_OLLAMA, "")
  const [openAiBaseUrl, setOpenAiBaseUrl] = useStorage<string>(STORAGE_KEYS.BASE_URL_OPENAI, PROVIDER_DEFAULTS.openai.baseUrl)
  const [deepseekBaseUrl, setDeepseekBaseUrl] = useStorage<string>(STORAGE_KEYS.BASE_URL_DEEPSEEK, PROVIDER_DEFAULTS.deepseek.baseUrl)
  const [localBaseUrl, setLocalBaseUrl] = useStorage<string>(STORAGE_KEYS.BASE_URL_LOCAL, PROVIDER_DEFAULTS.local.baseUrl)
  const [ollamaBaseUrl, setOllamaBaseUrl] = useStorage<string>(STORAGE_KEYS.BASE_URL_OLLAMA, PROVIDER_DEFAULTS.ollama.baseUrl)
  const [hostedBaseUrl, setHostedBaseUrl] = useStorage<string>(STORAGE_KEYS.BASE_URL_HOSTED, PROVIDER_DEFAULTS.hosted.baseUrl)
  const [model, setModel] = useStorage<string>(STORAGE_KEYS.MODEL, "")
  const [promptStyle, setPromptStyle] = useStorage<PromptStyle>(STORAGE_KEYS.PROMPT_STYLE, "General")
  const [targetLang, setTargetLang] = useStorage<string>(STORAGE_KEYS.TARGET_LANG, "简体中文")
  const [temperature, setTemperature] = useStorage<number>(STORAGE_KEYS.TEMPERATURE, 1.3)
  const [isTranslationEnabled, setIsTranslationEnabled] = useStorage<boolean>(STORAGE_KEYS.IS_TRANSLATION_ENABLED, true)
  // Stored as JSON string: '["example.com","news.ycombinator.com"]'
  const [alwaysTranslateSitesRaw, setAlwaysTranslateSitesRaw] = useStorage<string>(STORAGE_KEYS.ALWAYS_TRANSLATE_SITES, "[]")

  const alwaysTranslateSites: string[] = (() => {
    try { return JSON.parse(alwaysTranslateSitesRaw || "[]") } catch { return [] }
  })()

  function isAlwaysTranslateSite(hostname: string) {
    return alwaysTranslateSites.includes(hostname)
  }

  function toggleAlwaysTranslateSite(hostname: string) {
    const sites = alwaysTranslateSites
    const next = sites.includes(hostname)
      ? sites.filter(h => h !== hostname)
      : [...sites, hostname]
    setAlwaysTranslateSitesRaw(JSON.stringify(next))
  }

  const apiKey = provider === "hosted" ? "" : provider === "deepseek" ? deepseekKey : provider === "openai" ? openAiKey : provider === "ollama" ? ollamaKey : localKey
  const baseUrl = provider === "hosted" ? hostedBaseUrl : provider === "deepseek" ? deepseekBaseUrl : provider === "openai" ? openAiBaseUrl : provider === "ollama" ? ollamaBaseUrl : localBaseUrl
  const defaultModel = PROVIDER_DEFAULTS[provider]?.model ?? PROVIDER_DEFAULTS.local.model
  const effectiveModel = model || defaultModel

  function setCurrentApiKey(value: string) {
    if (provider === "deepseek") setDeepseekKey(value)
    else if (provider === "openai") setOpenAiKey(value)
    else if (provider === "ollama") setOllamaKey(value)
    else if (provider === "local") setLocalKey(value)
  }

  function setCurrentBaseUrl(value: string) {
    if (provider === "deepseek") setDeepseekBaseUrl(value)
    else if (provider === "openai") setOpenAiBaseUrl(value)
    else if (provider === "ollama") setOllamaBaseUrl(value)
    else if (provider === "hosted") setHostedBaseUrl(value)
    else setLocalBaseUrl(value)
  }

  function setProvider(nextProvider: Provider) {
    const change = providerChangeTail.then(async () => {
      const nextModelKey = `${STORAGE_KEYS.MODEL}_${nextProvider}`
      const saved = await providerStorage.getMany<string>([
        STORAGE_KEYS.PROVIDER, STORAGE_KEYS.MODEL, nextModelKey
      ])
      const previousProvider = saved[STORAGE_KEYS.PROVIDER] || "hosted"
      if (previousProvider === nextProvider) return

      // Preserve the legacy active model and publish the provider/model pair together.
      await providerStorage.setMany({
        [`${STORAGE_KEYS.MODEL}_${previousProvider}`]: saved[STORAGE_KEYS.MODEL] ?? "",
        [STORAGE_KEYS.MODEL]: saved[nextModelKey] ?? "",
        [STORAGE_KEYS.PROVIDER]: nextProvider
      })
    })
    providerChangeTail = change.catch(() => {})
    return change
  }

  return {
    provider, setProvider,
    openAiKey, setOpenAiKey,
    deepseekKey, setDeepseekKey,
    localKey, setLocalKey,
    ollamaKey, setOllamaKey,
    openAiBaseUrl, setOpenAiBaseUrl,
    deepseekBaseUrl, setDeepseekBaseUrl,
    hostedBaseUrl, setHostedBaseUrl,
    localBaseUrl, setLocalBaseUrl,
    ollamaBaseUrl, setOllamaBaseUrl,
    model, setModel,
    promptStyle, setPromptStyle,
    targetLang, setTargetLang,
    temperature, setTemperature,
    isTranslationEnabled, setIsTranslationEnabled,
    alwaysTranslateSites, isAlwaysTranslateSite, toggleAlwaysTranslateSite,

    // Computed values
    currentApiKey: apiKey,
    currentBaseUrl: baseUrl,
    setCurrentApiKey,
    setCurrentBaseUrl,
    defaultModel,
    effectiveModel
  }
}
