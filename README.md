# <img src="apps/extension/assets/icon128.png" alt="" width="24" height="24" /> ReadAcross

**English** | [简体中文](README.zh-CN.md)

AI bilingual reading and translation across **Web**, **Chrome Extension**, and **Obsidian**.

## What's included

- **Web Reader (`apps/web`)** — Read PDF/EPUB (TOC, PDF links, zoom/font controls), paste text, or OCR images in the browser. Translate selections or the current view side by side, jump back to the source, resume local reading history, and export Markdown. Supports 7 UI languages (`简体中文`, `English`, `日本語`, `Français`, `Deutsch`, `Português`, `繁體中文`).
- **Browser Extension (`apps/extension`)** — Inline webpage translation (`Alt+T` / `Option+T`), per-site auto-translate, GitHub Markdown & file views, synchronized YouTube bilingual captions, and one-click Obsidian Markdown export.
- **Obsidian Plugin (`apps/obsidian`)** — Desktop plugin (Obsidian 1.11.4+) that stores bilingual notes directly in your vault, toggles translation visibility without re-calling models, auto-hides the toolbar for same-language notes, supports inline block retry, and translates PDFs/images on demand with local OCR. See [Obsidian guide](apps/obsidian/README.md).

## Quick start

### Browser extension (prebuilt)

1. [Download the Chrome extension ZIP](downloads/readacross-extension-chrome.zip?raw=true) and extract it.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the extracted `readacross-extension` folder.
3. Configure your provider, model, and target language in the extension popup.

### Local development

Requires **Node.js 20.19+ / 22.12+** and **[pnpm](https://pnpm.io/installation)**.

```bash
git clone https://github.com/ang2ang/readacross.git
cd readacross
pnpm install

# Web app (http://localhost:5173)
pnpm --filter @readacross/web dev

# Browser extension (load apps/extension/build/chrome-mv3-dev)
pnpm --filter @readacross/extension dev

# Obsidian plugin (build and install into a vault)
pnpm --filter @readacross/obsidian build
node apps/obsidian/scripts/install.mjs --vault /path/to/vault
```

Configure a model provider in **Settings**: OpenAI, DeepSeek, Ollama Cloud, Local LLM, or the hosted proxy. In Vite dev mode, `/api/openai` proxies to `http://localhost:11434/v1` by default (override via `OLLAMA_PRIVATE_BASE_URL` in `apps/web/.dev.vars`).

## Screenshots

| YouTube bilingual captions | Web input modes |
| :---: | :---: |
| ![YouTube bilingual captions](docs/screenshots/youtube-subtitles.jpg) | ![Home input modes](docs/screenshots/home.jpg) |

| Side-by-side translation | EPUB reader & TOC |
| :---: | :---: |
| ![English source with Chinese translation](docs/screenshots/text-translation.jpg) | ![EPUB reader and table of contents](docs/screenshots/epub-reader.jpg) |

## Build & test

```bash
# Build all apps
pnpm --filter @readacross/web build
pnpm --filter @readacross/extension build
pnpm --filter @readacross/obsidian build

# Run unit tests
node --test apps/web/tests/reading.test.cjs apps/web/tests/language.test.cjs apps/web/tests/local-model.test.cjs
node --test apps/extension/tests/youtube.test.cjs apps/extension/tests/settings.test.cjs apps/extension/tests/local-model-queue.test.cjs
pnpm --filter @readacross/obsidian test
```

See [Web reading checks](apps/web/tests/README.md) and [Obsidian guide](apps/obsidian/README.md) for browser and vault verification.

## Project layout

- `apps/web` — React document reader & Cloudflare Pages API proxies
- `apps/extension` — Plasmo Chrome extension
- `apps/obsidian` — Obsidian desktop bilingual reading plugin
- `packages/core` — Shared translation client, prompts, and Markdown serializer
- `functions` — Cloudflare Pages root-deployment proxy entrypoints
