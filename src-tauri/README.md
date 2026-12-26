# src-tauri —— 桌面外壳（Rust / Tauri 2）

把前端打包成单窗口 Windows 桌面应用，并提供四类能力：**档案文件读写、最近打开列表、资源管理器定位 / 打开链接、Word 导入导出**，外加单实例与 `.stararchive` 文件关联。

前端不直接碰文件系统：所有落盘都经过这里的 `#[tauri::command]`。

> 本 README 只描述模块当前的功能与待办，不记录改动历史。

## 文件

| 文件 | 内容 |
| --- | --- |
| `src/main.rs` | 程序入口，release 下隐藏控制台窗口，调用 `starry_archive_lib::run()` |
| `src/lib.rs` | 应用装配 + 12 个命令 + 原子写 + 最近列表 |
| `src/docx.rs` | `.docx` 解析与生成（`docx-rs`） |
| `Cargo.toml` | 依赖与 release 优化配置 |
| `tauri.conf.json` | 窗口、打包、文件关联配置 |
| `capabilities/default.json` | 主窗口的权限白名单 |
| `build.rs` | `tauri_build::build()`（生成 schema、嵌入资源） |
| `icons/` | 打包图标（32/128/256 png、icns、ico） |

## 应用装配（`run()`）

1. 启动时把命令行参数里第一个形如 `*.stararchive` / `*.json` 的路径存进 `STARTUP_PATH`（`OnceLock`），前端用 `startup_path` 取走 —— 这就是「双击存档打开」的入口。
2. **`tauri-plugin-single-instance` 必须第一个注册**：再次双击存档时不新开窗口，而是把路径通过 `open-file` 事件发给已有窗口并聚焦。
3. 注册 `tauri-plugin-dialog`（文件选择/保存对话框由前端调）和 `tauri-plugin-updater`（自动更新，读取 `plugins.updater` 的签名清单）。
4. `invoke_handler` 注册全部命令。
5. `run(generate_context!())`。

## 命令一览

| 命令 | 参数 | 返回 | 说明 |
| --- | --- | --- | --- |
| `startup_path` | — | `string \| null` | 双击关联文件时传入的路径 |
| `list_recent` | — | `{path, name, updatedAt, openedAt, exists}[]` | 读 `recent.json`，按打开时间倒序；`exists` 用 `is_file()` 实时判断；缺失项首次被发现时记 `missingSince`，超过 7 天自动丢弃并回写；存在后清零计时 |
| `clear_missing_recent` | — | `usize` | 一键移除所有 `is_file() == false` 的最近记录，返回移除条数；只删近期列表，**不删文件** |
| `touch_recent` | `path`, `name`, `updatedAt` | — | 打开/保存后 upsert（路径不分大小写去重），移到最前，最多 40 条 |
| `remove_recent` | `path` | — | 只删最近记录，**不删文件** |
| `reveal_file` | `path` | — | 用资源管理器选中文件；文件不在了就打开所在目录（仅 Windows） |
| `open_url` | `url` | — | 用默认浏览器打开 http/https 链接（检查更新用），走 `rundll32 url.dll,FileProtocolHandler` |
| `read_text_file` | `path` | `string` | 读任意路径的 `.stararchive` |
| `write_text_file` | `path`, `data` | — | 原子写任意路径 |
| `write_binary_file` | `path`, `data: number[]` | — | 写二进制文件（地图导出的 PNG）；JS 侧传 `Array.from(Uint8Array)` |
| `import_docx` | `path` | `DocxContent` | 在 `spawn_blocking` 里解析 Word，避免卡 UI |
| `export_docx` | `path`, `content` | — | 在 `spawn_blocking` 里生成 Word |

错误一律用 `Result<_, String>` 返回中文消息，前端直接把消息显示在提示/确认框里。

## 存储与安全

- 应用数据目录：`app_data_dir()`，Windows 上是 `%APPDATA%\com.starsky227.archive`（由 `tauri.conf.json` 的 `identifier` 决定）。
- 这里**只存 `recent.json`**（最近打开的路径 + 名称 + 修改时间 + `missingSince`），不存档案本体；档案由用户在保存对话框里选位置，程序只读写那个 `.stararchive`。缺失记录保留 7 天后由 `list_recent` 自动清理；`clear_missing_recent` 负责手动一键清理。
- **原子写** `write_atomic()`：写 `<目标>.tmp-write` → `sync_all()` → `rename` 覆盖。中途崩溃最多留下临时文件，不会得到半份 JSON。
- `recent.json` 的读改写用 `RECENT_LOCK` 串行化，避免两次保存同时更新时互相覆盖；文件缺失或损坏时当作空列表，不影响启动。
- 路径去重用 `path_key()`：斜杠统一成 `\`、去掉末尾 `\`、转小写（Windows 路径不分大小写）。
- Word 导出也走临时文件：先写 `<名字>.tmp-docx`，删旧目标再 `rename`（Windows 的 rename 不能覆盖已存在文件），失败时清理临时文件。

## 权限与配置

- `capabilities/default.json` 只开：`core:default`、`dialog:default`、`updater:default`、`core:window:allow-close`、`core:window:allow-destroy`。
  - **`core:window:allow-close` / `allow-destroy` 不能省**：`core:window:default` 不含它们，缺了会让「点 X 关闭窗口」静默失败（关闭流程是先 `preventDefault()` 再落盘再 `destroy()`）。
  - `updater:default` 允许前端检查、下载、安装自动更新。`tauri.conf.json` 的 `plugins.updater` 写入公钥和 `latest.json` 端点，`bundle.createUpdaterArtifacts = true` 让 NSIS 构建同时生成安装包的 `.exe.sig`。
- `tauri.conf.json`：`productName` 保持 ASCII `StarryArchive`，窗口标题是中文；最小窗口 760×480；`bundle.fileAssociations` 注册 `.stararchive`（**只有安装版生效**，便携版没有注册表项）。窗口设了 `dragDropEnabled: false`：Tauri 默认替换 WebView2 的拖放处理器，不关掉侧栏 HTML5 拖拽不工作；文件拖入由前端全局 `preventDefault` 兜底。
- `Cargo.toml` 的 release 配置：`lto`、`codegen-units = 1`、`opt-level = 3`、`strip`、`panic = "abort"`。注意崩溃时只剩 `0xc0000409`，要堆栈得用 `--debug` 编。

## Word 导入导出（`docx.rs`）

### 导入（`read_content`）

- 上限 50 MB；用 `read_docx` 解析。
- **Heading 1 判定**：段落 `outline_lvl == 0`，或样式名（小写去空格）是 `heading1` / `heading 1` / `标题1` / `标题 1` / `h1` / `1`。
- 一个 Heading 1 开一个条目，其后段落（含 Heading 2 以下、列表、空行）按行拼进 `body`；`join_lines` 只裁首尾空行，保留中间空行。
- 正文里的 DrawingML 图片按段落顺序记录为 `{ offset, mediaId }`；`offset` 按 UTF-16 码元计，和前端 `TextSpan` 对齐。`docx.images` 的 PNG 预览优先作为图片数据，返回顶层去重后的 `media` 数组。没有文字的图片段落也会保留。
- Heading 1 标题行里的图片不进入标题：标题段只取文字，图片按原顺序暂存到该条目正文开头（偏移 0）；若条目没有正文，就作为条目正文里的图片。
- 首个 Heading 1 之前的文字进 `preface`，前端写进板块备注；该区域的图片返回 `prefaceImages`，因备注没有图片容器，前端提示跳过。
- 没有 Heading 1 时 `entries` 为空、`preface` 是全文 —— 前端把整篇写进板块内容区。
- 只处理段落文字和行内图片：表格、页眉页脚、脚注、批注、修订、编号、字体格式仍忽略，但会把 `hasTables` / `hasImages` 报给前端用于提示。漂浮图片也按行内位置处理。
- 空标题写成 `（空标题）`。

### 导出（`write_content`）

- 版式照参考文档 `红日堡（小红）.docx` 复刻（本地参考，不随仓库分发）：`Normal` 等线 11pt（`size(22)` 半磅）、`Heading1` 等线 14pt 粗体（`size(28)`）、行距 278/240 ≈ 1.158、A4（11906×16838 twips）、页边距 1440/1800 twips（72/90pt）。
- **正文段落默认无段前/段后间距**：`Normal` 与正文段落都写 `before(0).after(0)`；标题仍保留段前 240，用来分隔条目。
- 行内引用（`TextSpan.sectionId`）不会传给 Rust；前端只把显示文字放进 `runs`，所以 Word 里是普通文字，不会生成超链接。
- 行内标签（`TextSpan.tag`）是零长度标记，不产生 `DocxRun`，因此不会写进 Word。
- 正文行内图片由前端先转成 PNG data URL，作为 `DocxRun.image` 传给 Rust；`textRuns()` 按文本偏移插入图片 run，`body_paragraph()` 用 `Pic::new_with_dimensions` 写成 inline 图片，宽度超过正文可用宽度时等比缩小。不写文字环绕。
- 保留应用内的粗体/斜体/下划线/删除线：前端把 `body + TextSpan` 转成 `runs: [{text, bold?, italic?, underline?, strike?}]`，Rust 按 `\n` 拆段、按 `\t` 拆 tab，每段再用 `Run::bold()/italic()/underline("single")/strike()`。
- 板块备注非空时先写备注段落，再接一个空行；每个条目标题写 Heading 1，正文按 `\n` 拆段；`\t` 写成 Word 的 tab（`Run::add_tab`）。
- 条目之间插一个空段落；空标题同样写 `（空标题）`。`runs` 为空时回退到 `body` 纯文本，兼容旧前端。

### 测试

```powershell
cd src-tauri
cargo test
```

- `path_key_ignores_slash_direction_case_and_trailing_separator`：验证 Windows 路径去重键（斜杠、大小写、末尾分隔符）。
- `recent_index_roundtrips_and_reads_missing_timestamps`：最近列表 JSON 往返，并容忍缺 `openedAt` / `missingSince` 的手写/旧文件。
- `missing_recent_items_expire_after_seven_days`：验证首次缺失写时间、存在后清计时、超过 7 天丢弃、未满 7 天保留。
- `reads_reference_document_when_present`：读工作区根目录的 `红日堡（小红）.docx`（本地参考文档，不随仓库分发），断言 8 个条目、首条标题、正文含 `\t`；参考文档不存在时自动跳过。
- `export_then_read_roundtrip`：导出到临时文件再读回，校验前言、条目、缩进 tab、空标题。
- `deserializes_camel_case_runs_payload`：校验前端传来的 `prefaceRuns` / `runs` 字段能按 camelCase 解析。
- `splits_runs_into_lines_and_keeps_styles`：带格式片段跨行时按 `\n` 拆段并保留样式。
- `export_styled_runs_keeps_text_and_layout`：导出带粗体/斜体/下划线/删除线的正文，读回文字一致，并从生成的 docx 里断言 run 属性与段前/段后为 0。

## 构建与产物

```powershell
npm.cmd run app:build -- --no-bundle     # 便携 exe
$env:TAURI_SIGNING_PRIVATE_KEY="$env:USERPROFILE\.tauri\starry-archive.key"
node scripts/tauri.mjs build --bundles nsis   # NSIS 安装包 + .exe.sig
```

自动更新构建必须带私钥环境变量；私钥在仓库外（`%USERPROFILE%\.tauri\starry-archive.key`），丢失后无法再给已安装用户发布更新。产物在 `%LOCALAPPDATA%\StarryArchive\target\release\`（`scripts/tauri.mjs` 设置的 `CARGO_TARGET_DIR`）。**不要**把 target 放回工作区目录：那会让 WebView2 启动失败（`HRESULT 0x800700AA`），原因见根目录 `NOTES.md`。

## 待办

完整清单见 [`../TODO.md`](../TODO.md)，这里只列与 Rust 侧直接相关的：

- [ ] 导入 Word 列表时把自动编号固化成正文文本（`1.`、`2.`、`3.`），导出时再恢复编号。
- [ ] 导入保留页眉页脚、脚注、批注、修订、文本框、公式、图表。
- [ ] 图片与原生表格：附件存储、显示、版本链、导出。
- [ ] Word 往返编辑：导出后再导入时更新原条目，而不是新建。
- [ ] 支持旧版 `.doc`（需要 Word/LibreOffice 等外部转换器，暂不做）。
- [ ] 非 Windows 平台的 `reveal_file` 实现（现在只有 Windows 分支）。

## 已知限制

- 只支持 `.docx`；`.doc` / `.docm` / 加密文档不支持。
- **导入**时 Word 的字体、颜色、粗斜体、对齐、缩进、编号、表格、页眉页脚、脚注、批注、修订、文本框、公式、图表都不会进入档案模型；正文图片会以行内图片导入。
- **导出**保留应用内的粗体/斜体/下划线/删除线；字体、颜色、对齐、缩进、编号、表格、文字环绕等仍不导出；正文行内图片以 inline 图片导出。
- 文件关联只在安装版注册；便携版请用「文件 → 打开存档…」。
- `.stararchive` 本质是 JSON，可以用文本编辑器打开，但没有格式校验之外的保护。
