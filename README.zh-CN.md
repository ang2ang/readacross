# <img src="apps/extension/assets/icon128.png" alt="" width="24" height="24" /> ReadAcross

[English](README.md) | **简体中文**

支持 **Web**、**浏览器扩展** 与 **Obsidian** 的 AI 双语阅读与翻译工具。

## 三端功能

- **Web 阅读器（`apps/web`）**：支持 PDF / EPUB 阅读（目录、PDF 链接、缩放/字号）、粘贴文本与浏览器本地图片 OCR；选中或整页双语对照、定位原文与返回阅读、本地进度恢复、Markdown 导出；内置 7 种界面语言（简体中文、English、日本語、Français、Deutsch、Português、繁體中文）。
- **浏览器扩展（`apps/extension`）**：网页行内对照翻译（`Alt+T` / Mac `Option+T`）、记住站点自动翻译、GitHub Markdown 与代码文件视图适配、YouTube 双语同步字幕、一键导出 Obsidian Markdown。
- **Obsidian 插件（`apps/obsidian`）**：桌面端插件（Obsidian 1.11.4+），译文直接保存在 vault 内，显隐开关不重调模型；同语言笔记自动隐藏阅读栏，支持段落级行内重试，按需对 PDF / 图片执行本地 OCR 与翻译。详见 [Obsidian 插件说明](apps/obsidian/README.md)。

## 快速开始

### 浏览器扩展（开箱即用）

1. [下载扩展 ZIP](downloads/readacross-extension-chrome.zip?raw=true) 并解压。
2. 打开 `chrome://extensions`，启用**开发者模式**，点击**加载已解压的扩展程序**，选择解压后的 `readacross-extension` 目录。
3. 打开扩展弹窗，配置模型服务商与目标语言。

### 本地开发

需要 **Node.js 20.19+ / 22.12+** 与 **[pnpm](https://pnpm.io/installation)**。

```bash
git clone https://github.com/ang2ang/readacross.git
cd readacross
pnpm install

# Web 应用（默认 http://localhost:5173）
pnpm --filter @readacross/web dev

# 浏览器扩展（加载 apps/extension/build/chrome-mv3-dev）
pnpm --filter @readacross/extension dev

# Obsidian 插件（构建并安装到指定 vault）
pnpm --filter @readacross/obsidian build
node apps/obsidian/scripts/install.mjs --vault /path/to/vault
```

在**设置**中可配置 OpenAI、DeepSeek、Ollama Cloud、本地模型或托管代理。Vite 开发环境下 `/api/openai` 默认转发至 `http://localhost:11434/v1`（可在 `apps/web/.dev.vars` 中设置 `OLLAMA_PRIVATE_BASE_URL` 覆盖）。

## 界面预览

| YouTube 双语字幕 | Web 多种输入方式 |
| :---: | :---: |
| ![YouTube 双语字幕](docs/screenshots/youtube-subtitles.jpg) | ![首页输入方式](docs/screenshots/home.jpg) |

| 原文与译文对照 | EPUB 阅读器与目录 |
| :---: | :---: |
| ![英文原文与中文译文](docs/screenshots/text-translation.jpg) | ![EPUB 阅读器与目录](docs/screenshots/epub-reader.jpg) |

## 构建与测试

```bash
# 构建三端产物
pnpm --filter @readacross/web build
pnpm --filter @readacross/extension build
pnpm --filter @readacross/obsidian build

# 运行单元测试
node --test apps/web/tests/reading.test.cjs apps/web/tests/language.test.cjs apps/web/tests/local-model.test.cjs
node --test apps/extension/tests/youtube.test.cjs apps/extension/tests/settings.test.cjs apps/extension/tests/local-model-queue.test.cjs
pnpm --filter @readacross/obsidian test
```

浏览器与 Obsidian vault 实机验收见 [Web 阅读检查](apps/web/tests/README.md) 与 [Obsidian 插件说明](apps/obsidian/README.md)。

## 项目结构

- `apps/web`：React 文档阅读器与 Cloudflare Pages API 代理
- `apps/extension`：基于 Plasmo 的浏览器扩展
- `apps/obsidian`：Obsidian 桌面端双语阅读插件
- `packages/core`：共用翻译客户端、提示词与 Markdown 序列化
- `functions`：仓库根目录部署时的 Cloudflare Pages API 入口
