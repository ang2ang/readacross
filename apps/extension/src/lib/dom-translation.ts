import { Storage } from "@plasmohq/storage"

export interface TranslationProgressState {
  translated: number
  total: number
  active: boolean
}

export function reportTranslationProgress(state: TranslationProgressState) {
  try {
    chrome.runtime.sendMessage({
      type: "TRANSLATION_PROGRESS",
      translated: state.translated,
      total: state.total,
      active: state.active
    }).catch(() => {})
  } catch {}
}

export function createLoadingPlaceholder(block: HTMLElement, blockDisplay = false): HTMLElement {
  const placeholder = document.createElement("span")
  placeholder.className = "readacross-loading"
  placeholder.textContent = "Translating..."
  placeholder.setAttribute("data-readacross-type", "loading")
  if (blockDisplay) placeholder.style.display = "block"
  block.appendChild(placeholder)
  return placeholder
}

export function injectBlockTranslation(originalBlock: HTMLElement, translatedText: string, blockDisplay = false) {
  if (translatedText === "[NO_TRANSLATE]") return
  if (originalBlock.querySelector(':scope > [data-readacross-type="translation"]')) return

  originalBlock.querySelectorAll(':scope > [data-readacross-type="loading"]').forEach(el => el.remove())

  const wrapper = document.createElement("span")
  wrapper.className = "readacross-translation"
  wrapper.textContent = translatedText
  wrapper.setAttribute("data-readacross-type", "translation")
  if (blockDisplay) wrapper.style.display = "block"
  originalBlock.appendChild(wrapper)
}

export function injectErrorIndicator(originalBlock: HTMLElement, errorMsg: string, blockDisplay = false) {
  if (originalBlock.querySelector(':scope > [data-readacross-type="error"]')) return

  const wrapper = document.createElement("span")
  wrapper.className = "readacross-error"
  wrapper.textContent = `⚠ ${errorMsg}`
  wrapper.setAttribute("data-readacross-type", "error")
  if (blockDisplay) wrapper.style.display = "block"
  originalBlock.appendChild(wrapper)
}

/** Returns true if the text is just a URL (e.g., "example.com/page", "https://x.com") */
export function isPureUrl(text: string): boolean {
  if (/[ \t]/.test(text.trim())) return false
  const t = text.replace(/[\r\n\u200B-\u200D\uFEFF]/g, "")
  if (t.length < 4 || t.length > 200) return false
  return /^(https?:\/\/)?[\w.-]+\.[a-z]{2,}(:\d+)?(\/.*|…|\.\.\.)?$/i.test(t)
}

export async function runAlwaysTranslateIfMatched(
  shouldEnable: (sites: string[]) => boolean,
  onEnable: () => Promise<void>
) {
  try {
    const storage = new Storage()
    const raw = await storage.get<string>("settings_always_translate_sites") ?? "[]"
    const sites: string[] = JSON.parse(raw)
    if (shouldEnable(sites)) {
      if (document.readyState === "loading") {
        await new Promise(resolve => document.addEventListener("DOMContentLoaded", resolve, { once: true }))
      }
      await onEnable()
    }
  } catch (e) {
    console.warn("ReadAcross: could not read always-translate settings", e)
  }
}
