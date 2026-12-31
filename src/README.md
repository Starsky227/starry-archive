# src —— 前端外壳层

除时间轴组件（`src/ui/`）和领域层（`src/domain/`）之外的全部前端代码：页面结构、主控逻辑、状态、渲染、对话框/浮层、草稿与保存、存储桥、Word 桥。

技术栈是 **Vite 8 + 原生 TypeScript，无框架**：所有界面都是 `document.createElement` 手写，DOM 结构声明在根目录的 `index.html`。

> 本 README 只描述模块当前的功能与待办，不记录改动历史。

## 文件分工

| 文件 | 职责 |
| --- | --- |
| `main.ts` | 唯一入口，只有一行 `import "./app.ts"` |
| `app.ts` | 主控：状态、渲染、事件、草稿、保存、对话框、浮层、Word 流程 |
| `editor/rich-text.ts` | 富文本编辑端：`contenteditable`、行内格式（粗体/斜体/下划线/删除线）↔ `TextSpan`、板块行内链接/状态标签/固定值/公式标记渲染、浮动格式工具栏 |
| `storage.ts` | 存取桥：`.stararchive` 文件 / 最近打开列表（`recent.json`，含 `clearMissingRecentArchives`）/ 打开外部链接 / 浏览器预览降级 |
| `update.ts` | 检查更新：`APP_VERSION`、`releaseTagUrl`、GitHub 最新 release 的 `fetch`、版本比较 |
| `docx.ts` | Word 桥：`import_docx` / `export_docx` 两个 `invoke` 的类型化包装 |
| `styles.css` | 全部样式（菜单、版面、卡片、浮层、富文本、时间轴） |
| `../index.html` | 菜单栏、两个屏幕、12 个 `<dialog>`、7 个原生 `popover`，以及格式工具栏、右键菜单、板块预览 |

依赖方向是单向的：

```
index.html ──► main.ts ──► app.ts ──► domain/ · editor/ · ui/ · storage.ts · docx.ts · update.ts
                                  └──► Tauri 插件（dialog / event / window）
```

`app.ts` 不直接 `import { invoke }`，后端调用全部经过 `storage.ts` 与 `docx.ts`；浏览器预览没有文件系统，最近列表为空、保存/打开/Word 都由 `isTauri` 拦住并提示改用桌面版（新建档案仍可在内存里编辑，用于调界面）。

## app.ts 的职责边界

1. **启动与屏幕切换**：`boot()` → 绑事件、装菜单、加载最近打开列表、打开启动参数里的存档；`setScreen("picker" | "archive")` 只切两个 `<section>` 的 `hidden`，并刷新菜单可用性。
2. **菜单栏**：自实现下拉（`hidden` 属性 + 点外部/`Esc` 关闭），`data-action` → `runAction()`；档案库屏幕禁用「编辑/视图/存档相关」动作。
3. **档案库（最近打开）**：卡片列表（点击/回车打开、📂 在文件夹中显示、✕ 只移除记录、缺失文件「定位」）、打开存档、检查更新、新建档案对话框，以及顶栏「清理已删除 (N)」按钮（调用 `clear_missing_recent`，一键移除所有失效记录）；窗口获得焦点时如果仍在档案库会调用 `refreshPicker()` 刷新失效状态。
4. **文档生命周期**：`openDocument(doc, docPath)` 统一重置状态并挂时间轴（`docPath = null` 表示未命名、还没选保存位置）；`backToPicker()` 统一收尾；打开对话框、启动参数、单实例 `open-file` 三个入口。
5. **版面渲染**：`renderArchive()` / `renderView()` 及其子过程（见下）。
6. **时间轴联动**：构造 `Timeline`，`onCursor` 回调里只做 `state.cursor = stamp; renderView()`；反向操作（跳转/缩放/适配/步进）调 `Timeline` 的方法。
7. **草稿与保存**：见「草稿模型」和「落盘调度」。
8. **对话框与浮层**：对话框用 `showModal()` / `close()`（新建档案、历法设置、历法删除确认、省略时间段、确认、引用/放置物件、Word 匹配、地图图片、板块头像、图片预览、关于等）；侧栏/标签浮层用「状态对象 + 手算定位 + 列表重绘」；另外有文本右键菜单 `#context-menu`、板块右键菜单 `#section-context-menu`、地图右键菜单 `#map-context-menu`、板块物件菜单 `#map-marker-menu`、时间轴右键菜单 `#timeline-context-menu`、格式工具条 `#format-toolbar`、插入标签浮窗 `#tag-picker`、板块预览 `#link-preview` 和离屏跳转 `#pending-jump`。
9. **富文本编辑**：条目正文、条目标题（单行、无额外格式、无图片）与板块备注使用 `editor/rich-text.ts`；每次输入把 DOM 序列化成 `{ text, spans }`，再交给草稿或 `updateSection`。标题使用 `titleSpans` 单独存行内引用/标记，不写进 `title` 文本。格式工具栏是全局单例，按选区显示；标题编辑器 `allowFormatting:false` 所以工具条不显示、格式快捷键被拦截。行内引用由 `app.ts` 做事件委托：右键 `[引用]` 打开板块选择器（选中文字会预填搜索；标签按使用板块数降序、同次数按字母排序），`Ctrl+点击` 跳转，双击选中链接文字改名，悬停显示整个板块内容并可图钉固定；预览里的「打开板块」可拖到任意分屏。行内图片按住可拖到正文其他位置（同一 DOM img 移动后重新序列化），双击打开预览；预览视口支持滚轮缩放、拖动平移、双击复位。
10. **行内标签**：右键正文或标题 → `插入标记` → `状态标记…` 打开小浮窗，可选「临时」或「待更新」；临时标签在游标晚于写入时间点时自动变待更新。`app.ts` 在侧栏板块行和板块内跳转列表上加橙色圆点，并在当前板块有看不到的待更新标签时显示顶部/底部快速跳转按钮。
11. **行内固定值/公式标记**：右键正文或标题 → `插入标记` → `标记…`；双击 chip 打开 `#marker-editor`，数据名可选，单一 `#marker-content` 输入框以 `=` 开头即为公式，否则为固定值；公式时显示范围选择。计算值由 `domain/formula.ts` 按当前分屏时间点求值；数据名输入用当前板块已有名称做模糊补全。编辑公式时单击其他标记插入 `@ID`；缺失引用会在输入框下方红字列出并把输入框标红。右键标记可复制标记/引用 ID/删除；格式不合规时弹 `#confirm-dialog` 的「返回修改 / 暂不修改」，后者让标记带感叹号并传播错误。浮窗右上角 `✕` 是不校验直接取消，标题栏可拖动；新建标记插入失败时也会关闭并 toast，避免浮窗退不出去。所有行内标记在 `TextSpan.marker` 里（标题里是 `Revision.titleSpans`），不写进 `body/title` 文本；`onChange` 把改动写回草稿，提交后只调用 `refreshMarkerChipDisplays()` 就地更新并恢复光标，不整页重建。状态/行内标记可以和引用或其他标记紧邻，插入点由 `normalizeInlineInsertionRange()` 归一到原子外侧，真正落在引用文字中间就插到引用后面。公式说明放在「帮助 → 公式用法…」弹窗 `#formula-dialog`，由 `renderFormulaHelpList()` 按模糊搜索显示。
11. **Word 导入导出**：选文件 → 解析（图片 data URL 在应用层转成 WebP）→ （已有条目时）标题匹配窗口 → 确认 → 备份 → 按连接写新关键帧/新条目（或反向导出；导出前把图片转 PNG 放进 `DocxRun.image`）。
12. **落盘调度与关窗**：`persist()`（250ms 防抖）/ `flush()` / 未命名档案的首次保存 / `onCloseRequested` 三选一。
13. **检查更新**：`checkForUpdates()` 在 Tauri 里优先用 `@tauri-apps/plugin-updater` 读取 `latest.json`，发现新版本时用 `askChoice()` 给出「立刻更新软件 / 前往发布页手动下载 / 稍后」；选择立即更新会调用 `downloadAndInstall({restartAfterInstall:true})` 并显示下载进度，失败或浏览器预览时回退到 GitHub release API 的手动下载路径。入口是档案库顶栏按钮 `#btn-check-update`。

## 状态模型

`state` 是全局唯一真相；文档本身不可变，任何改写都是 `state.doc = <mutations 纯函数返回值>`。

| 字段 | 含义 |
| --- | --- |
| `recent` | 最近打开列表摘要（只由 `refreshPicker()` 写；含 `exists` 实时判断，缺失记录由后端按 `missingSince` 保留 7 天） |
| `doc` | 当前 `ArchiveDoc`，`null` 表示没打开档案 |
| `docPath` | 当前 `.stararchive` 的完整路径；`null` 表示新建后还没选保存位置 |
| `savedSnapshot` | 上次打开/保存时的 `serializeArchive(doc)`，用来判断未命名档案有没有改动 |
| `cursor` | 全局时间点；打开档案时停在最新关键帧（设置了开始/自定义历法的空档案停在开始时间，否则年月日档案无关键帧停在今天） |
| `panes` | 分屏数组：`{ id, sectionId, frozen, frozenCursor, scrollTop, scrollReset }` |
| `paneLayout` | 递归分屏树：`leaf` 或带方向/比例的 `split` |
| `activePaneId` | 当前活动分屏；新建板块、Ctrl+N 等操作落在这里 |
| `selectedSectionId` | 侧栏选中的板块，只负责高亮和右键目标，和任何分屏展示的板块都独立 |
| `tagFilter` | 选中的标签（多选为「与」） |

| `drafts` | 未提交的条目改动（见下） |
| `tagPicker` / `sectionMenu` / `entryJump` / `entryMenu` / `entryPicker` | 各浮层的 `{ 目标 id, trigger 元素 }`；`entryJump` 还带 `at` / `paneId` / `readOnly`（冻结跳转） |
| `linkPicker` / `linkPickerTags` | 引用板块弹窗的待插入选区、模式（新建/改目标）和局部标签筛选 |
| `linkPreview` | 当前悬停/固定的板块浮窗：目标板块 id、是否图钉、锚点链接 |
| `textMenu` | 当前文本右键菜单对应的编辑器选区 |
| `inlineTagPicker` | 当前打开的「插入状态标记」浮窗对应的编辑器选区；含原始 DOM `Range`，用于保留相邻标记的前后顺序 |
| `markerEditor` | 当前打开的行内标记编辑浮窗：编辑器、标记 ID/当前模式（固定值/公式）、是否新插入、分屏时间点、板块 ID、插入选区、浮窗锚点和是否已手动拖动 |
| `match` | Word 匹配窗口：左右槽位、`links`（左 key → 右 key）、选中项、自动匹配统计 |

### 草稿模型（`EntryDraft`）

- 一条草稿 = `{ entryId | null, key, sectionId, stamp, title, body, spans }`，**`stamp` 是开始编辑时的时间点**。
- 用 `(entryId, stamp)` 双键寻址：同一条目在不同时间点可以各有一份草稿，互不覆盖。
- 首次 `input` 时从「当前时间点投影出的版本」抄一份（含 `spans`）；新建条目 `entryId` 为 `null`，标题默认「新条目」、正文「条目内容」。
- 只有 `stamp === 当前 cursor` 的草稿参与版面显示（新建草稿追加在列表末尾），其他时间点的草稿仍留在缓冲里、仍计入「保存 (N)」。
- 改回原样（`input`/`blur` 时比较 `title + body + spans`）就自动丢弃该草稿。
- 保存时 `commitAllDrafts()` 逐份写回**各自**的 `stamp`：新建走 `addEntry`，已有条目有差异才 `saveRevision`（同一 stamp 是覆盖）。

### 分屏模型（`PaneState` / `PaneLayout`）

- `panes` 是叶子状态，`paneLayout` 是递归树；`renderLayoutNode()` 递归生成 `.pane-split--row/column` + `.pane`，比例用 inline `flex`。
- 每个分屏有自己的 `sectionId`、`frozen`/`frozenCursor`、`scrollTop`。未冻结用全局 `state.cursor`，冻结用 `frozenCursor`（`paneDisplayCursor()`）。
- **分屏三角**：`.pane__split-handle` 用 Pointer Events；拖左/下超过 26px 分屏，拖右/上合并；拖动时 `#pane-split-preview` 显示落点，比例限制在 15%~85%。
- **分屏边界**：`.pane-split__divider` 拖动改 `split.ratio` 并直接更新两侧 flex，双击恢复 1:1，方向键微调；拖动结束刷新富文本高度。合并反向拖动时给**即将关闭的相邻分屏**加 `.is-merge-target`，显示浅蓝 `.pane__merge-mask` 和「即将关闭」；被拖动的那块保留。
- **分屏**复制来源分屏的板块/冻结状态/滚动位置；**合并**保留被拖动的那一块并占满父区域，相邻分屏（可能是子树）关闭。
- **冻结分屏可编辑**：与未冻结共用 `sectionCard()` / `mapSectionCard()`，只是投影时间换成 `frozenCursor`；编辑函数都必须显式带 `at`，草稿按 `(entryId, stamp)` 缓冲，保存时写回各自时间点。`❄ 时间点` 徽标打开 `#frozen-time-popover`（迷你 `Timeline`），只改 `pane.frozenCursor`，不碰主时间线。取消冻结后回到全局 `state.cursor`。
- **滚动**：`pane.scrollTop` 在滚动事件里持续记录，`renderView()` 后逐个恢复；刚打开板块的分屏用 `scrollReset` 跳过旧位置回到顶部。
- **拖板块**：`boardEl` 的 drag/drop 用 `closest(".pane")` 找目标分屏，`openSectionInPane()` 只改那一个分屏。
- **DOM id 带 pane 前缀**（`section-<pane>-<section>` / `entry-<pane>-<entry>`），同一板块开在两个分屏不会撞 id；查找一律限定在对应 `.pane` 内。

### 图片与地图模型

- `ImageAsset` = `{ id, data, width, height, name }`，`data` 是 `data:image/...;base64,...`，直接内嵌进 `.stararchive`；`src/media/image.ts` 负责文件选择、`canvas` 缩放和 WebP 编码（条目图长边 2000px，底图 4096px）。
- 板块头像在 `Section.avatar`（可选）：`{ sourceImageId, x, y, size, data, width, height, name }`，显示用 `data` 是 192×192 WebP 缩略图；`x/y/size` 记录原图裁剪（中心归一化 + 正方形边长占短边比例），便于再次打开时定位原图和裁剪。候选源图片 = 地图底图 + 本板块所有条目所有版本的图片（按 id 去重），不扫侧栏/其它板块。
- 文字板块的图片挂在 `Revision.images`，用正文 `spans[].imageId` 记录行内位置（旧存档没有位置时渲染在正文末尾，下次编辑写入）；`EntryDraft.images` 让图片和正文一起走草稿/版本链。编辑器拖拽图片时移动 DOM 节点后重新序列化，不手工改 spans。
- 地图板块由 `Section.kind = "map"` 标记，底图在 `Section.map.backgroundRevisions`（v9 起按时间点取最近关键帧；v8 静态 `Section.map.background` 只作读档迁移/兼容回退）；新建/读档/复制地图板块时自动补「地图」标签；坐标 `Revision.mapPos = {x,y}`（0~1，默认中心）。新板块物件用 `Revision.mapTargetSectionId` 指向目标板块，另有 `Revision.mapRotation`（0~360）、`Revision.mapScale`（0.25~3）、`Revision.mapLayer`（越大越靠上）和 `Revision.mapShowLabel`（缺省 true）；旧图片条目没有 `mapTargetSectionId`，仍按 `images[0]` 显示。
- `mapSectionCard()` 渲染 `.map-viewport`（固定裁剪）+ `.map-world`（底图像素世界层，`translate/scale`）；标记绝对定位在 world 里。滚轮围绕鼠标缩放、拖拽/WASD 平移、双击复位，状态按 `paneId::sectionId` 存在模块级 `mapViewStates`，不写存档。
- 底图添加/更换、添加/删除底图关键帧和 PNG 导出都在板块头 ⋮ 菜单；冻结地图也使用同一可编辑卡，新增/选中/拖动/旋转/缩放/调图层/标题开关写入冻结时间点。未选中时首次 pointerdown 只选中、不开始拖动。右键空白 →「放置板块物件」复用引用板块弹窗选目标板块；物件悬停预览复用 `linkPreviewHit()`；地图操作现在进入全局 `undoStack`（见下）并标记 `state.mapDirty`，不自动落盘。地图卡底部 foot/hint 已移除，`.map-viewport` 左下角悬浮「找回条目…」、右上角显示当前关键帧角标；`setupMapViewport()` 会在有缓存时同步恢复世界层 transform，避免拖时间轴时每帧隐藏闪烁。切换时间点时 `mapRenderTimes` 判断显示时间是否变化，对同一物件的 `x/y/rotation/scale` 启动 280ms RAF 过渡（角度走最短弧）；打开/返回档案库清空动画状态。地图分屏加 `.pane__scroll--map`，关掉常规上下滚动。
- 导出 PNG 用 canvas 按底图自然尺寸重画（标记宽 = 底图宽 × 8%），Tauri 通过 `write_binary_file` 写盘；冻结分屏导出时用 `frozenCursor` 投影。

## 渲染管线

```
结构变了（关键帧/板块/保存/导入）──► renderArchive() ──► timeline.setDocument() + renderView()
游标/筛选/草稿变了 ──────────────► renderView()
```

`renderView()` 的顺序是刻意排的：

1. 无条件关闭这些浮层/工具条（格式工具条、文本/地图/时间轴右键菜单、插入标签、板块预览、引用弹窗、板块标签、板块菜单、新建板块菜单、板块内跳转、条目菜单、找回条目），它们锚在即将被重建的 DOM 或旧选区上；
2. `renderBoard()` 先 `capturePaneScrolls()` 记录各分屏滚动位置；
3. 用全局 `state.cursor` 投影一次给侧栏；每个分屏用 `paneDisplayCursor()` 自己投影；
4. `renderHeader` → `renderSidebar` → `renderBoard`（递归分屏树）→ 刷新保存按钮；
5. 对版面里所有可编辑富文本编辑器跑一遍 `refreshRichEditors()`（按内容长高）；
6. `restorePaneScrolls()` 逐个写回滚动位置。

分屏后不存在单一的 `boardEl.scrollTop`：每个 `.pane__scroll` 自己的滚动位置保存在 `PaneState.scrollTop`。CSS 里 `.pane__scroll { overflow-anchor: none }`，避免浏览器滚动锚定二次修正。

`renderBoard()` 现在递归 `PaneLayout`；每个 `renderPane()` 内部再分支：没有板块 → 未选板块 → 板块已失效 → 同一 `sectionCard()`（冻结只是换投影时间，不是只读卡）。

## 界面组件清单

### 屏幕与菜单

| 组件 | 说明 |
| --- | --- |
| 菜单栏 `#menubar` | 文件（新建档案 / 打开存档 / 另存为 / 立即保存 / 在文件夹中显示 / 返回档案库 / 退出）、编辑（新建板块 / 新建条目）、视图（放大 / 缩小 / 适配 / 回到最新）、帮助（关于）；右侧 `#menubar-path` 显示当前档案完整路径或「未命名（尚未保存）」 |
| 档案库 `#screen-picker` | 最近打开卡片（名称 + 路径 + 最后修改 + 📂/定位/✕；失效项显示 7 天后自动移除）、打开存档 / 清理已删除 (N) / 检查更新 / 新建档案、空态提示、底部说明 |
| 档案主页 `#screen-archive` | 顶栏（← 档案库 / 标题 / ＋板块 / 保存）、侧栏、版面、时间轴；历法设置按钮在时间轴最左侧 |

### 侧栏

| 组件 | 说明 |
| --- | --- |
| 置顶标签 `#pinned-tags` | 已选未置顶的标签临时排最前 + 真正置顶的标签；chip 点击切筛选，`Ctrl+点击` 切置顶；☆/★ 普通点击不动作 |
| 全部标签 `#tags-popover` | 原生 popover，左上角对准按钮右上角、宽度=侧栏宽、向右展开；空查询按 `Intl.Collator("zh-Hans-CN")` 拼音排序，搜索为「包含 + 子序列」模糊匹配；点标签加入/移出筛选且不关浮层 |
| 板块列表 `#section-list` | 顶部是板块搜索框；列表按最后编辑时间倒序。单击只选（和右侧展示解耦），拖到任意分屏或 Enter 打开；标签筛选只影响排序和高亮；`.is-active` = 任一分屏已打开，`.is-active-pane` = 活动分屏正在显示；`renderSectionList()` 用当前 cursor 扫描所有 revision 建立 `keyframeSections`，`sectionRow()` 给没有当前关键帧的名称加 `.is-dim` |
| 板块右键 `#section-context-menu` | 打开板块 / 复制板块 / 删除板块；点外部、`Esc`、侧栏滚动、resize、重绘时关闭；右键同时屏蔽 WebView2 原生菜单 |
| 分屏 `#board .pane` / `.pane-split` | 递归分屏树；`.pane__scroll` 各自滚动；`.pane__split-handle` 是右上角三角；`.pane.is-frozen` 是浅蓝光晕的冻结分屏（仍可编辑） |
| 冻结时间浮窗 `#frozen-time-popover` | `❄ 时间点` 徽标打开；迷你 `Timeline`（默认刻度 ≤90px）调整当前分屏的 `frozenCursor`，右上角 `− / ＋` 缩放，不重复显示时间；renderView 不关闭 |
| 分屏三角 `.pane__split-handle` | Pointer Events：拖左/下超过 26px 分屏，拖右/上合并；`#pane-split-preview` 预览落点 |
| 分屏边界 `.pane-split__divider` | 拖动调整两侧比例，双击恢复 1:1，方向键微调；合并时 `.pane.is-merge-target` 显示「即将关闭」浅蓝遮罩 |
| 地图板块 `.section-card--map` | `.map-viewport` + `.map-world`；滚轮缩放、拖拽/WASD 平移、双击复位；⋮ 菜单导入底图/导出 PNG；右键空白放置板块物件，拖动标记写位置关键帧 |
| 板块物件 `.map-marker--section` | `.map-marker__object` 单独旋转/缩放，目标头像（无头像用首字），标签不旋转；单击选中，悬停复用 `#link-preview`；拖动/变换期间抑制预览 |
| 板块物件调整框 `.map-selection` | 选中后挂在 `.map-world`；四角等比例缩放、顶部圆点旋转（Shift/Ctrl 吸附 22.5°）；地图缩放下随 world 缩放，不写存档 |
| 板块物件菜单 `#map-marker-menu` | 右键物件：选择（附近/重叠的其它物件）、调整图层（顶层/上一层/下一层/底层）、开启/关闭标题显示、删除关键帧、删除；Delete 键=删除版本链 |
| 地图右键菜单 `#map-context-menu` | 右键地图空白处：放置板块物件…；选中目标后按右键位置 `addEntry` |
| 时间轴右键菜单 `#timeline-context-menu` | 右键时间轴：省略时间段…；点菜单项打开 `#hidden-dialog` |
| 地图时间动画 `mapMarkerAnimations` | `renderView` 切换时间点时对同一地图物件位置/缩放/角度做 280ms RAF 过渡；角度走最短弧；调整框同步 |
| 地图图片标记 `.map-marker`（旧版） | 兼容旧存档的图片条目（不能新建）；拖动/单击仍用 `#map-entry-dialog` |
| 地图视口 `.map-viewport` | `mapViewStates` 按 pane + section 保存 `{zoom,x,y}`；最小缩放=复位大小并居中锁定；不写存档 |
| 行内图片 `.rich-editor__inline-image` | 正文里的原子图片（随文字排版，可拖拽调整位置）；双击 `#image-preview-dialog` 预览（视口滚轮缩放/拖动平移/双击复位），Backspace/Delete 删除 |
| 板块头像 `.section-card__avatar` | 标题左侧圆形头像；无头像显示板块名首字；点击打开 `#section-avatar-dialog`；不显示在侧栏 |
| 图片资产 `src/media/image.ts` | 文件选择、缩放、WebP 编码；`pickImageAsset()` / `loadImageElement()`；Word 用 `imageAssetFromDataUrl()` / `imagePngDataUrl()` |
| 冻结按钮 `.section-card__freeze` | 板块头「跳转」右边的 ❄；冻结把 `frozenCursor` 锁在当前 `state.cursor`，取消冻结立即回到全局游标 |

### 对话框（`<dialog>`）

| 组件 | 说明 |
| --- | --- |
| 新建档案 `#archive-dialog` | 档案名 + 完整历法设置（`#archive-calendar-slot` 承载被移动的 `#calendar-editor-body`，三页签、开始时间、固定顶栏/底部操作栏）；默认预置一级单位（年，上限空=∞）；提交前校验名称和历法设置 |
| 历法设置 `#calendar-dialog` | `.calendar-sticky` 固定窗口标题、页签和开始时间（空=1，所有模式通用），`.calendar-actions` 固定取消/应用；基础复用时间格式编辑器并可增删单位行，但不显示公元前/结束；进阶是任意层级自定义历法（无预设，从基础切入时用当前基础单位自动生成）；模板可点，里面有现实历法按钮（基础格式须年月日）；下方 `#calendar-range-section` 只放结束时间与公元前（基础/文字顶层隐藏）；不包含省略区间；实时校验已有内容和关键帧 |
| 历法删除确认 `#calendar-delete-dialog` | 由 `#calendar-dialog` 的“应用”在检测到时间格式/范围变化会让已有时间点无法保留时打开；每行是一个 `查看` 按钮（跳转到该时间点），底部确认按钮会批量删掉这些时间点的全部版本/草稿并应用新格式 |
| 省略时间段 `#hidden-dialog` | 由时间轴右键菜单打开；复用 `#calendar-hidden-list` / `#calendar-add-hidden` 和 `calendarDraft` 临时草稿，只编辑 `time.hidden`，应用时保留其他时间设置 |
| 跳转时间 `#jump-dialog` | 点击底部时间标签打开；不再有文本输入，`#jump-wheels` 为每个时间维度生成一个 `.jump-wheel` 数字/文字轮盘和单位标签；scroll-snap + Pointer Events 上下拖拽，松手对齐，提交时校验范围/历法和省略区间 |
| 通用确认 `#confirm-dialog` | 单例：新请求把旧请求以「取消」收场；支持「确定 / 取消」和三选一（`alt` 按钮）；`Esc` = 取消 |
| 引用板块 `#link-dialog` | 搜索板块（名称模糊 + 标签多选筛选）、显示当前时间点条目数；↑/↓ 选择、Enter 插入、Esc 取消 |
| Word 匹配 `#match-dialog` | 左右两栏（已有条目 / Word 条目）+ 自动匹配 + 手动点击配对 + 两侧「＋ 空条目」；连接结果以新关键帧导入 |
| 板块头像 `#section-avatar-dialog` | 候选图片列表 + 正方形裁剪视口（圆形遮罩）；拖动平移、滚轮缩放、双击复位；保存生成 192×192 WebP 并写 `Section.avatar`；可恢复默认 |
| 地图图片条目 `#map-entry-dialog` | 旧版图片条目的兼容编辑弹窗：标题、换图、移除当前时间点/彻底删除 |
| 关于 `#about-dialog` | 版本信息（`app.ts` 读 `update.ts` 的 `APP_VERSION`，当前是「0.5.2 · 存档格式 v9 · Tauri 2 · Vite 8 · TypeScript」） |

### 浮层（原生 `popover`，手算定位）

| 组件 | 用途 | 关闭条件 |
| --- | --- | --- |
| `#new-section-menu` | ＋ 板块：新建空白板块 / 从 Word 导入为新板块 | 点外部、`Esc`、重绘版面 |
| `#section-menu` | 板块 ⋮：导入/更换底图关键帧… / 添加底图关键帧 / 导出地图 PNG…（地图）；用 Word 匹配导入… / 导出 Word…（文字）；添加关键帧（全部条目）/ 清除板块当前关键帧… / 删除板块 | 点外部、`Esc`、重绘版面、板块滚动、窗口 resize |
| `#entry-jump` | 板块内快速跳转 + 拖动排序（Pointer Events，4px 阈值，边缘自动滚动） | 点条目、点外部、`Esc`、重绘版面、滚动、resize |
| `#entry-menu` | 条目 ⋮：添加关键帧（提交当前内容/草稿到当前时间点）/ 在此时间隐藏 / 删除关键帧 / 删除条目 | 同上 |
| `#entry-picker` | 「找回条目」：列出当前时间点被隐藏和「尚未出现」的条目，可找回或彻底删除 | 同上 |
| `#section-tag-picker` | 板块标签选择：搜索已有标签、勾选加入/移出、回车新建、清理闲置标签 | 点外部、`Esc`、重绘版面、滚动、resize |

`#format-toolbar` 不是 popover，是一个固定的全局单例：只在选区非空且落在同一个 `.rich-editor` 内时出现，按钮用 `document.execCommand` 操作选区；滚动、resize、切板块/时间点、焦点移出编辑器时关闭。

### 行内引用

| 组件 | 说明 |
| --- | --- |
| `#context-menu` | 文本右键菜单：普通文字给「引用… / 插入标记（二级菜单：状态标记… / 标记…）/ 插入图片… / 剪切 / 复制 / 粘贴 / 全选」，已有链接给「打开板块 / 更改引用目标 / 重命名引用 / 解除引用 / 删除引用及文字」，状态标签给「复制状态标记 / 删除状态标记」，固定值/公式标记给「编辑标记 / 复制标记 / 复制引用 ID / 删除标记」。标题编辑器同样用这套菜单，但不提供「插入图片…」和格式工具条 |
| `#link-dialog` | 引用板块选择器：按板块名 + 标签模糊搜索，标签多选筛选，显示当前时间点条目数；键盘 ↑/↓/Enter/Esc |
| `#link-preview` | 悬停链接时出现，优先出现在链接右侧，右侧空间不足翻到左侧；展示目标板块的名称、标签、备注和当前时间点的全部条目；右上角图钉固定，固定后鼠标离开不消失，并可拖动标题栏移动；`打开板块` 可单击跳转，也可拖到任意分屏打开 |
| `#tag-picker` | 右键正文/标题「插入标记 → 状态标记…」后出现：选 `临时` 或 `待更新`；点外部、`Esc`、滚动、resize、重绘时关闭 |
| `#marker-editor` | 固定值/公式标记编辑浮窗：共享的可选数据名（模糊补全 `#marker-data-suggestions`）、单一值/公式输入 `#marker-content`、缺失引用提示、公式时的范围（`#marker-scope-panel`，模糊搜索）、「完成」和右上角取消 `✕`；标题栏可拖动 |
| `#confirm-dialog` | 复用通用确认框：标记格式不合规时显示「返回修改 / 暂不修改」 |
| `#pending-jump` | 当前板块有「待更新」标签但不在视窗内时出现；在上方显示 `待更新 ↑`，在下方显示 `待更新 ↓`，点击滚动到标签并闪一下 |
| `#calendar-resume` | 从待删除时间列表跳到某个时间点后出现；显示 `待删除时间 i/N：时间`，提供上一个/下一个、返回历法设置、放弃调整；`calendarSuspended` 为真时保留 `calendarDraft`，跳转本身走 `timeline.goToExact()` |

所有浮层宽度是常量（168 / 206 / 260 / 286 / 300px），一律 clamp 到窗口内，下方放不下就翻到上方。两个标签浮层都保存/恢复列表滚动位置（搜索时归零）。板块浮窗宽度 360px、高度不超过窗口；默认放在链接右侧，放不下翻左侧；固定后拖动标题栏可以移动，位置 clamp 在窗口内。引用板块弹窗是 `<dialog>`，宽度自适应但不超过窗口。

### 行内状态标记

- 右键条目正文或标题 → `插入标记` → `状态标记…`，在 `#tag-picker` 浮窗里选 `临时` 或 `待更新`；标签是零长度原子 chip，不占正文文字。
- `临时` 在当前游标严格晚于 `tagAt` 时显示 `待更新`（橙色）；回到写入时间点又显示 `临时`。直接插入的 `待更新` 一直保持待更新。
- 右键 chip 可以复制或删除标签；标签只能插入条目正文/标题，不能插入板块备注、引用或其他已有原子内部。
- 板块侧栏行和「板块内跳转」列表里，含待更新标签的条目会显示橙色圆点（会检查正文和标题的 `spans`）；当前板块中有不在视窗内的待更新标签时，窗口边缘显示 `#pending-jump`。
- 复制含标签的选区时，应用内粘贴会还原成状态标签（新标签沿用 `tagAt`，`pending` 状态保留）；纯文本剪贴板里仍是 `临时`/`待更新` 文字。
- 标签不写入 Word（零长度标记，正文文字不变）；Word 导出仍只输出文字。

### 行内数据与计算标记

- 打开方式：右键条目正文或标题 →「插入标记」→「标记…」，或者双击已有的标记 chip。编辑浮窗由 `#marker-editor` 提供：数据名可选，`#marker-content` 以 `=` 开头才是公式，否则是固定值；公式模式才显示「范围」；右上角 `✕` 直接取消，标题栏可拖动。已有数据名时打开默认聚焦值/公式输入；提交后焦点回到原编辑器并停在标记之后。新标记插入失败时也会自动关闭浮窗并 toast。
- 固定值显示：数据非空显示固定值，固定值留空显示数据名（都没有显示“固定值”）；数据名可空，不填名称的固定值仍可被 `@ID` 引用但不参与按名称统计。`COUNT` 按数据名统计当前范围里所有有名称的固定值/公式标记，数据为空也计 1；`SUM` 遇到空/文本会报 `#VALUE!`。数据名在当前板块已有名称里做模糊匹配，允许重名。
- 公式标记：`+ - * / ^ ( )`、比较 `= <> < <= > >=`、`IF`、`COUNT/SUM/AVERAGE/AVG/MIN/MAX/ROUND/ABS/previous`；公式框内单击正文里的标记会插入 `@ID`，右键标记可「复制引用 ID」。范围缺省为当前板块的可见数据，`#marker-scope-panel` 可用模糊搜索过滤并勾选当前板块条目、任意/多个整个板块；范围存进 `CalcMarker.scope`。公式标记也可以填写数据名，其计算结果能被其他公式按该名称聚合（聚合时不会把自己算进去）。
- 计算结果是派生值，不写存档；`renderPane()` 对每个分屏游标调用 `evaluateMarkers()`，普通分屏用主游标、冻结分屏用冻结游标，草稿会先叠加到当前快照再求值。`previous()` 的历史查询只读已保存关键帧，并按当时的标记公式版本求值。
- 格式错误：退出编辑、`完成`、`Esc`、失去窗口关闭流程都会校验；有错时 `#confirm-dialog` 给「返回修改 / 暂不修改」，暂不修改保留原始输入、让 chip 带 `.is-invalid`（CSS 显示感叹号）并把错误沿引用/查询传播。
- 标记可以放在条目正文和条目标题，不能放在板块备注。标题的标记/引用存在 `Revision.titleSpans`（旧版本可选），正文存在 `Revision.spans`；状态标记、固定值标记、公式标记是三种不同的原子对象，不共用一个 `tag` 字段。Word 导出正文通过 `textRuns(..., markerTexts)` 写入计算值，标题通过 `textWithMarkerValues()` 写入计算值。
- 相邻：零长度标记、状态标签、引用和图片可以在同一正文偏移上相邻。`insertTag` / `insertMarker` 不再因为选区里包含这些对象就拒绝，而是用 `normalizeInlineInsertionRange()` 把起点归一到原子/引用外侧；`serialize()` 现在按 DOM 顺序把 tag/marker/image 收进同一个 `atoms` 数组，`normalizeSpans()` 稳定排序后保留真实先后顺序（不要改回按类型分数组再统一 append）。状态标记的 `TagPickerState` 也保存原始 DOM `Range`。
- 复制：`handleCopy` 在选区含标记/标签时同时写入 `text/plain`（当前显示文字）和自定义 `application/x-starry-richtext+json`（`{version,text,spans}`，过滤 imageId）；`handlePaste` 优先读取自定义格式，`preparePastedSpans()` 为新标记生成新 ID、用 `rewriteMarkerReferences()` 重映射选区内部的公式引用；标题编辑器 `allowFormatting:false` 时自动去掉粗体等格式。右键标记的「复制标记」和状态标签的「复制状态标记」用 `copyInlineElement()` 临时选择 chip 触发同一个 copy 事件。粘贴后 `app.ts` 的 `onMarkersPasted`/标记签名检测会调用 `refreshMarkerChipDisplays()` 就地更新所有分屏的标记 chip，不重建编辑器。
- 标题标记：`entry-card__title` 改成 `rich-editor`，`onChange` 写 `EntryDraft.titleSpans`；`markerSnapshotEntries` / formula 的 `MarkerSnapshotEntry` 同时读取正文和标题 spans，所以标题里的固定值/公式标记参与 COUNT/SUM/previous，标题里的公式标记也显示结果。`entryHasPendingTag()` 同时检查 `titleSpans`。标题里的图片不能插入；`format toolbar` 因 `canFormat()` 为 false 隐藏。
- 行首原子选区：`editor/rich-text.ts` 的 `trimLeadingNewlineBeforeAtom()` 会在 `selectionchange` 时把「紧邻行首标签/标记前的最后一个换行符 + 原子」选区起点移到换行符之后，避免选中标签时带上上一行末尾的换行符。

### 版面卡片

| 组件 | 说明 |
| --- | --- |
| `section-card` | 单板块铺满内容区、无外框；吸顶头（名称就地改名、跳转、⋮）+ 标签 chips + 备注富文本 + 条目列表 + 「＋ 条目」/▾ |
| `entry-card` | 标题富文本（单行，支持引用/标记，不插图片、不加额外格式）+ 版本 stamp + ⋮ + 正文富文本；草稿有改动时加暖色 `is-dirty` 边框；`N 个版本` 展开版本历史（可「载入」到编辑区）；「之后有更新」徽标 |
| `entry-card--draft` | 还没保存的新条目：显示「待写入 <stamp>」，可整条丢弃 |
| 版本历史 | 列出该条目全部版本（新的在前），当前版本高亮；隐藏版本不可载入 |

### 时间轴条

| 组件 | 说明 |
| --- | --- |
| `.timeline__bar` | 「设置」按钮（与时间标签同款浅蓝描边/深蓝底） / `<< < > >>` 关键帧导航 / **可点击的当前时间点（打开时间轮盘）** / 「历史快照」徽标 / 缩放 −＋ / 适配；整个时间轴可右键打开 `#timeline-context-menu` |
| 时间轴本体 | 见 [`ui/README.md`](ui/README.md)；显示坐标由 `displayIndex` / `stampFromDisplayIndex` 经省略区间压缩，折叠处有 `.timeline__break`「⋯」标记 |

## 关键时序与常量

| 行为 | 数值 |
| --- | --- |
| 改动后自动落盘防抖 | 250ms |
| 滚轮停下后吸附 | 180ms |
| toast 停留 | 2200ms 淡出、2800ms 移除 |
| 条目拖动阈值 / 拖动后抑制 click | 4px / 50ms |
| 跳转高亮 | 1.2s |
| 关窗前落盘上限 | 1.5s |
| 新建板块后 | 聚焦并全选板块名 |

写盘用 `saveChain` 串行化：正在写盘时又触发保存会排队，后一次写的是触发时的最新文档，不会出现旧内容覆盖新内容；`flush()` 开头抓 `doc` 快照，如果写盘期间文档被改/被替换，就不更新 `savedSnapshot`，避免把新改动误标成已保存。

`docPath === null`（未命名）时 `persist()` 直接跳过、`flush()` 返回 `false`：改动只在内存里。第一次 `saveEverything()` 先弹保存对话框，选好位置后才提交草稿并写盘；`hasUnsavedChanges()` = 有草稿，或未命名且 `serializeArchive(doc) !== savedSnapshot`。关窗、返回档案库、打开别的档案都按它判断，`saveEverything()` 返回 `false`（取消选位置 / 写盘失败）时关窗流程会中止。

## 键盘

| 快捷键 | 行为 |
| --- | --- |
| `Ctrl+O` | 打开存档… |
| `Ctrl+S` | 立即保存当前档案（未命名时先弹保存位置） |
| `Ctrl+Shift+S` | 另存为… |
| `Ctrl+=` / `Ctrl+-` | 放大 / 缩小时间轴 |
| `Ctrl+N` | 在**第一个板块**新建条目（注意不是当前板块） |
| `End` | 回到最新时间点 |
| `←` / `→` | 时间轴前后移动一个最小单位 |
| `Ctrl+B` / `Ctrl+I` / `Ctrl+U` | 富文本正文/备注：加粗 / 斜体 / 下划线 |
| `Ctrl+Shift+X` | 富文本正文/备注：删除线 |
| `Ctrl+点击` | 跳转到被点击的行内引用目标板块 |
| `Tab` / `Shift+Tab` | 富文本正文里插入一个制表符（CSS `tab-size:16`，视觉约 4 个汉字宽）/ 删除制表符或最多 4 个空格；单行输入框仍是切换焦点 |
| `Esc` | 关闭菜单/浮层/对话框 |

> 富文本编辑区的 `End` / `←` / `→` 由编辑器自己处理；`app.ts` 的全局快捷键用 `target.isContentEditable` 跳过输入状态。

## Word 流程（本层侧）

- **匹配导入**：板块 ⋮ → 用 Word 匹配导入… → 解析 Word → 弹出 `#match-dialog`：左侧当前时间点可见条目、右侧 Word 条目；`autoMatchTitles()` 先精确后相似自动连接，用户可点击两栏手动连接/解除，也可用两侧「＋ 空条目」加槽位（左=新建条目，右=保持不变）→ 确认框写明更新/新建/保持/未连接条数 → 先确保有保存路径、`flush()` 并备份 `<存档路径>.bak` → 应用前在浏览器里把 Word 图片转成 WebP 资产、生成零宽 image span → `applyMatchedImport()`：已有条目 `saveRevision`（entry id 不变，spans/images 一并写入），新槽位 `addEntry`；**不调用 `removeEntryAt`**。
- **新建板块导入**：＋ 板块 → 从 Word 导入为新板块 → 文件名作板块名、前言作备注、条目写在当前时间点（带行内图片）；Heading 1 标题行里的图片会由 Rust 侧挪到该条目正文开头；缺 Heading 1、含表格或前言含图片时额外确认，前言图片会跳过。
- **导出**：板块 ⋮ → 导出 Word…；有草稿时警告「导出的内容不包含这些草稿」；默认文件名是板块名，自动补 `.docx`；板块默认备注不导出。导出正文保留粗体/斜体/下划线/删除线，正文段落默认无段前/段后间距；行内引用只输出显示文字、不生成 Word 超链接；正文图片按原位置写成 inline 图片（前端先用 `imagePngDataUrl()` 转 PNG），超宽图片按正文宽度缩放；首个标题前/板块备注图片、地图物件/图片不导出。

## 待办

- [ ] 「保存 (N)」把孤儿草稿（条目已被删）也算进计数，但实际提交会跳过，数字可能偏大。
- [ ] 地图区域/图层/时间点探索状态、全文搜索尚未实现（见根目录 `TODO.md` 的 0.5 计划）；地图缩放/平移已完成。
- [ ] `Ctrl+N` 固定写到第一个板块，应改成当前板块。
- [ ] 档案改名、板块排序已有领域函数（`renameArchive` / `moveSection`）但没有界面入口。
- [ ] 撤销 / 重做（纯函数已就绪，缺命令栈；富文本换行/粘贴用 Range 直接插文本节点，浏览器原生撤销对这类操作可能不完整）。
- [ ] Word 导出已保留粗体/斜体/下划线/删除线；Word 导入还不还原这些格式（导入仍是纯文本）。
- [ ] 富文本的只增不减高度：缩短要等下次重建编辑器才生效。
- [ ] 行内引用目前只支持板块（`sectionId`）；指向条目 / 外部 URL、反向链接列表还没做。
- [ ] 行内标签目前只有「临时 / 待更新」两种；更多标签类型、标签列表选择器和 Word 导出规则还没做。
- [ ] 关于框的版本信息和 `update.ts` 的 `APP_VERSION` 仍要和 `package.json` / `tauri.conf.json` 手动同步，没有构建期注入。

## 约定

- 所有 DOM 通过 `must(selector)` 取，缺元素直接抛错（页面结构和 `app.ts` 是一体的）。
- 不用模板字符串拼 HTML，一律 `createElement` + `textContent`（避免注入问题）。
- 文档改写只调 `domain/mutations.ts`，本层不手改 `ArchiveDoc` 字段。
- 富文本正文只读写 `{ text, spans }`：编辑器内部可以有 `<strong>/<em>/<u>/<s>`、`.ref` 链接壳和 `.inline-tag` 标签壳，但进入模型前必须先过 `normalizeSpans()`；不要把 HTML 写进 `Revision.body`。链接目标只存 `sectionId`，标签只存 `tagAt`，显示文字/标签文字都不进正文。
- 行内标签是零长度 `TextSpan`（`start === end`），不要把它当文字插入 `body`；`tagAt` 用当前游标，`temporary` 的状态由游标比较派生，`pending` 一直显示待更新，不往存档写状态。
- 结构变化（关键帧、板块列表）走 `renderArchive()`，纯内容/游标变化走 `renderView()`；只影响侧栏的搜索过滤走 `renderSidebarOnly()`（不重建版面，避免打断编辑焦点）。
- 关窗流程必须 `preventDefault()` → 确认/落盘 → `destroy()`；`destroy()` 失败退回 `close()`。
