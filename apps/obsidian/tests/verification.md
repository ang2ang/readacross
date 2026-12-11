# Obsidian 插件验收记录

日期：2026-10-22。版本：ReadAcross 0.1.0。

以下为首轮记录；0.1.1 的计划复核和修复后的验证见文末。

最新 0.1.5 的实际服务修复、安装和验证结果见文末；早期“未使用用户密钥”的描述仅对应当轮模拟测试。

## 环境与结果

- macOS；Obsidian 运行版本 1.13.7，安装器版本 1.12.4。
- 实际安装位置：`/path/to/vault/.obsidian/plugins/readacross/`。
- 终端直接访问 Desktop 受系统限制；通过已启用的 Obsidian 官方 CLI 安装及测试，所有操作先核对 vault 完整路径。
- 插件自动化测试 25/25，现有 Web／扩展测试 49/49；三端构建通过。
- vault 流程 27 项、附件菜单 3 项、交互 6 项、生命周期 6 项、版本／移动保护 4 项，共 46 项检查通过。
- 安装备份与回滚已实际执行；最终重新安装并启用。最近的安装备份：`.obsidian/readacross-test-backups/2026-10-22T03-23-42-247Z/`。

## 覆盖内容

正文保存与增量复用、开关无额外请求、Live Preview 元数据隐藏、源码完整显示、阅读模式开关、撤销、原文／译文中的光标、多视图同步、阅读位置和深色主题均通过。

自动化覆盖超长段落／列表／表格、匹配编码与保守预算、超限／截断拆分、限流重试、鉴权停止、跨文件请求并发上限、暂停／停止、源文件编辑冲突、人工修订、损坏标记、OCR 离线缺失资源和重试。

实际 PDF.js 提取、Tesseract 本地 OCR、扫描／混合 PDF、无文字图片、指定页、PDF 页码回查、内嵌附件菜单、索引恢复、文件重命名、目录移动、二进制版本变化和同名普通笔记保护均通过。OCR worker、WASM 和英／简中／繁中语言包实际加载成功。

停用后保存的双语 Markdown 保留；重新加载恢复显隐偏好，中断任务等待主动继续，不自动调用模型；其他插件启用状态和模型设置保持。

## 命令

```sh
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
node --test apps/web/tests/reading.test.cjs apps/web/tests/language.test.cjs apps/extension/tests/youtube.test.cjs
pnpm --filter @readacross/web build
pnpm --filter @readacross/extension build
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/smoke.mjs --vault /path/to/vault --ocr
node apps/obsidian/scripts/menu-smoke.mjs --vault /path/to/vault
node apps/obsidian/scripts/interaction.mjs --vault /path/to/vault
node apps/obsidian/scripts/lifecycle.mjs --vault /path/to/vault
node apps/obsidian/scripts/versions.mjs --vault /path/to/vault
node apps/obsidian/scripts/install.mjs --rollback --via-cli --vault /path/to/vault
git diff --check
```

## 数据与验证边界

测试资料位于 vault 的 `ReadAcross-Test/`，完整流程样例为 `2026-10-22T03-19-59-959Z/`。没有把现有用户笔记用作自动改写样例。

正文和附件翻译使用本机临时 HTTP 模拟接口；完整流程产生 14 次模拟模型请求。模型设置在测试结束时恢复，未使用用户密钥或验证实际供应商的连通性、译文质量。OCR 为真实本地识别。

`写入保护.md` 中“失败 1 块”是预期验收结果：请求期间修改原文后，迟到译文被拒绝写入，新的编辑得以保留。

Obsidian 后台窗口可能暂停渲染，界面测试需保持目标 vault 前台；重试时清理先前生成的测试视图，避免累积拆分窗格。Windows、Linux 与最低版本 1.11.4 尚未实机验收；复杂 Markdown、多栏 PDF、低清扫描件和中文 OCR 准确度仍需在实际资料中评估。首轮 OCR 缺少语言包时需要联网下载。

## 0.1.1 计划复核与阅读优化

同日按用户补充的完整 Obsidian 计划重新检查，详见 [PLAN-AUDIT.md](PLAN-AUDIT.md)。

- 插件 Node 测试 **36/36**，Web／扩展原有测试 **49/49**，共 **85** 项通过；三端构建通过，typecheck 和 `git diff --check` 通过。
- 安装／回滚隔离检查 **7/7**：保留已有设置和其他插件启用项、备份旧插件、携带 worker／WASM、恢复插件和设置、回滚保留期间新增的其他插件，以及拒绝覆盖同名其他插件。使用临时 vault，未对实际 vault 再做回滚。
- 最终 vault 检查 **76/76**：正文流程 27、附件菜单 6、交互 6、版本及移动 4、故障恢复 17、生命周期 8、阅读样式 8。
- 实际 vault 已安装并启用 **0.1.1**；最近备份为 `.obsidian/readacross-test-backups/2026-10-22T04-09-29-990Z/`。最终安装的 `main.js` 与仓库构建 SHA-256 一致，检查结束没有运行中的翻译任务。
- 正文样例：`ReadAcross-Test/2026-10-22T04-12-20-285Z/`；故障样例：`ReadAcross-Test/Audit-2026-10-22T04-14-15-063Z/`。
- 该轮完整流程和故障检查分别产生 15、11 次本机模拟请求；用户密钥没有用于模型请求，测试后恢复原设置。
- 旧版带标题的笔记在阅读／Live Preview 中直接去掉重复标题、图标、卡片与缩进，顶部只显示一次语言；全文件比较确认样式和开关不改写旧笔记。
- 明暗主题分别通过正文对比度检查；截图位于仓库 `dist/obsidian-review/light.png`、`dark.png`。截图使用测试笔记，临时隐藏其他窗口区域，结束后恢复主题及界面。
- JPEG、WebP、文字型 PDF 强制 OCR、真实损坏语言资源导致的初始化错误及恢复识别均实测通过；没有用描述替代识别失败的文字。
- 重启后 PDF 继续保留原页码、OCR 选项和来源指纹；旧插件实例的迟到保存不会覆盖新实例。停止后排队结果拒写，保存失败重试不重复请求。
- 长文位置按“首个可见原文段落”核验，等待实际渲染并重新查找虚拟节点。阅读模式检查限定真实预览容器；切换模式采用 Obsidian 原生命令，避免测试同时改变编辑偏好与模式引入竞争。

新增原生验证命令：

```sh
pnpm --filter @readacross/obsidian test:install
node apps/obsidian/scripts/audit.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/presentation.mjs --vault /path/to/vault --screenshots --focus
```

`--focus` 仅供 macOS 交互测试，使用 Obsidian URI 的唯一 vault 标识置前目标窗口。仍保留上文跨平台、最低版本和真实模型服务的验证边界；现有 Web 大包、Browserslist 和 Plasmo 更新提示未在本轮扩展处理。

## 0.1.2 译文区分与去链接

- 译文采用轻微主题色和外侧 2px 细线，保留正文对齐，没有增加逐段标签、图标或卡片。
- 阅读模式、Live Preview 和附件侧栏去掉译文的链接交互，保留链接文字；原文导航、附件来源及 PDF 页码回查保留。新译文保存时去掉 Markdown／双链链接语法，代码示例保留。
- Node 测试 **38/38**、typecheck、插件构建和 `git diff --check` 通过。新增覆盖链接文字及格式保留、代码不改写、最终内容指纹和重复写入。
- 阅读界面检查 **14/14**：明暗主题颜色区分与至少 4.5:1 的正文对比度、外侧细线、左边缘对齐、顶部唯一语言、两个阅读模式的去链接及旧笔记不改写。浏览器返回 `color(srgb ...)` 时使用 Canvas 转为 RGB 再测量对比度。
- 正文／PDF／真实本地 OCR 流程 **29/29**；与界面检查合计 **43/43** 项原生检查通过。样例为 `ReadAcross-Test/2026-10-22T04-24-48-309Z/`，15 次请求均进入本机模拟接口，结束后恢复模型设置。新增确认新译文只保存链接文字，附件侧栏保留来源及页码链接。
- 0.1.2 已安装、启用于授权 vault；备份为 `.obsidian/readacross-test-backups/2026-10-22T04-23-55-740Z/`。明暗主题截图更新于 `dist/obsidian-review/`。

本轮命令：

```sh
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/presentation.mjs --vault /path/to/vault --screenshots --focus
node apps/obsidian/scripts/smoke.mjs --vault /path/to/vault --ocr --focus
git diff --check
```

本轮未修改 Web／扩展／共享包或新增生产依赖。自定义主题的最终视觉效果尚需在对应主题确认；平台和真实模型服务的验证边界同上。

## 0.1.3 原生开关与真实点击

- 运行中的 0.1.2 JS、磁盘 CSS 和已加载 CSS 均核对一致；问题可以在真实聚焦点击后复现：显隐偏好改变，旧按钮仍保留原 `aria-checked`。旧验证直接调用 `plugin.toggle()`，漏测了这一交互路径。
- 原按钮改为 Obsidian 原生滑动开关；工具栏控件只创建一次，更新状态时不替换节点，也不因焦点跳过更新。处理点击时读取当前视图文件，避免跨笔记沿用旧文件闭包。
- 使用局部 `[hidden]` 样式保证无任务时暂停／停止按钮实际隐藏，避免 Obsidian 按钮样式覆盖浏览器默认隐藏规则。
- Node 测试 **38/38**、typecheck 和插件构建通过；新增真实开关 **14/14** 项检查覆盖点击、空格／Enter、控件内焦点、后台刷新、多视图、切换笔记、Live Preview 以及笔记内容不变。阅读样式 **14/14** 项、原文光标／阅读位置／撤销 **6/6** 项交互检查通过。
- 最终安装 0.1.3，备份为 `.obsidian/readacross-test-backups/2026-10-22T06-24-33-840Z/`。本轮未发出模型请求。截图包含 `light.png`、`dark.png` 及真实点击关闭后的 `light-off.png`。

命令：

```sh
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/toolbar.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/interaction.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/presentation.mjs --vault /path/to/vault --screenshots --focus
git diff --check
```

其余平台、最低版本和自定义主题的验证边界保持不变。

## 0.1.4 设置页、阅读栏与测试状态清理

当前环境为 macOS／Obsidian **1.14.4**。

- 阅读栏缩小、与正文对齐，翻译操作使用轻量样式；没有译文时不显示空开关。
- 设置页取消逐项大卡片，按翻译服务、翻译与阅读分组；标题、字段标签及控件对齐，输入框和下拉菜单统一宽度、边框和左对齐文字。目标语言提供 12 个常用选项，保留旧版自定义语言。
- 长文仍按原有管线自动分段；请求上限与计数方式默认折叠在高级设置中，可恢复默认，不要求普通用户填写预算。
- 设置页移除任务列表、英文内部状态和存储实现说明。76 条遗留测试任务状态已备份至 `.obsidian/readacross-test-backups/test-tasks-2026-10-22T06-38-55-523Z/` 后清理，笔记、译文、其他任务和配置保留。
- 正文及故障测试在成功或失败结束时清理自身任务状态；生命周期测试从已完成的 PDF 样例选择来源，避免依赖历史任务垃圾或未完成样例。
- **38/38** Node 测试通过；typecheck、插件构建和 `git diff --check` 通过。
- **82/82** 项原生检查通过：设置 19、开关 15、阅读样式 15、正文／PDF 流程 25、生命周期 8。正文样例 `ReadAcross-Test/2026-10-22T06-57-34-331Z/`，11 次请求均进入本机模拟接口，未使用用户密钥。
- 结束后额外检查：测试任务状态为 0，其他状态保留。安装版本 **0.1.4**，最近安装备份 `.obsidian/readacross-test-backups/2026-10-22T06-49-09-713Z/`。
- 明暗设置截图为 `dist/obsidian-review/settings.png`、`settings-dark.png`；读取实际设置弹出窗口，使用示例服务配置，截图后恢复原设置与主题。阅读截图位于同目录。

设置验收排除浏览器折叠内容的缓存尺寸与原生下拉菜单的透明测量副本，并额外核对实际文字及边框。1.14.4 使用独立设置窗口；早期完整冒烟因主窗口后台暂停渲染超时。显式唤醒受路径校验的 vault 主窗口后，相同笔记正常显示四个译文块，完整回归通过。没有把超时轮次计为通过。

本轮主要命令：

```sh
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/cleanup-test-state.mjs --vault /path/to/vault
node apps/obsidian/scripts/settings.mjs --vault /path/to/vault --screenshots --focus
node apps/obsidian/scripts/toolbar.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/presentation.mjs --vault /path/to/vault --screenshots --focus
node apps/obsidian/scripts/smoke.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/lifecycle.mjs --vault /path/to/vault --focus
git diff --check
```

本轮未改动 Web／扩展／共享包、部署配置或生产依赖，未重复 OCR 实测。其余主题、Windows／Linux、最低 Obsidian 版本和真实模型服务的验证边界仍保留。

## 0.1.5 Ollama 实际连接与翻译修复

- 实际错误记录为两次 `HTTP 404`，0 块保存。服务配置为 `https://ollama.com/`，模型 `gemma4:31b`；密钥存在、没有首尾空白。根因是接口路径拼接：旧代码缺少 Ollama 所需的 `/v1`，且 URL 根路径还会产生多余斜线。依据 [Ollama 官方兼容接口文档](https://docs.ollama.com/api/openai-compatibility)，请求应为 `/v1/chat/completions`。
- 精确识别 Ollama 根地址并补齐 `/v1`，根路径拼接去掉重复斜线；保留自定义网关、完整接口路径和 query。新增回归先复现了根路径错误，修正后 **41/41** Node 测试通过。
- HTTP 错误增加可操作的中文说明，支持对象和字符串错误体，服务详情中的密钥会脱敏。任务结束的失败提示同时给出具体原因。
- 设置页增加「测试连接」，只发送内置 `Hello.` 短句，不读取用户笔记、不创建任务、不自动重试。原生设置检查 **24/24**，覆盖进度、成功／失败、重复点击、无任务创建及原有布局／保存功能。界面检查使用替代连接方法，没有意外发送用户密钥。
- **真实服务验证**：通过当前 SecretStorage 密钥，Ollama `gemma4:31b` 连接成功（该次约 533 ms）；短测试笔记的标题、带链接及代码的段落、列表、表格 **4/4** 保存，状态 `complete`，失败 0。逐块检查了实际中文译文；译文不含链接语法，原文链接和代码保留。重复翻译后全文不变。
- 样例保存在 `ReadAcross-Test/Connection-2026-10-22T07-13-23-453Z/真实服务测试.md`。只对这个内置样例调用真实服务，没有自动重试原失败笔记；原用户笔记 SHA-256 前后相同。设置和密钥指纹前后相同，没有输出密钥。完成后清理本轮测试任务状态，保留测试笔记和原失败记录。
- **0.1.5 已安装并启用**。备份 `.obsidian/readacross-test-backups/2026-10-22T07-12-48-086Z/`。实际 JS／CSS 与构建指纹一致，结束时没有运行中的任务。安装与回滚隔离检查 **7/7**、typecheck 和 build 通过。

本轮命令：

```sh
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
pnpm --filter @readacross/obsidian test:install
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/settings.mjs --vault /path/to/vault --focus
git diff --check
```

真实连接及四块翻译通过 `scripts/cli.mjs` 的路径校验后在应用内调用 `testConnection()`、`translateFile()`，仅使用上述测试笔记。此前的模拟测试不能代替真实服务连接；本轮只验证当前 Ollama 模型和短样例，其他供应商、长文真实输出、Windows／Linux 和最低版本仍未补充实测。未改动 Web／扩展／共享接口、生产依赖和 CI，未重复 OCR 验证。

## 0.1.6 长文翻译期间的阅读位置

- 旧版实机复现：光标在文首、视口在中段时，一次保存将编辑器的 `scrollTop` 从约 **2991** 拉回 **73.5**。Obsidian `Editor.transaction()` 无条件设置 `scrollIntoView=true`，原验证没有覆盖这种连续保存场景。
- 改为 CodeMirror 事务并关闭跟随光标，映射视口和选区；初次准备只插入元数据，保留原文位置和撤销。插入的范围完整避开后续原文标记，修复共享标记前缀导致的错误滚动映射。
- 原生阅读模式按可见原文块保留像素位置，行号映射用于后备定位。连续保存允许原生渲染暂时落后于已保存版本；实际 DOM 更新后、绘制前校正，不要求整页重绘，不阻塞保存。用户滚动／触摸／键盘／点击会取消旧恢复，关闭视图或卸载会清理。显隐开关使用同一保持逻辑。
- 回归还发现原生表格编辑器可能补充空行，保存后改为读取实际编辑器内容，避免用准备前的文本快照把表格误判为已变化。最终正文流程中表格及其余 **4/4** 块正常保存。
- **47/47** Node 测试、typecheck、build、`git diff --check` 通过；安装／回滚隔离 **7/7** 通过。新增覆盖不跟随离屏光标、元数据插入与多选区、后续原文标记的完整映射、阅读行号、异步中间版本、用户滚动取消及观察器清理。
- 授权 vault 的连续长文回归 **4/4 场景通过**：Live Preview、阅读、Live Preview＋阅读分屏、源码；每种 **38 块**，共 **152 次本机模拟请求**。覆盖初次准备、逐块保存、中途滚动到下一处、位置保持与不抢视图焦点。测得最大原文块偏移：Live Preview **24px**、阅读 **0px**、分屏 **24px**、源码 **0px**；没有回到文首。样例：`ReadAcross-Test/Reading-position-2026-10-22T07-44-00-905Z/`。
- 撤销、原文／译文光标、多视图和明暗交互 **6/6**；真实开关点击与键盘 **15/15**；最终正文／PDF／人工修订与编辑冲突流程 **25/25** 通过，后者使用 **11 次本机模拟请求**，样例 `ReadAcross-Test/2026-10-22T07-46-58-511Z/`。
- 已安装启用 **0.1.6**，最终备份 `.obsidian/readacross-test-backups/2026-10-22T07-46-56-261Z/`。所有模型请求使用本机模拟接口，未消耗真实模型额度。测试仅改写 `ReadAcross-Test/` 下样例，结束清理自身任务状态，恢复用户模型设置。

本轮命令：

```sh
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
pnpm --filter @readacross/obsidian test:install
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/reading-position.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/interaction.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/toolbar.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/smoke.mjs --vault /path/to/vault --focus
git diff --check
```

失败的中间回归没有计为通过。阅读位置测试在目标原文段落的实际像素位置建立基准，原生行号估算不能代替真实阅读位置；手动滚动测试发送滚轮事件以取消旧恢复。Live Preview 仍测得最多一行（24px）的局部布局调整，复杂主题和延迟媒体布局尚未全面验证。未重复 OCR、真实服务长文、Windows／Linux、最低版本和 Web／扩展构建；本轮未修改其代码、生产依赖、共享公开接口或 CI。

## 0.1.7 失败段落的直接重试与结构恢复

- 实际失败笔记有 29 个正文块，只有 1 块待更新，该块有 53 个受保护片段。旧版只存任务级错误，无法显示准确段落；格式标记遗漏后重试仍走同样的路径。诊断只读取本地数据，没有自动重试或向模型发送用户文章。
- 正文工具栏、状态栏和附件侧栏不再显示保存／待处理／失败数量，也不再弹出每段失败汇总。对应原文下展示原因和「重试」，重试只处理所选段落；已保存内容、其他错误保留，成功后撤去提示。段落错误只存块 ID、指纹和原因，重新加载不自动发起请求。
- 纯语法片段由本地保留；格式标记或 Markdown 结构校验失败时，改用有预算限制的文字批次，插件恢复语法后重新校验，不放宽完整性要求。无效 JSON 可缩小批次或逐片恢复，鉴权失败立即停止。
- **53/53** Node 测试通过，覆盖语法片段不请求、65 标记段落的恢复、畸形批次、鉴权停止、块级状态与排队重试、Live Preview 定位，以及原生测量未完成时跨帧恢复。typecheck、build 通过。
- 最终构建的原生段落错误回归 **14/14**，使用 **46 次本机模拟请求**，样例 `ReadAcross-Test/Inline-errors-2026-10-22T09-06-50-830Z/`。覆盖顶部无失败统计、长文离屏段落定位、真实点击／重复点击、只请求目标段落、其余译文原样保留、再次失败仍可重试、重新加载保留错误且不请求、成功撤去提示，以及附件侧栏失败页的直接重试和成功后立即更新译文。明暗截图为 `dist/obsidian-review/inline-error-light.png` 和 `inline-error-dark.png`，已检查实际段落与按钮位置。
- 补查侧栏发现静态 Markdown 渲染会剔除 HTML 注释，原注释定位方案在这里失效。现只在用于显示的字符串中加入按块排序的空定位容器，显示段落错误；不将容器或错误提示写入笔记。成功保存后刷新侧栏，保留侧栏滚动位置。来源与 PDF 页码链接继续保留。
- 长文回归最初暴露阅读模式初次准备时原生行号暂时无效；只增加行号后备仍不足，需等待原生测量在后续帧完成。修正后 **4/4** 场景通过，每种 **38 块**，**152 次本机模拟请求**。Live Preview 最大原文位移 **24px**，阅读 **0px**，分屏 **24px**，源码 **0px**；没有回到文首，并覆盖途中主动滚动和不抢焦点。样例 `ReadAcross-Test/Reading-position-2026-10-22T08-57-50-333Z/`。失败的中间轮次未计为通过。
- **真实模型结构恢复**：使用当前 Ollama `gemma4:31b`，只发送 13 行内置样例（65 个受保护标记），共 **7 次请求**。该次初始输出没有自然遗漏标记；主动删除一个返回标记后，**6 次文字批次**完成恢复，单块完整保存，13 个代码片段、13 处加粗与列表保留，译文为中文且无链接语法。样例 `ReadAcross-Test/Structure-2026-10-22T08-50-20-630Z/`；设置不变，未触发用户笔记请求。此结果验证后备恢复路径，不能替代原失败文章的实际重试。
- 安装并启用 **0.1.7**，最终安装备份 `.obsidian/readacross-test-backups/2026-10-22T09-06-18-088Z/`。测试创建内容仅在 `ReadAcross-Test/`，结束清理本轮任务与块错误状态，保留测试笔记。
- 正文／PDF／人工修订及编辑冲突流程 **25/25**，**11 次本机模拟请求**；真实工具栏开关、键盘和多视图同步 **15/15**；隔离安装与回滚检查 **7/7** 通过。
- 最终核对已安装 JS／CSS／manifest 与构建完全一致，插件启用、无运行任务、无测试任务或测试块错误残留。两篇原用户笔记 SHA-256、设置及密钥指纹均与开始时相同；原失败块定位仍保留，没有自动重试。安装包 `dist/readacross-obsidian-0.1.7.zip` 已校验，含 71 个文件、worker／WASM 和许可证，不含用户配置或语言缓存。

本轮主要命令：

```sh
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
pnpm --filter @readacross/obsidian test:install
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/inline-errors.mjs --vault /path/to/vault --screenshots --focus
node apps/obsidian/scripts/reading-position.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/structure-live.mjs --vault /path/to/vault --real-service
node apps/obsidian/scripts/smoke.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/toolbar.mjs --vault /path/to/vault --focus
git diff --check
```

主要修改：`src/main.ts`、`src/runner.ts`、`src/block-errors.ts`、`src/editor.ts`、`src/reading.ts`、`src/types.ts`、`src/ui.ts`、`styles.css`；配套版本清单、上述测试脚本、`tests/core.test.mjs`、`tests/exports.ts` 和文档。

本轮没有修改 Web／扩展／共享公开接口、生产依赖或 CI，未重复其构建及 OCR 实测。当前模型只验证独立短样例；其他模型、Windows／Linux、最低 Obsidian 版本、自定义主题和延迟媒体仍保留验证边界。长文 Live Preview 可能有一行的局部布局调整。

## 0.1.8 阅读栏精简与右对齐

- 移除顶部「更新正文」和译文语言标签。已有译文时显示开关与设置齿轮；未翻译时保留首次「翻译并显示」入口，运行时按需显示暂停／停止。
- 阅读栏所有控件靠右，包括未翻译笔记的首次翻译入口。齿轮使用 Obsidian 原生图标和按钮，带可访问名称、悬停提示、焦点样式，点击直接进入 ReadAcross 设置页。设置页面和翻译提示词没有改动，正文更新仍可从命令面板或文件菜单触发。
- **53/53** Node 测试、typecheck、build 通过。工具栏原生检查 **21/21**，新增覆盖顶部移除项、齿轮语义和直达设置、两种笔记状态的实际右边缘对齐，保留点击／空格／Enter、多视图、切换笔记、Live Preview 及正文不变的检查。
- 明暗阅读样式 **15/15** 通过，已检查右对齐工具栏的实际截图：`dist/obsidian-review/toolbar-right-light.png`、`toolbar-right-dark.png`。
- 已在授权 vault 安装启用 **0.1.8**；备份 `.obsidian/readacross-test-backups/2026-10-22T09-51-04-707Z/`。安装 JS／CSS／manifest 与构建指纹相同，两篇原用户笔记、设置和密钥指纹均未变化；测试只打开测试目录中的样例，没有发送模型请求。71 文件的 `dist/readacross-obsidian-0.1.8.zip` 已校验，不含用户设置或语言缓存。

命令：

```sh
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/toolbar.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/presentation.mjs --vault /path/to/vault --focus
git diff --check
```

修改文件：`src/main.ts`、`styles.css`、`scripts/toolbar.mjs`、`scripts/presentation.mjs`、`package.json`、`manifest.json`、`versions.json`、`README.md`、`tests/PLAN-AUDIT.md`、本记录。没有新增生产依赖、修改共享公开接口或 CI。

本轮只改变阅读栏及其设置快捷入口，未重复模型、OCR 或长文翻译实测。设置快捷入口使用桌面端的内部设置导航，已在 macOS／Obsidian 1.14.4 实测；最低版本 1.11.4、Windows／Linux 仍需对应环境验证。

## 0.1.9 同语言笔记自动收起阅读栏

- 原文明确匹配目标语言、无已有译文、无准备／运行／暂停任务、标记完整时，隐藏整条阅读栏和分隔线，不保留空白高度。混合语言、短文本、相近识别结果和不支持的自定义目标继续显示。已有译文始终保留显隐入口；手动从命令面板触发同语言翻译时恢复任务控件。
- 通过已有 AST 取得原文，排除元数据、代码、公式、附件路径和已保存译文，保留 Markdown 链接及双链的可见文字。按段和连续窗口检查整份正文，不只截取文首；补充明显异文字段落及同段外语句子检查，简繁体另需字形证据。
- 按文件内容与目标语言缓存，编辑去抖、过期结果丢弃、长识别分片让出主线程，关闭笔记／停用时清理。设置页更换目标语言与正文编辑实时更新，多视图同步；识别结果不写入笔记或插件数据，不请求模型或自动 OCR。
- 用户明确授权新增生产依赖 `franc-min` **6.2.0**。仓库原本已安装该版本；离线 `pnpm add` 因缓存缺少元数据未成功，复用已有包及锁记录声明后，通过 `--lockfile-only --offline --frozen-lockfile` 校验，未升级其他包。构建包含识别数据与依赖许可；安装包中的 franc 许可使用上游完整 [MIT notice](https://raw.githubusercontent.com/wooorm/franc/main/license)，本地保留于 `third-party/franc-min-license.txt`。
- **58/58** Node 测试、typecheck、build 通过。新增 5 项测试覆盖正文提取、简繁／多语言匹配、混合及文末外语、缓存复用／编辑／目标切换／关闭清理、已有译文及损坏标记。
- 原生自动显隐 **41/41** 通过，样例 `ReadAcross-Test/Language-toolbar-2026-10-22T10-15-40-518Z/`。覆盖简中、繁中、英文、法文、日文、韩文、同字母外语、短文本、混合及长文末尾外语、元数据和代码排除、未知目标、设置页真实下拉变化、Live Preview 编辑恢复、多视图、准备／运行／暂停／停止和已有译文。所有纯识别检查累计 **0 次模型请求**；仅两个明确主动翻译步骤调用 **2 次本机模拟接口**，未使用用户模型密钥。
- 长文回归最终 **4/4** 场景通过，每种 **38 块**，共 **152 次本机模拟请求**。Live Preview 最大原文位移 **24px**，阅读 **0px**，分屏 **24px**，源码 **0px**；覆盖途中主动滚动、不抢视图焦点。样例 `ReadAcross-Test/Reading-position-2026-10-22T10-33-56-446Z/`。
- 中间超时未计为通过。诊断发现测试预览页未成为活动页，原生区域始终为 0 sections；独立探针显式激活后，插件启用状态下正常渲染 40 个 sections。测试初始化改为激活目标页、完成初次渲染并等待测量，手动跳转先按行号粗定位，再用实际段落像素建立基准。没有在翻译期间强制重绘，也没有放宽保存期间的 40px 位移及焦点断言；无需改动产品滚动实现。
- 隔离安装／回滚检查 **7/7** 通过。最终安装启用 **0.1.9**，备份 `.obsidian/readacross-test-backups/2026-10-22T10-35-25-066Z/`。安装包 `dist/readacross-obsidian-0.1.9.zip` 含 **75 个文件**，已核对 JS 与构建一致、压缩文件完整、franc 许可完整，不含用户设置或语言缓存。
- 原有工具栏回归 **21/21** 通过。最终核对安装 JS／CSS／manifest／franc 许可与构建完全一致，两篇原用户笔记、配置和密钥指纹未变，插件启用且无运行任务、无测试任务／测试错误残留。自动隐藏不改译文显隐偏好，也不限制命令面板主动翻译。

本轮主要命令：

```sh
pnpm install --filter @readacross/obsidian --lockfile-only --offline --frozen-lockfile --ignore-scripts --store-dir <pnpm-store>
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
pnpm --filter @readacross/obsidian test:install
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/language-toolbar.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/reading-position.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/toolbar.mjs --vault /path/to/vault --focus
git diff --check
```

修改文件：新增 `src/note-language.ts`、`scripts/language-toolbar.mjs`、`third-party/` 许可；修改 `src/main.ts`、`src/markdown.ts`、`src/ui.ts`、`styles.css`、`tests/core.test.mjs`、`tests/exports.ts`、`scripts/reading-position.mjs`、`esbuild.config.mjs`、版本清单、`pnpm-lock.yaml` 及文档。未修改共享公开接口、Web／扩展代码或 CI。

识别阈值偏保守，短文、简繁字形证据不足或模型区分不明确时，部分同语言笔记仍会保留入口；本功能不保证所有笔记语言均能准确识别。Windows／Linux、最低 Obsidian 版本仍待对应环境；本轮未重复真实模型服务、OCR 和 Web／扩展构建。

## 0.1.10 英文笔记翻译入口被裁切

日期：2026-10-23。实际 vault 运行版本由 0.1.9 更新到 **0.1.10**。

- 修复前在用户当前英文笔记只读确认：目标为简体中文，`matchesTarget=false`、`completed=0`、按钮和工具栏均未隐藏，但正文外层 `.view-content.scrollTop=69`。按钮位于约 y=13，而父容器从 y=79 开始并裁切溢出。不是语言误判，也不是模型或密钥错误。
- 新增专用长文回归，在旧版编辑器聚焦并滚动外层容器后复现失败。工具栏移到正文容器之前，参与面板原生纵向布局；正文外层不再因工具栏产生额外滚动范围。原生双值页边距展开导致的额外 32px 下方留白一并修正。
- **58/58** Node 测试、typecheck、最终 build、脚本语法检查和 `git diff --check` 通过。没有新增依赖、修改公开接口、翻译逻辑或数据格式。
- 新增布局检查 **16/16** 通过：Live Preview、源码、阅读模式下的聚焦和外层滚动、按钮真实命中、容器位置、页边距、中文整体隐藏、切回英文恢复、分屏及正文不变。最终样例 `ReadAcross-Test/Toolbar-layout-2026-10-23T08-55-05-150Z/`。
- 语言显隐 **41/41**、原工具栏交互 **21/21** 通过。交互脚本前两次停在初始预览未渲染，未计为通过；将测试页在打开文件前激活，并等待初始帧后重跑成功。产品渲染逻辑没有添加强制重绘。
- 长文回归 **4/4** 场景通过，每种保存 **38 块**，共 **152 次本机模拟请求**。Live Preview、阅读、分屏、源码的最大原文位移分别为 **24/0/24/0px**；途中主动滚动有效，后台写入不抢焦点。样例 `ReadAcross-Test/Reading-position-2026-10-23T08-58-21-675Z/`。
- 授权 vault 已安装启用 **0.1.10**，最终安装备份 `.obsidian/readacross-test-backups/2026-10-23T08-54-47-081Z/`；原 0.1.9 完整备份为 `.obsidian/readacross-test-backups/2026-10-23T08-53-20-677Z/`。最终 JS／CSS／manifest／versions 与构建逐字节一致；75 文件安装包 `dist/readacross-obsidian-0.1.10.zip` 已核对完整且不含用户设置或语言缓存。
- 最终回到用户原英文笔记，按钮可见且实际命中、正文外层 `scrollTop=0`。修复前已打开的 **5 篇原笔记** SHA-256 与设置快照均未变化；没有自动翻译用户笔记。已关闭本轮测试标签，运行任务、测试任务和测试错误均为 0。模型测试只使用本机模拟服务，没有使用用户密钥。

本轮主要命令：

```sh
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/toolbar-layout.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/language-toolbar.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/toolbar.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/reading-position.mjs --vault /path/to/vault --focus
node --check apps/obsidian/scripts/toolbar-layout.mjs
node --check apps/obsidian/scripts/toolbar.mjs
git diff --check
```

修改文件：`src/main.ts`、`styles.css`、新增 `scripts/toolbar-layout.mjs`、`scripts/toolbar.mjs`、`package.json`、`manifest.json`、`versions.json`、`tests/PLAN-AUDIT.md`、本记录。未重跑与本次布局修复无关的模型服务、OCR、Web／扩展构建；Windows／Linux、最低 Obsidian 版本和其他自定义主题仍待对应环境验证。

## 0.1.11 格式失败的段落持续重试

日期：2026-10-23。已在授权 vault 安装启用 **0.1.11**。

- 只读检查发现 3 处实际失败均为最终 Markdown 结构校验错误：两块分别包含 6／3 个强制换行；另一块为 119 行、最深 11 层的嵌套引用。旧逻辑没有保护 AST 的 `break` 节点，`> > ...` 只保护第一段 `> `；恢复文字时未把全部换行留在本地。两种匿名短样例在旧版本地复现同一错误，重复同样请求不能解决漏保护的结构。
- 现保护强制换行的原始空格／反斜杠和换行、完整引用层级及引用内的标题／任务列表前缀。恢复文字时仅发送行内片段，换行、空行、缩进在本地保留。最终 AST 校验及编辑冲突／人工修订保护保留，错误格式仍拒绝保存。
- **60/60** Node 测试、typecheck、build、三份原生脚本语法检查与 `git diff --check` 通过。新增两项测试覆盖两种硬换行、嵌套标题／任务列表、11 层引用、模型压缩空白或删除引用符号后的恢复。三处实际失败原文在本机模拟模型下均通过结构校验；临时原文副本在核对后删除，未发送至外部模型。
- 新增 `format-retry.mjs` 原生检查 **10/10** 通过：先让模拟服务输出错误结构，确认不保存并出现段落按钮，再真实点击及重复点击「重试」。Live Preview 的强制换行和阅读模式的 11 层引用均成功保存，原文不变、只插入一个译文块、清除错误，换行／引用层级／粗体保留。样例 `ReadAcross-Test/Format-retry-2026-10-23T09-08-44-680Z/`，共 **16 次本机模拟请求**。
- 当前配置的真实 `gemma4:31b` 服务独立样例检查 **9/9** 通过。样例包含 13 处硬换行、4 层引用、13 个行内代码和 13 处粗体；有意删除首次模型输出的一枚标记后，经 **7 次文字批量请求**恢复，共 **8 次真实服务请求**。当前模型本轮没有自然丢失标记，不能将有意注入的遗漏描述成模型自然错误。结果保存成功，代码、粗体、换行、引用层级和中文保留，无占位符及译文链接。样例 `ReadAcross-Test/Structure-2026-10-23T09-09-19-260Z/`。真实请求只发送内置英文样例，未发送用户笔记。
- 原有段落及附件回归 **14/14** 通过，**46 次本机模拟请求**，覆盖两种模式、失败段落定位、重复点击、只请求目标段落、其他已完成译文保留、再次失败仍可操作、重新加载不自动请求、最终成功移除提示，以及 PDF 单页重试刷新侧栏。样例 `ReadAcross-Test/Inline-errors-2026-10-23T09-12-30-079Z/`。
- 长文回归前两次停在测试跳转阶段，未计为通过：原生预览 `getScroll()` 已是 0，但后续段落未完成测量，调用 `applyScroll(targetLine)` 仍留在文首。测试现先激活目标页并等待原生渲染／测量完成，使用滚轮事件取消旧位置恢复，再跳到段落；没有修改产品滚动实现或放宽错误位置断言。
- 安装备份 `.obsidian/readacross-test-backups/2026-10-23T09-08-20-557Z/`。安装 JS／CSS／manifest／versions 与最终构建逐字节一致；75 文件安装包 `dist/readacross-obsidian-0.1.11.zip` 校验完整，不含用户配置或语言缓存。
- 最终核对 **4 篇原用户笔记**、设置和密钥指纹未变，原来的 **3 处失败块**仍保留并等待用户主动重试，没有自动翻译或改写。恢复原活动笔记；运行任务、测试任务和测试错误均为 0。

本轮主要命令：

```sh
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian build
node apps/obsidian/scripts/install.mjs --via-cli --vault /path/to/vault
node apps/obsidian/scripts/format-retry.mjs --vault /path/to/vault --focus
node apps/obsidian/scripts/structure-live.mjs --vault /path/to/vault --real-service --layout --focus
node apps/obsidian/scripts/inline-errors.mjs --vault /path/to/vault --focus
node --check apps/obsidian/scripts/format-retry.mjs
node --check apps/obsidian/scripts/structure-live.mjs
node --check apps/obsidian/scripts/inline-errors.mjs
git diff --check
```

修改文件：`src/markdown.ts`、`src/runner.ts`、`tests/core.test.mjs`、新增 `scripts/format-retry.mjs`、`scripts/structure-live.mjs`、`scripts/inline-errors.mjs`、版本清单、`tests/PLAN-AUDIT.md` 和本记录。未新增依赖、修改共享公开接口或 CI。本轮未重复 OCR、Web／扩展构建；Windows／Linux、最低 Obsidian 版本和其他模型仍需对应验证。实际失败笔记没有自动调用服务，因此不宣称其真实全文重试已经完成。
