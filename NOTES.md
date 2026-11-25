# 星空档案馆 — 工作区说明书

## 环境

- Windows 11（zh-CN），只有 **PowerShell 5.1**（没有 `pwsh`）；执行策略 Restricted，跑 `.ps1` 要用 `powershell.exe -ExecutionPolicy Bypass -File`。
- `workspace-write` 沙箱**拦掉所有出网、也写不了工作区外**：联网（`git push` / `npm i` / `winget`）和全局配置需要 `danger-full-access`。
- PS 5.1 读写中文文件必须带 `-Encoding UTF8`，否则按 GBK 解码出乱码。

## 构建与测试

- 已装：Git 2.56、Node 26.13（npm 11.20）、Rust 1.100 + MSVC（VS Build Tools 2022）。
- DSH 进程的 PATH 是旧的，命令开头先刷新：
  ```powershell
  $m=[Environment]::GetEnvironmentVariable('Path','Machine'); $u=[Environment]::GetEnvironmentVariable('Path','User'); $env:Path="$m;$env:USERPROFILE\.cargo\bin;$u"
  ```
- `npm run app:dev` / `npm run app:build`（可加 `-- --no-bundle`）、`node scripts/tauri.mjs build --bundles nsis` 出安装包。
  **必须走这些包装脚本**：它们把编译产物放到 `%LOCALAPPDATA%\StarryArchive\target`，原因见「坑」第一条。
- **每次改完都要刷新 release exe**（用户约定）：`npm.cmd run app:build -- --no-bundle` → `%LOCALAPPDATA%\StarryArchive\target\release\starry-archive.exe`；不打包、不安装。只跑 `npm run build` 只更新 `dist/`，exe 里仍是旧前端。重建前先确认 exe 没在运行。
- 校验手段：`tsc --noEmit`、`npm run build`、`node <测试文件>`。**UI 只能在用户桌面上肉眼验证**。

## 架构

- Tauri 2 + Vite 8 + 原生 TypeScript，无框架，单窗口；`productName` 保持 ASCII（`StarryArchive`），窗口标题用中文。
- `src/domain/`：`types.ts` 文档模型（板块 + 条目版本链）、`time.ts` 时间数学、`project.ts` 更新制投影、`mutations.ts` 纯函数改写、`serialize.ts` 存档校验。
- **两种时间轴**（`TimeAxis.kind`）：
  - `calendar`：单位是 年-月-日 或 年-月-日-时-分-秒 → 真实公历（Hinnant 算法），闰年与月长正确，非法日期夹到当月最后一天。
  - `radix`：其余格式（年-季、页…）→ **稠密编码**（数字取 `值-1`，有上界维度进制取 `max`），相邻时间点坐标恒差 1。
  - 每个轴有 `minIndex`，游标拖不过起点；起点左侧画斜纹「档案之外」死区。
- 刻度：`periodStart` / `nextPeriod` 逐周期生成（**不要**用步长乘法），`collectTickMarks` 收集并跳过粗刻度已占位置；三层阈值 88 / 46 / 14px。
- 投影：条目取 `stamp ≤ 当前时间点` 的最新版本，**排序按 `doc.entries` 顺序**（拖动排序就是改这个数组）；同一时间点重复写入是覆盖。`Revision.removed` 现在是「隐藏」标记，投影跳过它。
- 版面一次只显示一个板块：`state.activeSectionId` 为空时版面留空；侧栏「快速跳转」是板块选择列表（筛选时只列匹配板块）。单板块铺满内容区：`.board` 去掉了左右/上内边距，`.section-card` 无边框/背景/圆角，`.section-card__sticky` 用不透明的深色底铺满宽度（避免吸顶缝里透出滚动文字）；板块备注（不随时间变化的内容）与条目在 `.section-card__body`（24px 左右留白）里滚动。板块头「跳转」打开 `#entry-jump` 浮层，点击条目滚动到 `#entry-<id>`，按住左侧 ⠿ 用 Pointer Events 拖动调 `reorderSectionEntries()`（只重排当前可见条目的槽位，隐藏条目保持原位）。条目顺序是档案级 `doc.entries` 数组顺序，不写进 revision/时间点。
- 侧栏只留「置顶标签」（超过 132px 滚动）与「快速跳转」（板块选择列表）；全部标签收进 `#tags-popover`（原生 Popover API，左上角对准「全部标签 ››」右上角、向右展开，宽度=侧栏，点外部或 Esc 自动关闭），空搜索时按 `Intl.Collator("zh-Hans-CN")` 拼音首字母排序，搜索为包含 + 子序列模糊匹配；浮层内点标签加入/移出筛选（多选为「与」，浮层不关），选中的置顶标签在侧栏高亮，不再额外显示「筛选：…」汇总；☆ 直接置顶。
- 存储：库内 `%APPDATA%\com.starsky227.archive\archives\<id>.json`，或外部 `.stararchive`（`state.externalPath` 决定写回哪）。Rust 命令：`storage_dir` / `startup_path` / `list_archives` / `read_archive` / `write_archive` / `delete_archive` / `read_text_file` / `write_text_file` / `open_folder` / `import_docx` / `export_docx`。
- 插件：`tauri-plugin-dialog`（capability 加 `dialog:default`）、`tauri-plugin-single-instance`（**必须第一个注册**）。双击关联靠 `bundle.fileAssociations`，只有安装版生效。
- 界面：菜单栏在顶部（文件/编辑/视图/帮助）；时间轴在底部、播放头固定居中；松手与滚轮停下后吸附到最小单位。
- 侧栏「置顶标签」= 已选未置顶标签（临时排最前）+ 真正置顶标签；每条右侧显示 ★/☆，普通点五角星不动作，Ctrl+点击标签或五角星切换置顶（避免误触）。
- 板块只有一种（**不区分普通/实体**，`Section` 无 `kind` 字段），名称/备注在卡片上就地编辑；标签以 chip 展示（样式同「置顶标签」，末尾的「修改」chip 打开 `#section-tag-picker` 浮层：原生 Popover，搜索/勾选/回车新建，点外部或 Esc 关闭；已在板块上的标签置顶，移出后不重排，底栏「清理闲置标签」才真正删除）；「＋ 板块」直接生成空白板块（名「新板块」、无标签、备注「板块下不随时间线变化的内容」），没有任何板块编辑弹窗。
- 标签池 `meta.tagPool`：所有见过的标签（含闲置）。`addSection`/`updateSection` 只往池里加、不删；`pruneIdleTags` 才清闲置并同步取消置顶；旧存档 `parseArchive` 会自动从 `pinnedTags` + 板块标签补齐。浮层列表用 `knownTags()`（池 ∪ 置顶 ∪ 板块标签），侧栏「全部标签」筛选仍用 `collectTags()`（只统计正在使用的）。
- 条目编辑是**草稿制**：`app.ts` 的 `state.drafts` 暂存改动（新建条目也先放草稿）。每份草稿带 `stamp`，绑定开始编辑时的时间点：在 3 日改的内容拖到 1 日不会跟过去，1 日仍显示 1 日的版本；回到 3 日才重新看到它。
- 条目状态：`removeEntryAt()` 是**隐藏**，现在会把隐藏当刻的 title/body 一起存进 `removed` revision，不再清空；投影跳过它。`hiddenEntriesAt()` 列出当前 stamp 被隐藏的条目，条目卡片 ⋮ 和 (+条目 ▾) 的 `#entry-picker` 用它；`restoreEntryAt()` 在当前 stamp 写回可见版本，`deleteRevisionAt()` 只删一个 stamp（删空则移除条目），`deleteEntryForever()` 是带警示的全局删除。
- 保存是**整个档案库**的：顶栏「保存」/ `Ctrl+S` / 文件→立即保存调用 `saveEverything()`，`commitAllDrafts()` 把每份草稿写回自己的 `stamp`，然后 `persist()` + `renderArchive()`；保存会重建一次版面刷新版本数，但 `renderView()` 会原样恢复 `boardEl.scrollTop`（单板块视图里它正好是「视窗距板块顶端」）。切时间点也走同一个恢复，不再用板块卡锚点计算。
- 关闭窗口：有草稿时三选一「保存并关闭 / 不保存关闭 / 取消」；确认框 `askChoice` 用 `#confirm-alt` 第三个按钮。
- 正文/板块内容的 `textarea` 用 Tab 插入 `\t`、Shift+Tab 反缩进；单行输入框的 Tab 仍是切换焦点。
- Word：`docx-rs`（`default-features = false`，不启用图片解码）在 `src-tauri/src/docx.rs`。导入只认 Heading 1（`Paragraph.property.style` 的 `Heading1`/标题 1/1，或段落 `outline_lvl == 0`）；首个标题前文字返回 `preface`，前端写入板块备注；表格/图片/列表编号/格式全部忽略（TODO）。导出用 `Normal` + `Heading1` 样式，等线 11pt / 14pt 粗体、行距 1.158、段前 12/段后 8、A4 边距 72/90pt；空标题写「（空标题）」。
- Word 覆盖导入只改当前时间点：当前可见条目 `removeEntryAt`（变成可找回的隐藏版本），再逐条 `addEntry`；板块名称/标签/备注规则见 README；覆盖前把档案备份成 `<存档路径>.bak`。
- 取舍：板块的名称与标签不参与时间旅行，只有条目有版本链（有意为之）。

## 坑

- **WebView2 起不来**：exe 放在工作区目录内启动会报 `HRESULT 0x800700AA`（事件日志 `0xc0000409`）。工作区带 DSH 的低完整性标签和能力 ACE，换个目录就正常，所以编译产物必须放工作区外。`icacls /setintegritylevel` 在受限令牌下改不动标签。
- **不要用 `Start-Process` 起 GUI 做验证**：命令会挂住。要抓 panic 就用 `-RedirectStandardError <文件>`（文件重定向，不是管道）。
- release 的 `strip + panic=abort` 让崩溃只剩 `0xc0000409`，没有堆栈；要看堆栈编 `--debug`。
- **关闭按钮没反应**（2026-11-18 修）：`getCurrentWindow().close()` / `destroy()` 需要显式权限，`core:window:default` **不含** `allow-close`，所以 `core:default` 下调用会静默失败；而关闭流程是「先 `preventDefault()` 再 await 确认/落盘」，任何一步挂住就等于点 X 无响应。现在的做法：capability 加 `core:window:allow-close` + `allow-destroy`；确认框单例化（新请求把旧请求以 `cancel` 收场，否则 `showModal()` 抛 `InvalidStateError` 让 await 永久挂起）；关窗统一走 `preventDefault()` → 有草稿时三选一 → 落盘（最多等 1.5s）→ `destroy()`。
- **WebView2 原生 popover 里的 HTML5 拖拽会显示禁止符号**（2026-11-23）：`draggable` + `dragstart/dragover` 在 `#entry-jump` 这种 popover 内会让光标变成 no-drop，条目拖不动。改用 Pointer Events：在 ⠿ 上 `pointerdown`，窗口级 `pointermove/pointerup` + `dragAfterElement()` 几何排序，松手再提交顺序；不要依赖 `dataTransfer`。
- **靠近板块末尾输入时版面突然上跳**（2026-11-23）：`autoGrow` 不能再写成 `height:auto` → 读 `scrollHeight` → 设高度。接近底部时 textarea 会瞬间塌回 rows，内容总高度变小，浏览器把 `board.scrollTop` 夹到新的最大值（视窗上移）；再展开时 `scrollTop` 不会回来。现在只增不减：`const next = area.scrollHeight; if (next > area.clientHeight) area.style.height = next + "px"`；缩短留到下次重建 textarea。
- 验证关闭：`Start-Process` 起程序后 `taskkill /PID <pid>`（**不带 `/F`**）等价于点右上角 X，6 秒内进程消失即正常。
- `node --test` 在沙箱里 `spawn EPERM`，直接 `node src/domain/time.test.ts` 跑；`npm run test` 同样会失败，逐个文件跑即可。tsc 检查测试需 `@types/node` 与 tsconfig 的 `"types": ["node"]`。
- **重新链接 release exe 偶发 `failed to remove file ... os error 5`**（2026-11-25）：旧 exe 被临时占用（杀毒/索引）。先删掉 `%LOCALAPPDATA%\StarryArchive\target\release\starry-archive.exe` 再 build，即可继续增量编译。
- **PowerShell 5.1 的 `Get-Content -Raw` 字符串带 ETS 属性**（`PSPath`/`PSDrive`/`Length`…），直接 `ConvertTo-Json` 会把它序列化成 `{ "value": ... }` 对象，payload 能从 2 KB 膨胀到 4 MB，GitHub 直接 422。取干净字符串用 `[IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)`，或 `[string]` 强转。
- **调 GitHub API 用 `curl.exe` 比 `Invoke-RestMethod` 稳**（2026-11-25）：`--data-binary '@payload.json'` 原样发 UTF-8 字节，不受 PS 5.1 的 JSON/编码怪癖影响；payload 文件用 `[IO.File]::WriteAllText(..., UTF8Encoding($false))` 写（不要 BOM）。
- 发布的临时脚本放 `.tmp/`（已在 `.gitignore`），PowerShell 5.1 按 ANSI 读 `.ps1`，脚本里**不要出现中文**，否则可能吞掉引号导致解析失败。

- 工作区根目录曾被 ACL 挡住（缺 `WRITE_OWNER`），用 skill `diagnose-windows-sandbox-acl` 修好；回滚脚本在 `E:\K_K\dsh-acl-recovery`。

## 项目

- 需求见 `星空档案馆软件规划.txt`；对外版本是 **0.1.0**（时间轴架构与 Word 导入导出在同一个发布包里）。
- 版本号写在三处，必须一起改：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`。
- 待办与已知限制见 `TODO.md`，发布记录见 `CHANGELOG.md`（都跟代码一起进 Git）。
- 远程：`https://github.com/Starsky227/starry-archive`（私有，`main` 跟踪 `origin/main`）；账号 `Starsky227`，凭据走 Git Credential Manager（已存 Windows 凭据管理器，免密 push）。
- 下一步候选：Word 列表编号文本化、富文本/图片/表格、往返编辑。

## 文档

- 模块说明按目录放：`src/README.md`（外壳层）、`src/domain/README.md`、`src/ui/README.md`、`src-tauri/README.md`、`scripts/README.md`。
- 模块 README 的约定：**只写当前功能 + 待办，不写改动历史**；历史统一放根目录 `CHANGELOG.md`，长期计划放 `TODO.md`。
- 根 `README.md` 面向使用者（功能、存档位置、安装/开发命令），模块 README 面向改代码的人（实现、接口、坑）。

## 发布

- 机器上没有 `gh` CLI，发布走 GitHub REST API：
  - 令牌从凭据管理器取：`"protocol=https`nhost=github.com`n`n" | git credential fill`（需要 `danger-full-access`，沙箱里 `git credential` 会因命名管道被禁而失败）。
  - 取到的密码是 `gho_` 开头的 OAuth token，`Authorization: Bearer <token>` 调 `api.github.com` 即可。
  - 建 release 用 `POST /repos/<owner>/<repo>/releases`（`tag_name` 用 `v0.1.0`，仓库没有 tag 时会从 `target_commitish` 建）。
  - 传资产用 `POST https://uploads.github.com/repos/<owner>/<repo>/releases/<id>/assets?name=<文件名>`，`Content-Type: application/octet-stream` + `-InFile`。
- 发布产物（都在 `%LOCALAPPDATA%\StarryArchive\target\release\`）：
  - `starry-archive.exe` 便携版
  - `bundle\nsis\StarryArchive_<版本>_x64-setup.exe` 安装包（注册 `.stararchive` 关联）
- 不把 exe/安装包提交进 Git，只作为 release 资产上传。

