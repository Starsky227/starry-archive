# src-tauri —— 桌面外壳（Rust / Tauri 2）

把前端打包成单窗口 Windows 桌面应用，并提供四类能力：**档案文件读写、外部存档文件读写、打开目录、Word 导入导出**，外加单实例与 `.stararchive` 文件关联。

前端不直接碰文件系统：所有落盘都经过这里的 `#[tauri::command]`。

> 本 README 只描述模块当前的功能与待办，不记录改动历史。

## 文件

| 文件 | 内容 |
| --- | --- |
| `src/main.rs` | 程序入口，release 下隐藏控制台窗口，调用 `starry_archive_lib::run()` |
| `src/lib.rs` | 应用装配 + 11 个命令 + 原子写 |
| `src/docx.rs` | `.docx` 解析与生成（`docx-rs`） |
| `Cargo.toml` | 依赖与 release 优化配置 |
| `tauri.conf.json` | 窗口、打包、文件关联配置 |
| `capabilities/default.json` | 主窗口的权限白名单 |
| `build.rs` | `tauri_build::build()`（生成 schema、嵌入资源） |
| `icons/` | 打包图标（32/128/256 png、icns、ico） |

## 应用装配（`run()`）

1. 启动时把命令行参数里第一个形如 `*.stararchive` / `*.json` 的路径存进 `STARTUP_PATH`（`OnceLock`），前端用 `startup_path` 取走 —— 这就是「双击存档打开」的入口。
2. **`tauri-plugin-single-instance` 必须第一个注册**：再次双击存档时不新开窗口，而是把路径通过 `open-file` 事件发给已有窗口并聚焦。
3. 注册 `tauri-plugin-dialog`（文件选择/保存对话框由前端调）。
4. `invoke_handler` 注册全部命令。
5. `run(generate_context!())`。

## 命令一览

| 命令 | 参数 | 返回 | 说明 |
| --- | --- | --- | --- |
| `storage_dir` | — | `string` | 库内存档目录 `…\archives`，不存在会创建 |
| `startup_path` | — | `string \| null` | 双击关联文件时传入的路径 |
| `list_archives` | — | `{id, name, updatedAt}[]` | 扫描目录里的 `*.json`，容错读出 `meta.name` / `meta.updatedAt`，按更新时间倒序 |
| `read_archive` | `id` | `string` | 读库内档案 JSON；不存在返回「档案不存在」 |
| `write_archive` | `id`, `data` | — | 原子写库内档案 |
| `delete_archive` | `id` | — | 删除库内档案（不存在也成功） |
| `read_text_file` | `path` | `string` | 读任意路径（外部 `.stararchive`） |
| `write_text_file` | `path`, `data` | — | 原子写任意路径 |
| `open_folder` | `path` | — | 用资源管理器打开目录（仅 Windows） |
| `import_docx` | `path` | `DocxContent` | 在 `spawn_blocking` 里解析 Word，避免卡 UI |
| `export_docx` | `path`, `content` | — | 在 `spawn_blocking` 里生成 Word |

错误一律用 `Result<_, String>` 返回中文消息，前端直接把消息显示在提示/确认框里。

## 存储与安全

- 目录：`app_data_dir()/archives`。Windows 上是 `%APPDATA%\com.starsky227.archive\archives`（由 `tauri.conf.json` 的 `identifier` 决定）。
- **原子写** `write_atomic()`：写 `<目标>.tmp-write` → `sync_all()` → `rename` 覆盖。中途崩溃最多留下临时文件，不会得到半份 JSON。
- **id 白名单**：`archive_path()` 只接受 ASCII 字母数字和 `-` `_`，挡住 `../` 之类的路径穿越。
- `list_archives` 对坏文件是全容错的：解析失败就当 `未命名档案`，不让一份坏存档卡死整个档案库列表。
- Word 导出也走临时文件：先写 `<名字>.tmp-docx`，删旧目标再 `rename`（Windows 的 rename 不能覆盖已存在文件），失败时清理临时文件。

## 权限与配置

- `capabilities/default.json` 只开：`core:default`、`dialog:default`、`core:window:allow-close`、`core:window:allow-destroy`。
  - **`core:window:allow-close` / `allow-destroy` 不能省**：`core:window:default` 不含它们，缺了会让「点 X 关闭窗口」静默失败（关闭流程是先 `preventDefault()` 再落盘再 `destroy()`）。
- `tauri.conf.json`：`productName` 保持 ASCII `StarryArchive`，窗口标题是中文；最小窗口 760×480；`bundle.fileAssociations` 注册 `.stararchive`（**只有安装版生效**，便携版没有注册表项）。窗口设了 `dragDropEnabled: false`：Tauri 默认替换 WebView2 的拖放处理器，不关掉侧栏 HTML5 拖拽不工作；文件拖入由前端全局 `preventDefault` 兜底。
- `Cargo.toml` 的 release 配置：`lto`、`codegen-units = 1`、`opt-level = 3`、`strip`、`panic = "abort"`。注意崩溃时只剩 `0xc0000409`，要堆栈得用 `--debug` 编。

## Word 导入导出（`docx.rs`）

### 导入（`read_content`）

- 上限 50 MB；用 `read_docx` 解析。
- **Heading 1 判定**：段落 `outline_lvl == 0`，或样式名（小写去空格）是 `heading1` / `heading 1` / `标题1` / `标题 1` / `h1` / `1`。
- 一个 Heading 1 开一个条目，其后段落（含 Heading 2 以下、列表、空行）按行拼进 `body`；`join_lines` 只裁首尾空行，保留中间空行。
- 第一个 Heading 1 之前的文字进 `preface`，前端写进板块备注（「不随时间线变化的内容」）。
- 没有 Heading 1 时 `entries` 为空、`preface` 是全文 —— 前端把整篇写进板块内容区。
- 只处理段落文本：表格、图片、页眉页脚、脚注、批注、修订、编号、格式全部忽略，但会把 `hasTables` / `hasImages` 报给前端用于提示。
- 空标题写成 `（空标题）`。

### 导出（`write_content`）

- 版式照参考文档 `红日堡（小红）.docx` 复刻（本地参考，不随仓库分发）：`Normal` 等线 11pt（`size(22)` 半磅）、`Heading1` 等线 14pt 粗体（`size(28)`）、行距 278/240 ≈ 1.158、A4（11906×16838 twips）、页边距 1440/1800 twips（72/90pt）。
- **正文段落默认无段前/段后间距**：`Normal` 与正文段落都写 `before(0).after(0)`；标题仍保留段前 240，用来分隔条目。
- 行内引用（`TextSpan.sectionId`）不会传给 Rust；前端只把显示文字放进 `runs`，所以 Word 里是普通文字，不会生成超链接。
- 行内标签（`TextSpan.tag`）是零长度标记，不产生 `DocxRun`，因此不会写进 Word。
- 保留应用内的粗体/斜体/下划线/删除线：前端把 `body + TextSpan` 转成 `runs: [{text, bold?, italic?, underline?, strike?}]`，Rust 按 `\n` 拆段、按 `\t` 拆 tab，每段再用 `Run::bold()/italic()/underline("single")/strike()`。
- 板块备注非空时先写备注段落，再接一个空行；每个条目标题写 Heading 1，正文按 `\n` 拆段；`\t` 写成 Word 的 tab（`Run::add_tab`）。
- 条目之间插一个空段落；空标题同样写 `（空标题）`。`runs` 为空时回退到 `body` 纯文本，兼容旧前端。

### 测试

```powershell
cd src-tauri
cargo test
```

- `reads_reference_document_when_present`：读工作区根目录的 `红日堡（小红）.docx`（本地参考文档，不随仓库分发），断言 8 个条目、首条标题、正文含 `\t`；参考文档不存在时自动跳过。
- `export_then_read_roundtrip`：导出到临时文件再读回，校验前言、条目、缩进 tab、空标题。
- `deserializes_camel_case_runs_payload`：校验前端传来的 `prefaceRuns` / `runs` 字段能按 camelCase 解析。
- `splits_runs_into_lines_and_keeps_styles`：带格式片段跨行时按 `\n` 拆段并保留样式。
- `export_styled_runs_keeps_text_and_layout`：导出带粗体/斜体/下划线/删除线的正文，读回文字一致，并从生成的 docx 里断言 run 属性与段前/段后为 0。

## 构建与产物

```powershell
npm.cmd run app:build -- --no-bundle     # 便携 exe
node scripts/tauri.mjs build --bundles nsis   # NSIS 安装包
```

产物在 `%LOCALAPPDATA%\StarryArchive\target\release\`（`scripts/tauri.mjs` 设置的 `CARGO_TARGET_DIR`）。**不要**把 target 放回工作区目录：那会让 WebView2 启动失败（`HRESULT 0x800700AA`），原因见根目录 `NOTES.md`。

## 待办

完整清单见 [`../TODO.md`](../TODO.md)，这里只列与 Rust 侧直接相关的：

- [ ] 导入 Word 列表时把自动编号固化成正文文本（`1.`、`2.`、`3.`），导出时再恢复编号。
- [ ] 导入保留页眉页脚、脚注、批注、修订、文本框、公式、图表。
- [ ] 图片与原生表格：附件存储、显示、版本链、导出。
- [ ] Word 往返编辑：导出后再导入时更新原条目，而不是新建。
- [ ] 支持旧版 `.doc`（需要 Word/LibreOffice 等外部转换器，暂不做）。
- [ ] 非 Windows 平台的「打开目录」实现（现在只有 Windows 分支）。

## 已知限制

- 只支持 `.docx`；`.doc` / `.docm` / 加密文档不支持。
- **导入**时 Word 的字体、颜色、粗斜体、对齐、缩进、编号、表格、图片、页眉页脚、脚注、批注、修订、文本框、公式、图表都不会进入档案模型。
- **导出**保留应用内的粗体/斜体/下划线/删除线；字体、颜色、对齐、缩进、编号、表格、图片等仍不导出。
- 文件关联只在安装版注册；便携版请用「文件 → 打开存档…」。
- `.stararchive` 本质是 JSON，可以用文本编辑器打开，但没有格式校验之外的保护。
