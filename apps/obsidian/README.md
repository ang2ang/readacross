# ReadAcross for Obsidian

桌面端 Obsidian 1.11.4+ 的双语阅读插件。0.2.0 起 Markdown 译文独立保存在插件缓存目录，**不改写原始笔记**；关闭译文显示即完整恢复原笔记视图。原文明确定为目标语言、且没有已有译文或活动任务时自动收起整条阅读栏；语言识别在本地完成，不调用模型。

## 使用

1. 在 ReadAcross 设置中填写 OpenAI 兼容接口、模型、目标语言和密钥，点击「测试连接」。检查只发送内置短句，不读取笔记，不自动重试。支持本地模型服务（如本地 Ollama 填 `http://localhost:11434/v1` 或 `http://localhost:11434`，自动补齐 `/v1` 并采用串行队列与更长超时；本地服务可不填密钥）。Ollama 云服务使用 `https://ollama.com/v1`；自定义网关路径按原配置保留。
2. Markdown 顶部首次点击「翻译并显示」。已有译文后，阅读栏保留「译文」开关与设置齿轮，全部靠右排列；点击齿轮直接打开 ReadAcross 设置。关闭「译文」开关后，阅读模式和 Live Preview 会完全移除译文与错误提示，恢复到原始排版。
3. 独立 PDF 从文件菜单选择指定页、整份或强制本地 OCR；图片选择「识别并翻译图片」。
4. 内嵌附件从上下文菜单触发，结果进入右侧共享译文栏。正文翻译不会自动处理附件，也不会在译文中重复嵌入图片。
5. 侧栏可打开双语笔记，或主动将其链接插入当前笔记。关闭侧栏不会删除译文。

命令面板与文件菜单提供：
- **翻译／更新当前正文**、**显示／隐藏当前正文译文**
- **迁移旧版译文并还原纯净原文**：把旧版写入笔记中的 `<!-- readacross:... -->` 注释与 `> [!readacross]` 译文迁移到独立缓存，还原最初的纯净 Markdown
- **清除当前笔记译文缓存**（不修改原笔记）
- **导出当前笔记的双语副本**（另存为 `.bilingual.md`，不修改原笔记）
- 查看附件译文及暂停／继续／停止任务；均可在 Obsidian 快捷键设置中绑定按键。

需要补翻变化内容时，通过命令面板「翻译／更新当前正文」或文件菜单操作。阅读栏不再展示更新按钮和目标语言，语言仍可在设置中选择。

原文已是目标语言时，阅读栏连同设置齿轮、分隔线和占位一起收起；已有译文、正在翻译或暂停时仍保留控制入口。混合语言、简繁体不同、短文本、识别不确定或不支持的自定义语言继续显示。判断排除已有译文、代码、公式、元数据和附件路径，不自动 OCR。更换目标语言或编辑正文会重新判断，未变化的笔记复用结果。阅读栏隐藏时，仍可从 Obsidian 设置进入 ReadAcross，或通过命令面板主动翻译。

翻译未完成时，阅读模式、Live Preview 和附件译文栏会在对应原文下显示原因与「重试」。点击只重新处理这一段，成功后提示消失，其他已保存译文保持原样。顶部只显示运行／暂停状态，不汇总失败数量。重新加载插件保留段落错误，等待用户主动重试；源码模式保持完整 Markdown，不插入界面提示。

## 数据与网络

- Markdown 原文与专用译文 Callout 保存在同一文件；隐藏注释用于稳定配对和检测变更，请勿单独删除其中一半。
- 附件原文件不改写，关联笔记默认是 `<附件全名>.readacross.md`。命名冲突或附件内容变化时生成带后缀的版本，保留过去的 OCR 校对和人工译文；查看旧版本时会提示来源变化、页码尚未重新校验。
- 原文变化后仅更新对应块；人工修订过的译文需比较并接受后才会替换。无法配对或请求期间原文改变时保留内容并报告失败。
- 阅读模式和 Live Preview 可隐藏译文，Live Preview 默认隐藏配对元数据；源码模式保留全部内容。停用插件后仍可阅读保存的双语内容。
- 阅读层默认隐藏每块译文的 Callout 标题、图标和卡片装饰；已有笔记直接生效，不需要重新翻译或重写。Markdown 存储格式保持兼容。
- 译文里的链接只显示文字，原文链接照常可用。新译文保存时去掉 Markdown／双链链接语法；旧译文只在阅读模式、Live Preview 和侧栏移除链接交互，不自动改写文件。代码中的链接示例保留。
- 主动翻译才会将正文发给设置的模型接口。密钥保存在 SecretStorage，插件数据只存密钥引用。
- 首次 OCR 从 `tessdata.projectnaptha.com` 下载英文、简中、繁中语言包，之后保存在插件目录。图像在本地识别，识别后的文字按翻译操作发送给模型。
- 匹配编码的模型使用 token 计数，其余使用保守估算。上下文预留 20% 安全余量，同时限制输出；超限和截断缩小重试，未完成块不保存。
- 格式标记被模型遗漏时，改为分批翻译可见文字，链接、代码和格式由插件在本地保留，随后仍做完整结构校验。仅包含受保护语法的片段不调用模型。
- 已发送的请求可能无法真正取消；停止后不发送新请求，迟到结果不保存。重启后需主动继续。
- 继续 PDF 任务会使用原页码与 OCR 选项；附件内容变化时需重新选择范围。写入失败会保留可读结果，恢复后重试保存可复用完整译文。
- 长文默认自动分段，无需填写预算。请求上限和计数方式位于折叠的「高级设置」中，可一键恢复默认；已有自定义参数和语言保留。
- 需要显示阅读栏时，没有译文提供「翻译并显示」，已有译文提供开关；所有控件靠右排列。任务进度在当前笔记或附件侧栏显示，设置页不列出任务日志；命令面板可继续当前任务。
- 语言识别使用随包提供的 `franc-min`，仅分析笔记中的可见原文。缓存只在当前插件运行期间保留，不在笔记或插件数据中写入识别标签；关闭笔记或停用插件会清理。识别偏保守，部分同语言笔记仍可能保留阅读栏。
- 后台翻译不跟随编辑光标滚动。阅读模式按可见原文段落保持位置；Live Preview／源码模式映射当前视口和选区。滚动、触摸、键盘或点击操作会取消旧的阅读位置恢复，不会强迫回到翻译开始的位置。

## 开发与验证

在仓库根目录执行：

```sh
pnpm install
pnpm --filter @readacross/obsidian typecheck
pnpm --filter @readacross/obsidian test
pnpm --filter @readacross/obsidian build
pnpm --filter @readacross/obsidian test:install
```

`dist/` 包含插件入口、manifest、样式和本地 OCR worker/core。Obsidian 和 CodeMirror 作为外部依赖，不打包另一份编辑器运行时。

实际环境、检查结果和验证边界见 [验收记录](tests/verification.md)。
逐项计划核查与本轮修复见 [计划复核](tests/PLAN-AUDIT.md)。

### 安装到测试 vault

```sh
node apps/obsidian/scripts/install.mjs --vault /absolute/path/to/vault
```

若终端无权访问 vault，而 Obsidian 应用具备访问权限，可使用已启用的官方开发 CLI：

```sh
node apps/obsidian/scripts/install.mjs --via-cli --vault /absolute/path/to/vault
node apps/obsidian/scripts/smoke.mjs --vault /absolute/path/to/vault
node apps/obsidian/scripts/smoke.mjs --vault /absolute/path/to/vault --ocr
node apps/obsidian/scripts/lifecycle.mjs --vault /absolute/path/to/vault
node apps/obsidian/scripts/menu-smoke.mjs --vault /absolute/path/to/vault
node apps/obsidian/scripts/interaction.mjs --vault /absolute/path/to/vault
node apps/obsidian/scripts/reading-position.mjs --vault /absolute/path/to/vault --focus
node apps/obsidian/scripts/toolbar.mjs --vault /absolute/path/to/vault
node apps/obsidian/scripts/settings.mjs --vault /absolute/path/to/vault --screenshots
node apps/obsidian/scripts/versions.mjs --vault /absolute/path/to/vault
node apps/obsidian/scripts/audit.mjs --vault /absolute/path/to/vault
node apps/obsidian/scripts/presentation.mjs --vault /absolute/path/to/vault --screenshots
```

CLI 安装核对完整路径，避免同名库误装；备份位于 `.obsidian/readacross-test-backups/<时间戳>/`，保留其他插件启用项和本插件已有配置。界面测试时请保持目标 vault 窗口位于前台，后台窗口可能暂停渲染。冒烟测试只创建 `ReadAcross-Test/<时间戳>/` 样例，使用本机临时模型服务器，结束后恢复模型设置；`--ocr` 会加载语言资源。

macOS 的界面测试可加 `--focus`，按完整路径查找 vault 的唯一标识，并在测试等待期间保持该窗口前台；未加时不主动切换应用焦点。

正文和故障验收在结束时清理本轮任务状态，保留测试笔记与译文。旧版测试留下的任务状态可先备份再清理（只限 `ReadAcross-Test/`）：

```sh
node apps/obsidian/scripts/cleanup-test-state.mjs --vault /absolute/path/to/vault
```

回滚安装：

```sh
node apps/obsidian/scripts/install.mjs --rollback --via-cli --vault /absolute/path/to/vault
```

可用 `--backup /absolute/path/to/backup` 指定同一 vault 的备份。回滚只恢复 ReadAcross 文件及其原启用状态，保留其他插件当前配置。

## 首版边界

不支持的附件格式会明确提示。PDF 回查定位到页；多栏、公式密集扫描件和低清图片的 OCR 需要人工校对。强制 OCR 不会静默覆盖已有的识别原文校对，请在双语笔记中修订后更新正文。Windows、Linux 需在对应系统验收。
