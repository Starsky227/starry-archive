# src —— 前端外壳层

除时间轴组件（`src/ui/`）和领域层（`src/domain/`）之外的全部前端代码：页面结构、主控逻辑、状态、渲染、对话框/浮层、草稿与保存、存储桥、Word 桥。

技术栈是 **Vite 8 + 原生 TypeScript，无框架**：所有界面都是 `document.createElement` 手写，DOM 结构声明在根目录的 `index.html`。

> 本 README 只描述模块当前的功能与待办，不记录改动历史。

## 文件分工

| 文件 | 职责 |
| --- | --- |
| `main.ts` | 唯一入口，只有一行 `import "./app.ts"` |
| `app.ts` | 主控：状态、渲染、事件、草稿、保存、对话框、浮层、Word 流程 |
| `storage.ts` | 存取桥：库内存档 / 外部 `.stararchive` / 浏览器预览降级 |
| `docx.ts` | Word 桥：`import_docx` / `export_docx` 两个 `invoke` 的类型化包装 |
| `styles.css` | 全部样式（菜单、版面、卡片、浮层、时间轴） |
| `../index.html` | 菜单栏、两个屏幕、3 个 `<dialog>`、6 个原生 `popover` 的结构 |

依赖方向是单向的：

```
index.html ──► main.ts ──► app.ts ──► domain/ · ui/ · storage.ts · docx.ts
                                  └──► Tauri 插件（dialog / event / window）
```

`app.ts` 不直接 `import { invoke }`，后端调用全部经过 `storage.ts` 与 `docx.ts`；浏览器预览时 `storage.ts` 自动降级到 `localStorage`，文件对话框和 Word 功能被 `isTauri` 拦住并提示。

## app.ts 的职责边界

1. **启动与屏幕切换**：`boot()` → 绑事件、装菜单、加载档案库；`setScreen("picker" | "archive")` 只切两个 `<section>` 的 `hidden`，并刷新菜单可用性。
2. **菜单栏**：自实现下拉（`hidden` 属性 + 点外部/`Esc` 关闭），`data-action` → `runAction()`；档案库屏幕禁用「编辑/视图/存档相关」动作。
3. **档案库**：卡片列表（点击/回车打开、🗑 删除带确认）、新建档案对话框。
4. **文档生命周期**：`openDocument(doc, externalPath)` 统一重置状态并挂时间轴；`backToPicker()` 统一收尾；外部存档与启动参数各有一个入口。
5. **版面渲染**：`renderArchive()` / `renderView()` 及其子过程（见下）。
6. **时间轴联动**：构造 `Timeline`，`onCursor` 回调里只做 `state.cursor = stamp; renderView()`；反向操作（跳转/缩放/适配/步进）调 `Timeline` 的方法。
7. **草稿与整库保存**：见「草稿模型」。
8. **对话框与浮层**：3 个 `<dialog>` 用 `showModal()` / `close()`；6 个 `popover` 用「状态对象 + 手算定位 + 列表重绘」。
9. **Word 导入导出**：选文件 → 解析 → 确认 → 备份 → 写模型（或反向导出）。
10. **落盘调度与关窗**：`persist()`（250ms 防抖）/ `flush()` / `onCloseRequested` 三选一。

## 状态模型

`state` 是全局唯一真相；文档本身不可变，任何改写都是 `state.doc = <mutations 纯函数返回值>`。

| 字段 | 含义 |
| --- | --- |
| `archives` | 档案库列表摘要（只由 `refreshPicker()` 写） |
| `doc` | 当前 `ArchiveDoc`，`null` 表示没打开档案 |
| `externalPath` | 非空表示编辑外部 `.stararchive`，落盘写回该路径 |
| `cursor` | 当前时间点；打开档案时停在最新关键帧（年月日档案无关键帧则停在今天） |
| `activeSectionId` | 当前显示的板块；`null` 时版面留空 |
| `tagFilter` | 选中的标签（多选为「与」） |
| `unitDraft` | 新建档案对话框里的时间格式草稿 |
| `drafts` | 未提交的条目改动（见下） |
| `tagPicker` / `sectionMenu` / `entryJump` / `entryMenu` / `entryPicker` | 各浮层的 `{ 目标 id, trigger 元素 }` |

### 草稿模型（`EntryDraft`）

- 一条草稿 = `{ entryId | null, key, sectionId, stamp, title, body }`，**`stamp` 是开始编辑时的时间点**。
- 用 `(entryId, stamp)` 双键寻址：同一条目在不同时间点可以各有一份草稿，互不覆盖。
- 首次 `input` 时从「当前时间点投影出的版本」抄一份；新建条目 `entryId` 为 `null`，标题默认「新条目」、正文「条目内容」。
- 只有 `stamp === 当前 cursor` 的草稿参与版面显示（新建草稿追加在列表末尾），其他时间点的草稿仍留在缓冲里、仍计入「保存 (N)」。
- 改回原样（`change` 事件时比较）就自动丢弃该草稿。
- 保存时 `commitAllDrafts()` 逐份写回**各自**的 `stamp`：新建走 `addEntry`，已有条目有差异才 `saveRevision`（同一 stamp 是覆盖）。

## 渲染管线

```
结构变了（关键帧/板块/保存/导入）──► renderArchive() ──► timeline.setDocument() + renderView()
游标/筛选/草稿变了 ──────────────► renderView()
```

`renderView()` 的顺序是刻意排的：

1. 无条件关闭 5 个浮层（它们锚在即将被重建的 DOM 上）；
2. 记下 `boardEl.scrollTop`；
3. 一次 `projectSections(doc, cursor)` 得到版面数据；
4. `renderHeader` → `renderSidebar` → `renderBoard` → 刷新保存按钮；
5. 对版面里所有 `textarea` 跑一遍 `autoGrow`；
6. 回写 `boardEl.scrollTop`。

一次只显示一个板块，所以 `scrollTop` 正好等于「视窗距板块顶端」，不需要卡片锚点计算。CSS 里 `overflow-anchor: none` 明确关掉浏览器的滚动锚定，避免双重修正。切板块时显式把 `scrollTop` 置 0。

`renderBoard()` 是一条分支树：没有板块 → 未选板块（筛选无命中时给「清除筛选」）→ 板块已失效 → 板块被筛选挡住 → 正常 `sectionCard()`。

## 界面组件清单

### 屏幕与菜单

| 组件 | 说明 |
| --- | --- |
| 菜单栏 `#menubar` | 文件（新建档案 / 打开存档 / 导出存档 / 立即保存 / 返回档案库 / 退出）、编辑（新建板块 / 新建条目）、视图（放大 / 缩小 / 适配 / 回到最新）、帮助（关于 / 打开存档目录）；右侧 `#menubar-path` 显示外部存档完整路径 |
| 档案库 `#screen-picker` | 卡片网格（名称 + 最后修改时间 + 🗑）、空态提示、底部存档目录 |
| 档案主页 `#screen-archive` | 顶栏（← 档案库 / 标题 / 时间格式徽标 / ＋板块 / 导入 / 保存）、侧栏、版面、时间轴 |

### 侧栏

| 组件 | 说明 |
| --- | --- |
| 置顶标签 `#pinned-tags` | 已选未置顶的标签临时排最前 + 真正置顶的标签；chip 点击切筛选，`Ctrl+点击` 切置顶；☆/★ 普通点击不动作 |
| 全部标签 `#tags-popover` | 原生 popover，左上角对准按钮右上角、宽度=侧栏宽、向右展开；空查询按 `Intl.Collator("zh-Hans-CN")` 拼音排序，搜索为「包含 + 子序列」模糊匹配；点标签加入/移出筛选且不关浮层 |
| 快速跳转 `#section-list` | 当前板块选择列表（含每个板块在当前时间点的条目数）；筛选时只列匹配板块 |

### 对话框（`<dialog>`）

| 组件 | 说明 |
| --- | --- |
| 新建档案 `#archive-dialog` | 档案名 + 可增删的时间格式行（`[上限](单位)`，上限空=∞）+ 四个预设 + 实时预览；提交前校验名称与至少一级单位 |
| 通用确认 `#confirm-dialog` | 单例：新请求把旧请求以「取消」收场；支持「确定 / 取消」和三选一（`alt` 按钮）；`Esc` = 取消 |
| 关于 `#about-dialog` | 版本信息（`app.ts` 末尾硬编码） |

### 浮层（原生 `popover`，手算定位）

| 组件 | 用途 | 关闭条件 |
| --- | --- | --- |
| `#section-menu` | 板块 ⋮：导入 Word… / 导出 Word… / 删除板块 | 点外部、`Esc`、重绘版面、板块滚动、窗口 resize |
| `#entry-jump` | 板块内快速跳转 + 拖动排序（Pointer Events，4px 阈值，边缘自动滚动） | 点条目、点外部、`Esc`、重绘版面、滚动、resize |
| `#entry-menu` | 条目 ⋮：在此时间隐藏 / 删除关键帧 / 删除条目 | 同上 |
| `#entry-picker` | 「找回条目」：列出当前时间点被隐藏的条目，可找回或彻底删除 | 同上 |
| `#section-tag-picker` | 板块标签选择：搜索已有标签、勾选加入/移出、回车新建、清理闲置标签 | 点外部、`Esc`、重绘版面、滚动、resize |

所有浮层宽度是常量（168 / 206 / 260 / 286 / 300px），一律 clamp 到窗口内，下方放不下就翻到上方。两个标签浮层都保存/恢复列表滚动位置（搜索时归零）。

### 版面卡片

| 组件 | 说明 |
| --- | --- |
| `section-card` | 单板块铺满内容区、无外框；吸顶头（名称就地改名、跳转、⋮）+ 标签 chips + 备注 textarea + 条目列表 + 「＋ 条目」/▾ |
| `entry-card` | 标题 + 版本 stamp + ⋮ + 正文；草稿有改动时加暖色 `is-dirty` 边框；`N 个版本` 展开版本历史（可「载入」到编辑区）；「之后有更新」徽标 |
| `entry-card--draft` | 还没保存的新条目：显示「待写入 <stamp>」，可整条丢弃 |
| 版本历史 | 列出该条目全部版本（新的在前），当前版本高亮；隐藏版本不可载入 |

### 时间轴条

| 组件 | 说明 |
| --- | --- |
| `.timeline__bar` | 回到最新 / 当前时间点文本 / 「历史快照」徽标 / 缩放 −＋ / 适配 |
| 时间轴本体 | 见 [`ui/README.md`](ui/README.md) |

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

保存有 `saving` 闸门：正在写盘时又触发保存，不会并发写，而是重新排一次 250ms 后的落盘；`flush()` 开头抓 `doc` 快照，写盘期间的新改动由下一次覆盖。

## 键盘

| 快捷键 | 行为 |
| --- | --- |
| `Ctrl+O` | 打开外部存档… |
| `Ctrl+S` | 立即保存整个档案库 |
| `Ctrl+=` / `Ctrl+-` | 放大 / 缩小时间轴 |
| `Ctrl+N` | 在**第一个板块**新建条目（注意不是当前板块） |
| `End` | 回到最新时间点 |
| `←` / `→` | 时间轴前后移动一个最小单位 |
| `Tab` / `Shift+Tab` | 多行正文里插入 / 删除缩进；单行输入框仍是切换焦点 |
| `Esc` | 关闭菜单/浮层/对话框 |

## Word 流程（本层侧）

- **覆盖导入**：板块 ⋮ → 导入 Word… → 确认框写明「仅覆盖当前时间节点」、条数、历史保留、会丢草稿、表格/图片忽略 → 先 `flush()` 并把档案备份成 `<存档路径>.bak` → 当前时间点可见条目逐个 `removeEntryAt` → 前言写进板块备注 → 逐条 `addEntry`。
- **新建板块导入**：顶栏「导入」→ 文件名作板块名、前言作备注、条目写在当前时间点；缺 Heading 1 或含表格/图片时额外确认。
- **导出**：板块 ⋮ → 导出 Word…；有草稿时警告「导出的是上次保存的版本」；默认文件名是板块名，自动补 `.docx`；板块默认备注不导出。

## 待办

- [ ] 「保存 (N)」把孤儿草稿（条目已被删）也算进计数，但实际提交会跳过，数字可能偏大。
- [ ] `Ctrl+N` 固定写到第一个板块，应改成当前板块。
- [ ] 档案改名、板块排序已有领域函数（`renameArchive` / `moveSection`）但没有界面入口。
- [ ] 撤销 / 重做（纯函数已就绪，缺命令栈）。
- [ ] 一条撤销路径之外的取舍：`autoGrow` 只增不减，「缩短」要等下次重建 textarea 才生效。
- [ ] 关于框的版本信息是硬编码字符串，没有接到 `package.json` / `tauri.conf.json`。

## 约定

- 所有 DOM 通过 `must(selector)` 取，缺元素直接抛错（页面结构和 `app.ts` 是一体的）。
- 不用模板字符串拼 HTML，一律 `createElement` + `textContent`（避免注入问题）。
- 文档改写只调 `domain/mutations.ts`，本层不手改 `ArchiveDoc` 字段。
- 结构变化（关键帧、板块列表）走 `renderArchive()`，纯内容/游标变化走 `renderView()`。
- 关窗流程必须 `preventDefault()` → 确认/落盘 → `destroy()`；`destroy()` 失败退回 `close()`。
