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
- `src/domain/`：`types.ts` 文档模型（板块 + 条目版本链 + 行内格式 `TextSpan` + `ImageAsset`/地图坐标）、`marks.ts` 格式区间归一化、`match.ts` Word 标题精确/相似匹配、`time.ts` 时间数学、`project.ts` 更新制投影、`mutations.ts` 纯函数改写、`serialize.ts` 存档校验。`src/media/image.ts` 负责图片选择、缩放和 WebP 编码。
- `src/editor/rich-text.ts`：正文/板块备注的富文本编辑端。`contenteditable` 内部用 `strong/em/u/s` 承载粗体/斜体/下划线/删除线，序列化成 `{ text, spans }`；`TextSpan` 是不重叠的 UTF-16 半开区间，`sectionId` 表示这段是跳转到板块的行内引用。格式工具栏 `#format-toolbar` 是全局单例，只在选区非空且落在同一个 `.rich-editor` 内时出现。链接是带 `data-section-id` 的 `.ref` span，长这样：`<span class="ref" data-section-id="sec-…">显示文字</span>`。
- **存档格式 v4**：在 v3 基础上加入 `ImageAsset`（data URL + 宽高）、`Section.kind = "map"` / `Section.map.background`、`Revision.images` / `Revision.mapPos`（归一化 0~1）。`parseArchive` 接受 v2/v3/v4 并升级到 v4，`serializeArchive` 写 v4。0.3.0 及更早打不开 v4。
- **行内引用交互**：`app.ts` 在 `boardEl` 上做事件委托；右键 `.rich-editor` 打开 `#context-menu`（`[引用…]` / 链接操作 / 剪贴板），选板块用 `#link-dialog`，悬停 `.ref` 用 `#link-preview` 展示整个板块（名称/标签/备注/当前时间点全部条目）。插入引用时若编辑器里有选中文字，`openLinkDialog()` 会把选中文本预填到 `#link-search`；引用弹窗的标签 chips 仍用 `collectTags()` 统计使用板块数，但展示顺序明确为 **count 降序 → tagCollator 字母升序**（不能只按字母重排）。浮窗默认放在链接右侧，放不下翻左侧；`Ctrl+点击` 调 `jumpToSection()`，双击选中链接文字改名，图钉固定后鼠标离开不关闭，并且可拖动标题栏移动（位置 clamp 在窗口内）。预览底部的 `#link-open` 是 `draggable="true"` 的按钮：`dragstart` 设置 `draggingSectionId` + `linkSectionDrag`，复用 `boardEl` 的 HTML5 分屏拖放；拖动期间 `scheduleLinkPreviewClose()` 被拦截，`dragend` 调 `finishSectionDrag()`；普通点击仍走 `jumpToSection()`，并用 `lastSectionDragAt` 防止拖完后的 click 误触。链接目标只能是 `doc.sections[].id`；目标被删后 `.ref--broken` 红色虚线，右键可改目标/解除。
- **行内标签**：`TextSpan.tag = "temporary" | "pending"` + `tagAt`，是 `start === end` 的零长度标记；标签本身不进 `body`，编辑器里渲染成 `.inline-tag` chip，chip 里是真实文字 `临时` / `待更新`（不是 CSS `::before`）。`temporary` 在 `tagAt` 之后显示待更新（游标相等还是临时）；`pending` 一直待更新；状态由 `compareStamps` / tag 类型派生，不往存档写结果。侧栏板块行/板块内跳转列表的橙色圆点由 `entryHasPendingTag()` 算；离屏跳转按钮 `#pending-jump` 查 DOM 里的 `.inline-tag--pending`。复制含标签的选区时，`copy` 事件把 chip 文字写回纯文本（粘贴不会还原成 chip）。
- **两种时间轴**（`TimeAxis.kind`）：
  - `calendar`：单位是 年-月-日 或 年-月-日-时-分-秒 → 真实公历（Hinnant 算法），闰年与月长正确，非法日期夹到当月最后一天。
  - `radix`：其余格式（年-季、页…）→ **稠密编码**（数字取 `值-1`，有上界维度进制取 `max`），相邻时间点坐标恒差 1。
  - 每个轴有 `minIndex`，游标拖不过起点；起点左侧画斜纹「档案之外」死区。
- 刻度：`periodStart` / `nextPeriod` 逐周期生成（**不要**用步长乘法），`collectTickMarks` 收集并跳过粗刻度已占位置；三层阈值 88 / 46 / 14px。
- 投影：条目取 `stamp ≤ 当前时间点` 的最新版本，**排序按 `doc.entries` 顺序**（拖动排序就是改这个数组）；同一时间点重复写入是覆盖。`Revision.removed` 现在是「隐藏」标记，投影跳过它。
- 版面一次只显示一个板块：`state.activeSectionId` 为空时版面留空；侧栏「板块列表」是板块来源，**拖到 `.board` 松开才打开**（单击不再打开，Enter 可打开）。单板块铺满内容区：`.board` 去掉了左右/上内边距，`.section-card` 无边框/背景/圆角，`.section-card__sticky` 用不透明的深色底铺满宽度（避免吸顶缝里透出滚动文字）；板块备注（不随时间变化的内容）与条目在 `.section-card__body`（24px 左右留白）里滚动。板块头「跳转」打开 `#entry-jump` 浮层，点击条目滚动到 `#entry-<id>`，按住左侧 ⠿ 用 Pointer Events 拖动调 `reorderSectionEntries()`（只重排当前可见条目的槽位，隐藏条目保持原位）。条目顺序是档案级 `doc.entries` 数组顺序，不写进 revision/时间点。
- 侧栏只留「置顶标签」（超过 132px 滚动）与「板块列表」（搜索框 + 拖拽打开）；全部标签收进 `#tags-popover`（原生 Popover API，左上角对准「全部标签 ››」右上角、向右展开，宽度=侧栏，点外部或 Esc 自动关闭），空搜索时按 `Intl.Collator("zh-Hans-CN")` 拼音首字母排序，搜索为包含 + 子序列模糊匹配；浮层内点标签加入/移出筛选（多选为「与」，浮层不关），选中的置顶标签在侧栏高亮，不再额外显示「筛选：…」汇总；☆ 直接置顶。
- 存储：**只有 `.stararchive` 一种档案格式**，位置由用户在保存对话框里选（`state.docPath`）；新建档案 `docPath = null`，第一次保存才弹位置。应用数据目录 `%APPDATA%\com.starsky227.archive\recent.json` 只记最近打开路径。Rust 命令：`startup_path` / `list_recent` / `touch_recent` / `remove_recent` / `reveal_file` / `open_url` / `read_text_file` / `write_text_file` / `write_binary_file`（地图 PNG）/ `import_docx` / `export_docx`。Rust 命令参数在 JS 侧用 **camelCase**（`updatedAt` → `updated_at`），返回结构靠 `#[serde(rename_all = "camelCase")]`。
- 插件：`tauri-plugin-dialog`（capability 加 `dialog:default`）、`tauri-plugin-single-instance`（**必须第一个注册**）、`tauri-plugin-updater`（`updater:default`，配置见文末「自动更新」）。双击关联靠 `bundle.fileAssociations`，只有安装版生效。
- 界面：菜单栏在顶部（文件/编辑/视图/帮助）；时间轴在底部、播放头固定居中；拖动移动刻度、松手后吸附到最小单位，滚轮只缩放刻度（不改变当前时间）。
- 侧栏「置顶标签」= 已选未置顶标签（临时排最前）+ 真正置顶标签；每条右侧显示 ★/☆，普通点五角星不动作，Ctrl+点击标签或五角星切换置顶（避免误触）。
- 板块分**文字**（`kind` 缺省）和**地图**（`kind:"map"`）两种；名称/备注/标签在卡片上就地编辑。地图板块的底图存在 `Section.map.background`（不随时间线变化），底图导入/导出 PNG 都收在板块头 ⋮ 菜单；图片条目取 `Revision.images[0]`，位置 `Revision.mapPos`（0~1，默认中心），拖动松手在当前时间点 `saveRevision`。标签以 chip 展示（样式同「置顶标签」，末尾的「修改」chip 打开 `#section-tag-picker` 浮层：原生 Popover，搜索/勾选/回车新建，点外部或 Esc 关闭；已在板块上的标签置顶，移出后不重排，底栏「清理闲置标签」才真正删除）；顶栏「＋ 板块」打开 `#new-section-menu`，可选「新建空白板块」「新建地图板块」或「从 Word 导入为新板块」。
- 板块列表：搜索框 `#section-search` 按名称/标签即时过滤（`renderSidebarOnly`）；`projectSections` 按 `Section.updatedAt` 倒序，缺省 0 的旧存档稳定保持原顺序。文件夹功能已移除；存档里多余的 `folders`/`folderId` 字段解析时直接忽略，兼容旧的 v2/v3（桌面 `蛮荒纪年.stararchive` 已实测 17 个板块正常读回）。`state.collapsedFolders` 等文件夹状态已删除。板块/条目发生写入时 mutation 会更新所属板块的 `updatedAt`。
- 侧栏板块列表的选中与展示解耦：单击/空格只改 `state.selectedSectionId`（高亮），拖到某个分屏或 Enter 才改那个分屏的 `sectionId`；右键用自定义 `#section-context-menu`（打开板块 / 复制板块 / 删除板块），同时 `preventDefault` 掉 WebView2 原生菜单。`duplicateSection()` 深拷贝板块 + 全部条目/版本并换新 id，副本插在原板块后、复制后只选中不打开。
- 分屏：`state.panes`（每块 `sectionId` / `frozenCursor` / `scrollTop` / `scrollReset`）+ `state.paneLayout` 递归树（leaf / split）。`renderBoard()` 递归渲染 `.pane-split--row|column`，每块 `.pane` 内部 `.pane__scroll` 自己滚。右上角 `.pane__split-handle` 用 Pointer Events：拖左/下超过 26px 拆分，拖右/上合并（合并保留被拖动的那块并占满父区域，相邻分屏/子树关闭）；新分屏复制来源的板块/冻结时间/滚动位置。每个 split 额外渲染 `.pane-split__divider`：拖动改 `split.ratio`（15%~85%）并直接改两侧 flex，双击 1:1，方向键微调；拖动结束刷新富文本高度/待更新跳转。反向拖合并时给**即将关闭的相邻分屏**加 `.is-merge-target`，`.pane__merge-mask` 显示浅蓝遮罩和「即将关闭」；被拖动的分屏保留、不加遮罩。冻结分屏复用同一套 `sectionCard()` / `mapSectionCard()`（按 `frozenCursor` 投影），不再渲染静态只读卡，所以字体/行距/条目位置不跳；`❄ 时间点` 徽标是按钮，点开 `#frozen-time-popover` 里的迷你 `Timeline` 只改 `pane.frozenCursor`（小窗不重复显示时间，右上角 `− / ＋` 调 `zoom`，默认刻度上限 90px），主时间线和其它分屏不动。冻结分屏的编辑函数全部接收 `at = paneDisplayCursor(pane)`，草稿仍按 `(entryId, stamp)` 缓冲，保存时分别写回冻结时间点。侧栏 `.is-active` = 任一分屏已打开，`.is-active-pane` = 活动分屏。
- 地图板块：`sectionCard()` 按 `section.kind === "map"` 分流到 `mapSectionCard()`（冻结分屏也走同一可编辑卡）。底图用 `Section.map.background` 的 data URL；地图不再走 `.pane__scroll` 的上下滚动，`.pane__scroll--map` 改为 `overflow:hidden; display:flex`，地图卡 flex 填满分屏；`.map-viewport` 是裁剪窗口，`.map-world` 是底图原始像素尺寸的世界层，通过 `translate(x,y) scale(zoom)` 变换；标记绝对定位 `left/top = mapPos * 100%`，`map-marker` 的 `transform: translate(-50%,-50%)` 只包图片（标签 `position:absolute` 挂在下方），保证坐标是**图片中心**。视口状态 `{zoom,x,y,imageWidth,imageHeight}` 存在模块级 `mapViewStates`（key = paneId + sectionId），滚轮围绕鼠标缩放、放大后拖拽/WASD 平移、双击复位、ResizeObserver clamp；**最小缩放 = 复位大小**（`MAP_FIT_MARGIN=0.96` 的 fit），此时地图完整居中且不能移动，只有放大到超过视口方向后才能平移。标记 Pointer Events 拖动，松手 `saveRevision` 写当前分屏时间点（冻结分屏就是 `frozenCursor`）的 `images + mapPos`；单击打开 `#map-entry-dialog`。导出 PNG 在 canvas 上按底图原始像素重绘，标记宽 = 底图宽 × 8%；Tauri 用 `write_binary_file` 落盘。
- 标签池 `meta.tagPool`：所有见过的标签（含闲置）。`addSection`/`updateSection` 只往池里加、不删；`pruneIdleTags` 才清闲置并同步取消置顶；旧存档 `parseArchive` 会自动从 `pinnedTags` + 板块标签补齐。浮层列表用 `knownTags()`（池 ∪ 置顶 ∪ 板块标签），侧栏「全部标签」筛选仍用 `collectTags()`（只统计正在使用的）。
- 条目编辑是**草稿制**：`app.ts` 的 `state.drafts` 暂存改动（新建条目也先放草稿），每份草稿带 `stamp`、`body`、`spans` 和 `images`。每份草稿绑定开始编辑时的时间点：在 3 日改的内容拖到 1 日不会跟过去，1 日仍显示 1 日的版本；回到 3 日才重新看到它。草稿的脏判断同时比较 `title/body/spans/images`。`spans` 里可以有 `imageId` 零长度片段，图片资产仍由 `images` 保存；图片插入/删除时 app 要按 spans 里实际引用的 id 过滤 `images`，否则删掉的图会在重绘时复活。
- 条目状态：`addEntry()` 只在创建 stamp 写**一个可见 revision**；创建之前的节点没有 revision，投影视为「尚未出现」。`recoverableEntriesAt()` 会同时列出 `status: "hidden"`（当前被隐藏版本盖住）和 `status: "future"`（首次出现在更晚时间）的条目，条目卡片 ⋮ 和 (+条目 ▾) 的 `#entry-picker` 用它；`restoreEntryAt()` 在当前 stamp 写回可见版本（未来条目会用最早的可见内容），`deleteRevisionAt()` 只删一个 stamp（删空则移除条目），`deleteEntryForever()` 是带警示的全局删除。`removeEntryAt()` 仍是隐藏，会把隐藏当刻的 title/body 一起存进 `removed` revision，不再清空；投影跳过它。
- 保存是**当前档案**的：顶栏「保存」/ `Ctrl+S` / 文件→立即保存调用 `saveEverything()`，`commitAllDrafts()` 把每份草稿写回自己的 `stamp`，然后 `persist()` + `renderArchive()`；未命名档案先弹保存位置。写盘由 `saveChain` 串行化，`flush()` 在写盘期间文档被改/被替换时不更新 `savedSnapshot`。保存会重建一次版面刷新版本数，`renderView()` 按每块分屏的 `pane.scrollTop` 恢复滚动位置（`scrollReset` 用于刚打开板块时跳过旧位置）。`Ctrl+Shift+S` / 文件→另存为会换 `docPath`。
- 关闭窗口：有未保存改动时三选一「保存并关闭 / 不保存关闭 / 取消」；未命名档案选保存会先弹位置，取消则不关窗。确认框 `askChoice` 用 `#confirm-alt` 第三个按钮。
- 正文/板块备注是 `contenteditable`：Tab 插入一个真正的制表符（`.rich-editor { tab-size: 16 }`，当前 14px 字体下视觉约 4 个汉字宽；Word 导出仍写成真 tab）、Shift+Tab 反缩进；Enter/粘贴多行走 Range 直接插文本节点（配合 `white-space: pre-wrap`），末尾换行/空内容必须留 `<br data-sentinel="1">`（否则最后一行不显示、Backspace 吃前一个字、保存多空行），文本不再以换行结尾时移除占位并清理浏览器补的尾部无标记 `<br>`；单行文本仍走 `execCommand("insertText")` 保留原生撤销；`Ctrl+B/I/U` 加粗/斜体/下划线，`Ctrl+Shift+X` 删除线。正文可用 `spans[].imageId` 内联图片，编辑器 `images` 提供资产、双击 `onImageClick` 打开预览，缺位置的旧图补到正文末尾；图片按住 Pointer Events 拖动（`beginImageDrag` 把同一个 DOM img 插到 `document.caretRangeFromPoint` 得到的新范围，再序列化），悬停在图片上按左右半边决定插前/插后；右键「插入图片…」走 `onPickImages` 回调，`Ctrl+V` 走 `onPasteImages`（从 `clipboardData.items/files` 里挑 `image/*` 文件，应用层用 `imageAssetFromFile()` 解码后 `insertImages()`）；不要再在条目底部放独立的 `＋ 图片` 按钮。单行输入框的 Tab 仍是切换焦点。全局快捷键用 `target.isContentEditable` 跳过输入状态，否则 `End`/方向键会误触时间轴。
- Word：`docx-rs`（2026-12-21 起启用默认 `image` 特性，可读取 JPEG/PNG/GIF/BMP/TIFF 等嵌入图片并生成 PNG 预览）在 `src-tauri/src/docx.rs`。导入只认 Heading 1（`Paragraph.property.style` 的 `Heading1`/标题 1/1，或段落 `outline_lvl == 0`）；首个标题前文字返回 `preface`，前端写入板块备注；正文里的图片返回 `entries[].images`（UTF-16 偏移 + `mediaId`，图片数据在顶层 `media`），前端把 data URL 缩成 WebP 并生成 `imageId` span；首个标题前的图片放在 `prefaceImages`，板块备注没有图片容器，前端提示跳过。表格/列表编号/行内格式仍忽略，环绕图片也按行内处理。导出用 `Normal` + `Heading1` 样式，等线 11pt / 14pt 粗体、行距 1.158、A4 边距 72/90pt；**正文段落段前/段后为 0**，标题保留段前 240；正文保留粗体/斜体/下划线/删除线（前端传 `runs`，Rust 按 `\n`/`\t` 拆段）；图片在前端转成 PNG data URL 放进 `DocxRun.image`，Rust 用 `Pic::new_with_dimensions` 写成 inline 图片，并将其限制在正文宽度内；空标题写「（空标题）」。地图图片和板块备注图片不导出。
- Word 匹配导入：板块 ⋮「用 Word 匹配导入…」选完 Word 后弹 `#match-dialog`。左侧是当前时间点投影出的已有条目，右侧是 Heading 1；`autoMatchTitles()` 先精确（NFKC + 合并空白 + 小写）再相似（字符二元组 Dice，包含关系 0.9，阈值 0.72），只做 1:1，歧义留给用户手动点击配对；两侧底部「＋ 空条目」加槽位（左=新建条目，右=保持不变）。应用时 `applyMatchedImport()`：已有条目 `saveRevision`（entry id 不变），新槽位 `addEntry`，**从不 `removeEntryAt`**；未连接条目保持原样。导入前备份 `<存档路径>.bak`；没有 Heading 1 时只更新备注。
- 清除板块当前关键帧：`clearSectionKeyframes()` 找出该板块所有在 `state.cursor` 有 revision 的条目（含隐藏条目），逐个 `deleteRevisionAt()`；删空修订的条目会被移除；受影响条目在当前 stamp 的草稿一并丢弃，避免保存时又把关键帧写回来；操作前确认并显示条数/单版本条数。
- 取舍：板块的名称与标签不参与时间旅行，只有条目有版本链（有意为之）。

## 坑

- **WebView2 起不来**：exe 放在工作区目录内启动会报 `HRESULT 0x800700AA`（事件日志 `0xc0000409`）。工作区带 DSH 的低完整性标签和能力 ACE，换个目录就正常，所以编译产物必须放工作区外。`icacls /setintegritylevel` 在受限令牌下改不动标签。
- **不要用 `Start-Process` 起 GUI 做验证**：命令会挂住。要抓 panic 就用 `-RedirectStandardError <文件>`（文件重定向，不是管道）。
- release 的 `strip + panic=abort` 让崩溃只剩 `0xc0000409`，没有堆栈；要看堆栈编 `--debug`。
- **关闭按钮没反应**（2026-11-18 修）：`getCurrentWindow().close()` / `destroy()` 需要显式权限，`core:window:default` **不含** `allow-close`，所以 `core:default` 下调用会静默失败；而关闭流程是「先 `preventDefault()` 再 await 确认/落盘」，任何一步挂住就等于点 X 无响应。现在的做法：capability 加 `core:window:allow-close` + `allow-destroy`；确认框单例化（新请求把旧请求以 `cancel` 收场，否则 `showModal()` 抛 `InvalidStateError` 让 await 永久挂起）；关窗统一走 `preventDefault()` → 有草稿时三选一 → 落盘（最多等 1.5s）→ `destroy()`。
- **WebView2 原生 popover 里的 HTML5 拖拽会显示禁止符号**（2026-11-23）：`draggable` + `dragstart/dragover` 在 `#entry-jump` 这种 popover 内会让光标变成 no-drop，条目拖不动。改用 Pointer Events：在 ⠿ 上 `pointerdown`，窗口级 `pointermove/pointerup` + `dragAfterElement()` 几何排序，松手再提交顺序；不要依赖 `dataTransfer`。侧栏板块拖拽不在 popover 里，用 HTML5 DnD，但 Tauri 默认接管 WebView2 拖放，`tauri.conf.json` 窗口必须设 `dragDropEnabled: false`，并全局兜底拦文件拖入。
- **靠近板块末尾输入时版面突然上跳**（2026-11-23）：不能写成 `height:auto` → 读 `scrollHeight` → 设高度。接近底部时输入框会瞬间塌回最小高度，内容总高度变小，浏览器把 `board.scrollTop` 夹到新的最大值（视窗上移）；再展开时 `scrollTop` 不会回来。现在只增不减：`const next = el.scrollHeight; if (next > el.clientHeight) el.style.height = next + "px"`；缩短留到下次重建编辑区。
- 验证关闭：`Start-Process` 起程序后 `taskkill /PID <pid>`（**不带 `/F`**）等价于点右上角 X，6 秒内进程消失即正常。
- `node --test` 在沙箱里 `spawn EPERM`，直接 `node src/domain/time.test.ts` 跑；`npm run test` 同样会失败，逐个文件跑即可。tsc 检查测试需 `@types/node` 与 tsconfig 的 `"types": ["node"]`。
- **重新链接 release exe 偶发 `failed to remove file ... os error 5`**（2026-11-25）：旧 exe 被临时占用（杀毒/索引）。先删掉 `%LOCALAPPDATA%\StarryArchive\target\release\starry-archive.exe` 再 build，即可继续增量编译。
- **PowerShell 5.1 的 `Get-Content -Raw` 字符串带 ETS 属性**（`PSPath`/`PSDrive`/`Length`…），直接 `ConvertTo-Json` 会把它序列化成 `{ "value": ... }` 对象，payload 能从 2 KB 膨胀到 4 MB，GitHub 直接 422。取干净字符串用 `[IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)`，或 `[string]` 强转。
- **contenteditable 替换 textarea 时**（2026-11-26）：`change` 事件不再触发，草稿“改回原样”要靠 `input` + `blur`；全局键盘的 `typing` 判断必须加 `target.isContentEditable`，否则 `End` / 方向键会去动时间轴；换行/多行粘贴用 `Range` 直接插文本节点（配合 `white-space: pre-wrap`），不要依赖 `execCommand('insertText', '\n')` 生成的 `<div>/<br>`，否则序列化时空行数会算错。
- **末尾换行占位**（2026-12-15）：只插 `\n` 文本不补 `<br data-sentinel="1">` 会导致第一次 Enter 看不见、第二次才换一行、Backspace 删前字、保存多空行；补占位后一次 Enter 就可见，Backspace 正常删换行。浏览器在删除末行字符后可能额外补一个尾部无标记 `<br>`，归一化时要清掉，否则 `getValue()` 会多一条换行。占位只在空内容/文本以 `\n` 结尾时保留，正常文本不加。
- **行内图片位置**（2026-12-15）：`TextSpan.imageId` 是零长度原子图片，`Revision.images` 仍存资产；`normalizeSpans` 必须保留 imageId 并像 tag 一样切开格式区间，`serialize.ts` 的 `toSpans` 也要读 imageId。老存档没有 imageId 时，编辑器把图补到正文末尾；不要只在 block gallery 里显示，否则删图后重绘会复活（app 的 onChange 按 spans 引用的 id 过滤 images）。**图片拖拽**用 Pointer Events 移动同一个 DOM img，而不是改 spans 数组；序列化按 DOM 顺序重新生成零宽 span，这样同一资产在多处/同一 offset 时也不会移错。单击图片不再预览，只有双击才打开 `#image-preview-dialog`。
- **图片预览视口**（2026-12-21）：`#image-preview-viewport` 复用地图那套 `translate(x,y) scale(zoom)` 数学，但状态只放模块级 `imagePreviewView`，不写存档；最小缩放 = fit，滚轮围绕鼠标缩放、拖动平移、双击复位；标题栏 `#image-preview-caption` 和关闭按钮同排。dialog 的 `close` 事件要清空 view/pan。
- **行内引用的点击语义**：单击只放光标，`Ctrl+点击` 才跳转；双击 `.ref` 选中整段显示文字，直接输入就是改名。不要把单击改成跳转，否则没法在链接旁边正常编辑。
- **行内标签是零长度标记**：`TextSpan.start === end`，chip 的文字是 DOM 里的真实文本，但序列化时必须跳过 `.inline-tag` 的子节点；不能把标签文字写进 `body`，否则时间状态变化会改动正文/历史。标签会把所在格式/链接片段按位置拆开；`normalizeSpans` 在标签位置阻止格式片段合并，否则渲染顺序会错。编辑器选区偏移用 `countTextOutsideTags()` / `pointAtOffset` 跳过 chip 文字，否则链接插入/右键恢复选区会偏。
- **标签状态是派生值**：`tagAt` 是插入时的游标，`temporary` 当前游标严格晚于它才显示待更新；`pending` 一直待更新；不要在存档里存状态。标签只能插条目正文，不能插板块备注、引用或已有标签里。复制时 `handleCopy` 把标签替换成当前文字写纯文本。
- **断链不自动清理**：删除板块不会删掉其它正文里指向它的 `sectionId`，渲染后 `.ref--broken` 标红；右键可重新指定目标或解除。Word 导出永远只取链接显示文字。
- **存档 v4 与旧版不兼容**（2026-12-13）：`serializeArchive` 写 `version: 4`，含图片 data URL 和地图字段；0.3.0 及更早会把 v4 当成无效存档。读档接受 v2/v3/v4 并升级；不要退回 v3，否则地图/图片会被旧程序丢掉。
- **图片直接内嵌 JSON**（2026-12-13）：导入时统一用 canvas 缩到长边 2000px（底图 4096px）并编码 WebP；不存文件路径，所以 `.stararchive` 还是单文件，但大图会明显变大。`ImageAsset.data` 必须以 `data:image/` 开头，`parseArchive` 会丢弃坏图片而不是拒绝整份存档。
- **图片/位置随新关键帧继承**（2026-12-13）：`saveRevision` 的 `input.images === undefined` 表示“沿用这个时间点可见的上一版图片”，`[]` 才是清空；Word 匹配导入和在更晚时间点改文字都靠这个规则，不要把 undefined 当成空数组。
- **Word 图片导入**（2026-12-21）：必须启用 `docx-rs` 的 `image` 特性，否则 JPEG 等非 PNG 图片根本不会进入 `docx.images`（旧代码 `has_images` 看 `docx.media` 也永远是空的）。读取图片数据用 `docx.images` 的 `(rid, path, original, pngPreview)`；优先返回 PNG 预览 data URL，前端用 `imageAssetFromDataUrl()` 转 WebP。正文偏移按 UTF-16 码元计算（Rust 侧 `encode_utf16().count()`），和 JS `TextSpan` 对齐；图片按段落顺序记录，段落首尾空行裁剪不能把仅有图片的段落裁掉。`media` 顶层去重，entries 用 `{offset, mediaId}` 的零宽位置。导出时前端先把 WebP 转成 PNG data URL（`imagePngDataUrl`），Rust `Pic::new_with_dimensions` 只支持 PNG；`DocxRun.image` 是图片 run，`textRuns()` 要把图片插在对应文本偏移处。需要缩放尺寸时用正文宽度 554px 上限，不要直接用 2000px 原图宽度。
- **表头/首个标题前的图片不导出/不导入**：板块备注模型没有 `noteImages`，所以 Word `prefaceImages` 只能提示跳过；不要把前言图片硬塞进条目或正文，否则会改变文档结构。表格里的图片也随表格一起忽略。
- **地图标记坐标是图片中心**（2026-12-13）：`.map-marker` 的 box 只包含图片，标题标签用 absolute 放在下方；如果把标签算进 transform，坐标会偏。拖动写入的 `mapPos` 是 0~1 归一化值，导出 PNG 用同一比例（标记宽 = 底图宽 × 8%）。
- **地图视口用世界层 transform**（2026-12-13）：`.map-viewport` 固定裁剪，`.map-world` 按底图像素尺寸变换；不要把缩放直接写到底图 `width` 上，否则标记坐标和拖拽换算会乱。状态按 `paneId::sectionId` 存 `mapViewStates`，只活在本次运行；滚轮围绕鼠标缩放、放大后拖拽/WASD 平移、双击复位，`clampMapView` 把最小缩放抬到 fit，并让比视口小的方向固定居中（防止缩到比复位还小时只剩空边/乱移动）。地图分屏必须加 `.pane__scroll--map` 关掉常规上下滚动，否则滚轮会同时滚页面。
- **地图导出 PNG**（2026-12-13）：用 canvas 按底图原始像素重画，不能直接 `drawImage` DOM 截图（会带面板/缩放）。Tauri 通过 `write_binary_file(path, Vec<u8>)` 落盘；JS 侧 `Array.from(Uint8Array)`。文件名用 `safeFileName(section.name) + 时间点`。
- **CDP 测文件选择器要开 userGesture**（2026-12-13）：`Page.setInterceptFileChooserDialog({enabled:true})` + `Page.fileChooserOpened` → `DOM.setFileInputFiles`；触发按钮的 `Runtime.evaluate` 必须带 `userGesture: true`，否则第一次之后 `input.click()` 不再产生 chooser 事件，输入框会挂住。
- **UI 可以用 WebView2 远程调试自动验证**（2026-12-12）：启动前设 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333`，Node 连 `http://127.0.0.1:9333/json` 的 WebSocket，用 `Runtime.evaluate` + `Input.dispatchMouseEvent` 就能点击/拖拽/截图。分屏、冻结、地图、图片插入、地图 PNG 导出都用这个方法实测过。注意 Vite 会在改 `src/` 后整页 reload 并清空状态，先改完代码再跑验证。
- **未命名档案不落盘**（2026-12-11）：`docPath === null` 时 `persist()` 必须直接返回、`flush()` 返回 `false`，否则会往空路径写；脏判断不能只看草稿（`hasUnsavedDrafts()`），还要比较 `serializeArchive(doc)` 与 `savedSnapshot`，否则新建档案只改板块/标签就会被当成「没有改动」。关闭流程里 `saveEverything()` 返回 `false`（取消选位置/写盘失败）必须中止关窗。
- **Rust 构建在工作区沙箱里会失败**（2026-12-11）：`cargo check` / `npm run app:build` 要写 `%LOCALAPPDATA%\StarryArchive\target`，workspace-write 下报 `failed to open ... .cargo-build-lock: os error 5`；用 `danger-full-access` 跑（`npm.cmd run app:build -- --no-bundle`）。
- **最近打开列表只记路径**（2026-12-11）：`recent.json` 里路径按 `path_key()`（斜杠统一、去尾、转小写）去重；文件缺失时保留条目并返回 `exists: false`，让用户「定位」或手动移除，不要自动清理。`touch_recent` 只在打开/保存时调用，别放进 250ms 自动落盘里，否则 `openedAt` 会随打字乱跳。
- **检查更新走公开 GitHub API**（2026-12-11）：在旧版/浏览器预览里仍用 `fetch("https://api.github.com/repos/Starsky227/starry-archive/releases/latest")` 作为兜底；0.4.3+ 的桌面版优先使用 `@tauri-apps/plugin-updater` 读取 `releases/latest/download/latest.json`。前端不能放 token；请求用 `cache: "no-store"`，403 当成限流/网络失败提示。打开链接用 `rundll32 url.dll,FileProtocolHandler`，不要拼 `cmd /C start`（URL 里的 `&` 会被当成命令分隔符）。
- **参考存档回归测试**（2026-12-11）：`$env:STARRY_REFERENCE_ARCHIVE="<path>"` 后跑 `node src/domain/archive.test.ts`，会额外执行「参考存档读出并往返」；不设环境变量时自动跳过。桌面版 `蛮荒纪年.stararchive` 用它验证过 17 个板块 / 88 个条目。
- **Word 匹配导入不要退回「删了重建」**（2026-12-11）：已有条目必须用 `saveRevision` 在同一个 entry id 上写当前时间点的新版本，否则版本链断开；左侧只取当前时间点投影（不取全部历史条目），未连接的条目和 Word 条目都原样保留。自动匹配歧义（同名、标题只差一个字、数量不等）不要猜，交给手动配对和「＋ 空条目」。
- **冻结分屏可编辑，但必须显式传 `at`**（2026-12-15）：冻结不再用静态只读卡；`sectionCard()` / `entryCard()` / `entryMenu` / `entryPicker` / `sectionMenu` / `mapEntry` / 匹配导入等都从 `paneDisplayCursor(pane)` 取时间点，不能在这些编辑路径里读全局 `state.cursor`，否则编辑会写到主时间线。冻结徽标 `#frozen-time-popover` 的迷你 Timeline 只改 `pane.frozenCursor`，渲染后弹窗保持打开，`renderView()` 不要关闭它（只在 pane 消失/解冻时关）；小窗默认刻度用 `Timeline.reset` 的 `maxPx` 参数压到 90px，避免沿用底部时间轴的 200px 导致小窗只看到一两格。取消冻结后草稿仍按各自 stamp 保留。
- **分屏的 DOM id 必须带 pane 前缀**（2026-12-12）：同一板块可以同时开在两个分屏，`section-<id>` / `entry-<id>` 会撞；现在用 `section-<pane>-<section>`、`entry-<pane>-<entry>`，查找也限定在对应 `.pane` 内。滚动的 `scrollReset` 用来防止 `capturePaneScrolls()` 把刚打开的板块又恢复成旧滚动位置。
- **分屏边界与合并遮罩**（2026-12-13）：`.pane-split__divider` 是绝对定位的 8px 热区，z-index 8 低于右上角拆分三角（z-index 9），所以边界顶部 22px 归三角、其余部分归比例拖动。拖动时直接改 `split.ratio` 和两侧 inline flex，不整页重绘；松手再 `refreshRichEditors()` 重算宽度变化后的编辑器高度。合并遮罩 `.pane__merge-mask` 只加在**即将关闭的相邻分屏**上（合并保留被拖动的那块）；不要加到保留下来的拖动分屏上，否则会误导。

- **调 GitHub API 用 `curl.exe` 比 `Invoke-RestMethod` 稳**（2026-11-25）：`--data-binary '@payload.json'` 原样发 UTF-8 字节，不受 PS 5.1 的 JSON/编码怪癖影响；payload 文件用 `[IO.File]::WriteAllText(..., UTF8Encoding($false))` 写（不要 BOM）。
- 发布的临时脚本放 `.tmp/`（已在 `.gitignore`），PowerShell 5.1 按 ANSI 读 `.ps1`，脚本里**不要出现中文**，否则可能吞掉引号导致解析失败。

- 工作区根目录曾被 ACL 挡住（缺 `WRITE_OWNER`），用 skill `diagnose-windows-sandbox-acl` 修好；回滚脚本在 `E:\K_K\dsh-acl-recovery`。

## 项目

- 需求见 `星空档案馆软件规划.txt`；对外版本是 **0.4.4**（图片拖拽/预览、Word 行内图片、板块右键删除；存档 v4），0.4.0 未单独发布。0.3.0 是 2026-12-12 的旧发布包，0.3.0 起不再读写库内 `archives\*.json`。
- **0.3.0 已于 2026-12-12 发布**：<https://github.com/Starsky227/starry-archive/releases/tag/v0.3.0>；资产 `StarryArchive_0.3.0_x64-setup.exe` + `StarryArchive-0.3.0-portable.exe`，tag `v0.3.0` 指向提交 `9644d90`。发布用 GitHub REST API 创建 release 后，用 `uploads.github.com/.../assets?name=...` 上传资产。
- **0.4.1 已于 2026-12-15 发布**：<https://github.com/Starsky227/starry-archive/releases/tag/v0.4.1>；资产 `StarryArchive_0.4.1_x64-setup.exe` + `StarryArchive-0.4.1-portable.exe`，tag `v0.4.1` 指向提交 `9189522`（0.4.0 未单独发布）。
- **0.4.2 已于 2026-12-16 发布**：<https://github.com/Starsky227/starry-archive/releases/tag/v0.4.2>；资产 `StarryArchive_0.4.2_x64-setup.exe` + `StarryArchive-0.4.2-portable.exe`，tag `v0.4.2` 指向提交 `9fd10ed`。
- **0.4.3 已于 2026-12-20 发布**：<https://github.com/Starsky227/starry-archive/releases/tag/v0.4.3>；资产 `StarryArchive_0.4.3_x64-setup.exe` + `.exe.sig` + `StarryArchive-0.4.3-portable.exe` + `latest.json`，tag `v0.4.3` 指向提交 `52e0012`。本机已安装 0.4.3 实测检查更新会读取 `latest.json` 并提示「已是最新版本（0.4.3）」。
- **0.4.4 已于 2026-12-21 发布**：<https://github.com/Starsky227/starry-archive/releases/tag/v0.4.4>；资产 `StarryArchive_0.4.4_x64-setup.exe` + `.exe.sig` + `StarryArchive-0.4.4-portable.exe` + `latest.json`，tag `v0.4.4` 指向提交 `8f66f54`。**已完整验证自动更新**：在已安装的 0.4.3 里点「检查更新 → 立刻更新软件」，下载/验签后自动重启并变为 0.4.4；再次检查提示「已是最新版本（0.4.4）」。
- 版本号写在四处，必须一起改：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`、`src/update.ts` 的 `APP_VERSION`；关于框和检查更新都读 `APP_VERSION`。
- 待办与已知限制见 `TODO.md`，发布记录见 `CHANGELOG.md`（都跟代码一起进 Git）。
- 远程：`https://github.com/Starsky227/starry-archive`（**公开仓库**，`main` 跟踪 `origin/main`）；账号 `Starsky227`，发布写操作仍走 Git Credential Manager 的 token（已存 Windows 凭据管理器）。公开只读的 GitHub API / Release 不需要 token。
- 本机安装版在 `%LOCALAPPDATA%\StarryArchive\starry-archive.exe`，`.stararchive` 双击关联指向它；**0.1.0 读不了 v3**，双击报「无效存档」先看安装版版本。安装包 `StarryArchive_0.4.4_x64-setup.exe /S` 可静默覆盖安装。
- 下一步候选：地图进阶（区域/图层/时间点探索状态）、全文搜索、撤销/重做、Word 列表编号文本化、Word 导入还原行内格式、表格。

## 文档

- 模块说明按目录放：`src/README.md`（外壳层）、`src/domain/README.md`、`src/ui/README.md`、`src-tauri/README.md`、`scripts/README.md`。
- 模块 README 的约定：**只写当前功能 + 待办，不写改动历史**；历史统一放根目录 `CHANGELOG.md`，长期计划放 `TODO.md`。
- 根 `README.md` 面向使用者（功能、存档位置、安装/开发命令），模块 README 面向改代码的人（实现、接口、坑）。

## 发布

- 机器上没有 `gh` CLI，发布走 GitHub REST API：
  - 令牌从凭据管理器取：`"protocol=https`nhost=github.com`n`n" | git credential fill`（需要 `danger-full-access`，沙箱里 `git credential` 会因命名管道被禁而失败）。
  - 取到的密码是 `gho_` 开头的 OAuth token，`Authorization: Bearer <token>` 调 `api.github.com` 即可。
  - 建 release 用 `POST /repos/<owner>/<repo>/releases`（`tag_name` 用当前版本，如 `v0.3.0`；仓库没有 tag 时会从 `target_commitish` 建）。
  - 传资产用 `POST https://uploads.github.com/repos/<owner>/<repo>/releases/<id>/assets?name=<文件名>`，`Content-Type: application/octet-stream` + `-InFile`。
- 发布产物（都在 `%LOCALAPPDATA%\StarryArchive\target\release\`）：
  - `starry-archive.exe` 便携版
  - `bundle\nsis\StarryArchive_<版本>_x64-setup.exe` 安装包（注册 `.stararchive` 关联）
- 不把 exe/安装包提交进 Git，只作为 release 资产上传。
- **应用内自动更新**（2026-12-20）：Rust 注册 `tauri_plugin_updater::Builder::new().build()`；权限需要 `updater:default`；`Cargo.toml` 加 `tauri-plugin-updater = "2"`，JS 包 `@tauri-apps/plugin-updater`。公钥已写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，私钥在仓库外：`%USERPROFILE%\.tauri\starry-archive.key`（**不要提交、不要丢；丢了现有用户无法再自动更新**）。本机私钥无密码。
- 自动更新构建：`$env:TAURI_SIGNING_PRIVATE_KEY="$env:USERPROFILE\.tauri\starry-archive.key"`，再 `node scripts/tauri.mjs build --bundles nsis`；本机 Tauri 2.12 的 `createUpdaterArtifacts: true` 会直接给 NSIS 安装包签名，生成 `bundle\nsis\StarryArchive_<版本>_x64-setup.exe.sig`（不是旧文档里的 `.nsis.zip`）。
- 发布 `latest.json`：`version`=新版本、`notes`、`pub_date`（RFC3339）、`platforms["windows-x86_64"] = { signature: <安装包 .exe.sig 文件内容>, url: <GitHub release 里 NSIS 安装包的下载地址> }`。上传到 GitHub release，和 installer/portable/sig 一起；应用端点是 `https://github.com/Starsky227/starry-archive/releases/latest/download/latest.json`，所以新版本必须带 `latest.json` 才能被更新器发现。
- **Git HTTPS 不可用时的备选发布路径**（2026-12-21）：`github.com:443` 若连不上（Git push 报 `Recv failure`/连接超时）而 `api.github.com` 可用，可用 GitHub Git Data API：上传 changed blobs → 用 `base_tree` 创建 tree（校验 tree SHA 与本地一致）→ 创建 commit → `PATCH /git/refs/heads/main` 并创建 tag；GitHub 会把 author/committer 时区规范化为 `+0000`，得到的 commit SHA 可能不同，本地需用重建的 commit 对象和 `git update-ref` 对齐。`ssh.github.com:443` 通常仍通，临时 deploy key 也可作为备选。release/上传资产仍走 REST API。
- 更新器默认用 Windows NSIS 的 passive 安装模式并自动重启；`downloadAndInstall({restartAfterInstall:true})` 后应用退出，不需要再调 process 插件 relaunch。0.4.2 及更早版本没有更新器，必须手动安装一次 0.4.3。

