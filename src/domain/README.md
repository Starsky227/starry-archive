# src/domain —— 领域层

档案的数据模型与全部业务规则都在这里：**时间轴的数学、更新制投影、Word 标题匹配、纯函数改写、存档校验**。

这一层不碰 DOM、不碰 Tauri、不碰 `localStorage`，只依赖同目录模块，因此可以被单元测试直接覆盖，也可以被将来的撤销/重做或第二种前端复用。

> 本 README 只描述模块当前的功能与待办，不记录改动历史。

## 设计约束

- 所有改写函数都是纯函数：输入旧 `ArchiveDoc`，返回新 `ArchiveDoc`，不原地修改（为撤销/重做留余地）。
- 存档格式固定为 `version: 6`；读档时接受 v2/v3/v4/v5/v6 并迁成 v6，一律做形状校验，不信任文件内容。
- 时间点是**整数向量** `Stamp = number[]`；普通格式长度等于 `units`，自定义历法长度等于当前历法树的层数；比较按字典序。

## 数据模型（types.ts）

| 类型 | 内容 | 要点 |
| --- | --- | --- |
| `Stamp` | `number[]`，如 `[2010, 11, 1]` | 与 `units` 等长；不要求是真实日期 |
| `TimeUnit` | `{ label, max: number \| null }` | `max: null` 表示无上限（年、页码） |
| `TextSpan` | `{ start, end, bold?, italic?, underline?, strike?, sectionId?, tag?, tagAt?, imageId? }` | 行内格式区间；`sectionId` 表示跳转到板块的引用；`tag` 是零长度原子标签（`start === end`）：`temporary` 过 `tagAt` 后变待更新，`pending` 一直待更新；`imageId` 是零长度行内图片（引用 `Revision.images` 的 id）；UTF-16、半开区间、互不重叠；正文本身仍是纯字符串 |
| `ArchiveMeta` | `id / name / units / time? / pinnedTags / tagPool / createdAt / updatedAt` | `time` 是档案级历法设置（模式、公元前、开始/结束、省略、自定义历法）；`createdAt`、`updatedAt` 是**现实时间**，只用于排序 |
| `ImageAsset` | `{ id, data, width, height, name }` | 图片以 data URL 内嵌（单文件存档）；`width`/`height` 是像素尺寸 |
| `MapPosition` | `{ x, y }` | 地图归一化坐标，0~1，`{0,0}` 左上、`{1,1}` 右下 |
| `Section` | `{ id, name, tags, note, kind?, map?, updatedAt?, noteSpans?, avatar? }` | `kind` 缺省是文字板块；`kind:"map"` 时 `map.background` 是静态底图。`updatedAt` 用于侧栏倒序；`avatar` 是板块级圆形头像（`sourceImageId + 裁剪坐标 + 192×192 WebP data`），**不参与时间旅行** |
| `Entry` | `{ id, sectionId, revisions }` | `revisions` 按 stamp 升序，既有版本不删改 |
| `Revision` | `{ id, stamp, at, title, body, spans?, images?, mapPos?, mapTargetSectionId?, mapRotation?, mapScale?, mapLayer?, mapShowLabel?, removed }` | `removed: true` 是「在当前及之后的时间点隐藏」标记；`images` 是条目图片（文字板块用 `spans[].imageId` 内联在正文里，旧版地图取第一张），`mapPos` 是地图位置；`mapTargetSectionId` 有值时是地图上的板块物件，`mapRotation`（0~360°）/`mapScale`（0.25~3）是物件的旋转/缩放，`mapLayer`（越大越靠上）是图层，`mapShowLabel` 控制下方标题是否显示（缺省 true） |
| `ArchiveDoc` | `{ version: 6, meta, sections, entries }` | 一份档案一个 JSON；v2/v3/v4/v5 读入时自动升级；旧的 `folders`/`folderId` 字段忽略 |
| `ArchiveTimeConfig` | `mode / bce? / start? / end? / hidden? / custom?` | `mode` = `calendar`（模板：真实公历）/ `custom`（进阶：自定义历法）/ `radix`（基础：沿用档案单位固定进制）；`start`/`end` 是**顶层值**，`hidden` 是完整 `Stamp` 区间（两端包含）；新建档案显式写 `radix`，旧档案缺省时按 `units` 推断 |
| `CustomCalendarSpec` | `{ root: CalendarLevelSpec }` | `CalendarLevelSpec = { label, values, child?, specials? }`；每层是一个单位，`child` 是默认下一层，`specials` 用指定值覆盖下一层；层数任意，整棵树所有分支必须同深度 |

模型里有两个**有序数组**，语义不同，改动时别混：

- `doc.sections` 的数组顺序是原始/创建顺序；侧栏和版面显示时按 `Section.updatedAt` 倒序（缺省 0 的旧存档保持原顺序）；
- `doc.entries` 的顺序 = 板块内条目的显示顺序（拖动排序改的就是它，不写进版本/时间点）。

## marks.ts —— 行内格式区间

富文本不把 HTML 写进 `body`：正文仍是字符串，格式由 `TextSpan[]` 描述。`marks.ts` 负责把任意输入归一成模型可用的片段：

- `normalizeSpans(textLength, spans)`：裁剪越界、丢弃空区间/无格式区间、按边界拆开重叠区间并合并属性、合并相邻同格式片段、按 `start` 升序。纯链接（只有 `sectionId`）和零长度标签/图片（`tag` / `imageId`）也算有内容，不会被丢掉；标签/图片会把所在格式片段拆开，同一位置原子对象排在文字前面。
- `spansEqual(a, b)`：比较两份片段（含全部格式位、`sectionId`、`tag`、`tagAt` 和 `imageId`），用于草稿脏标记。

约束：

- 区间是 UTF-16 半开区间 `[start, end)`；行内标签是例外，`start === end`，只占一个插入位置。
- 片段**互不重叠**；同一段文字的多重格式由同一个片段上的多个布尔位表达；`sectionId` 也只挂在片段上。
- 正文为空时没有文字片段；空正文仍然可以有标签（`textLength` 为 0）。
- 链接只支持板块：`sectionId` 是 `doc.sections[].id`，显示文字就是片段覆盖的正文。
- 标签目前支持 `temporary` / `pending`：`tagAt` 是写入时间点；`temporary` 在当前游标晚于它时显示为「待更新」，`pending` 一直显示「待更新」。

## time.ts —— 自定义时间轴数学

### 三种时间轴

`createAxis(units, stamps, { time })` 根据 `time?.mode`（缺省时看 `units`）选一种：

- **calendar（真实公历）**：`meta.time.mode === "calendar"`；旧档案没有 `meta.time` 且单位正好是`年-月-日`/`年-月-日-时-分-秒` 时也走这里。
  - 用 Howard Hinnant 的 `days_from_civil` / `civil_from_days` 换算成「距 1970-01-01 的天数」；
  - 带时分秒时线性坐标 = `天 * 86400 + 秒内偏移`；
  - 闰年、月长、`2月30日` 夹到月末都由真实公历决定；
  - `bce` 开启时按跳 0 规则换算天文年（`-1` 的下一格是 `1`），显示为「公元前 N 年」；
  - `start` 是顶层年份的硬左边界；`end` 是顶层年份的硬右边界（整年包含）；
  - `minIndex` 是开始年份 1 月 1 日的坐标；未设置开始时沿用公元 1 年。
- **radix（混合进制）**：`meta.time.mode === "radix"` 时即使单位名是年/月/日也不套用真实公历；旧档案没有 `meta.time` 且单位不是日历格式时也走这里。
  - **稠密编码**：每一维用 `值 - 1` 当数字，进制取 `max`（有上界）或「已观察到的最大值 + 1」（无上界）；
  - 因此相邻时间点的坐标**恒差 1**，不会在「4季 → 2年1季」之间空出一格；
  - 最高维不取模，可以一直往未来/过去走；
  - `minIndex` = 全 1 时间点；档案级 `start`/`end` 可进一步限制顶层单位。
- **custom（自定义历法）**：`meta.time.mode === "custom"`，见 `custom.ts`。
  - 任意深度的一棵树：每层 `label + values`，可以挂 `child`（默认下一层）和 `specials`（指定当前层值时覆盖下一层）；整棵树所有分支必须同深度；
  - 每层可以是数字循环/范围或文字列表；顶层数字有限范围是**循环相位**，实际年份仍按绝对年份显示；顶层数字上限为空则按绝对年份无限增长；
  - 顶层文字列表有限且不循环；数字顶层的下级不能无限；文字顶层只有最后一条路径允许无限，结束时间随之变成无限；无限层只能是末层；
  - 特殊值可以覆盖下一层规则；数字下层有限范围在每个上级值下重复；
  - 线性坐标是「从开始时间第一个叶子起算」的叶子序号；
  - `minIndex` = 开始顶层第一个叶子；`maxIndex` = 结束顶层最后一个叶子（无限时为空）。

### 语义坐标、显示坐标与省略

- `linearIndex` / `stampFromIndex` 是**语义坐标**；`displayIndex` / `stampFromDisplayIndex` 是**显示坐标**，会压缩 `time.hidden` 里的完整时间点区间（留 1 个最小单位宽度的「⋯」带）。
- 所有时间轴定位、关键帧位置、刻度、拖动和跳转都使用显示坐标；省略区间里放关键帧会被保存前校验阻止。
- `periodStartForAxis` / `nextPeriodForAxis` / `nominalStep` / `formatAxisStamp` / `majorLabelForAxis` / `shortLabelForAxis` 是带坐标轴的版本；旧的无 axis 函数仍保留给普通格式与旧测试。
- `parseStampInput` 负责把输入文本按当前轴解析为时间点；`formatStamp` / `formatAxisStamp` 负责显示（含公元前与自定义文字值）。

`axis` 还会记录 `hidden`、`displayMinIndex`、`displayMaxIndex`；`app.ts` 用它判断是否需要重新定位视野。

### 函数一览

| 函数 | 作用 |
| --- | --- |
| `defaultUnits()` | 默认 `年-月-日` |
| `isCalendarUnits(units)` | 单位名是否像公历（只认 3 维和 6 维两种固定标签序列）；最终模式还要看 `time.mode` |
| `isLeapYear / daysInMonth / daysFromCivil / civilFromDays` | 公历基础运算 |
| `createAxis(units, stamps, { time })` | 建立坐标轴（含 kind、bases、min/max、time、hidden、displayMin/Max） |
| `linearIndex(stamp, axis)` | 时间点 → 语义坐标 |
| `stampFromIndex(index, axis)` | 语义坐标 → 合法时间点 |
| `displayIndex(stamp, axis)` / `stampFromDisplayIndex(index, axis)` | 语义坐标 ↔ 显示坐标（省略区间压缩） |
| `semanticToDisplayIndex` / `displayToSemanticIndex` / `hiddenDisplayRanges` | 显示轴换算与省略带位置 |
| `normalizeIndex(index, axis)` | 取整到合法时间点对应的坐标（点击/吸附用） |
| `clampStamp(stamp, units, bce?)` | 把任意向量夹成合法时间点（按单位名走日历或固定进制；日期夹到当月最后一天时支持公元前后） |
| `clampRadixStamp(stamp, units)` | 强制按固定单位上限夹取，不套用真实公历月长 |
| `compareStamps / sameStamp / stampKey` | 字典序比较、相等判断、Map/DOM key |
| `formatStamp(stamp, units, sep, bce?)` | `2010年11月1日` / `公元前300年1月1日` |
| `stepStamp(stamp, units, delta, bce?)` | 在最小单位上前后移动，自动进位 |
| `periodStart(stamp, dim, units, bce?)` | 对齐到某一维的周期起点（如「当月 1 日」） |
| `nextPeriod(stamp, dim, units, bce?)` | 跳到同一维的下一个周期起点（带进位、按真实月长） |
| `periodStartForAxis` / `nextPeriodForAxis` | 带自定义历法的周期推进 |
| `nominalStep(axis, dim)` | 某一维一格大约占多少坐标，用于决定刻度密度 |
| `formatAxisStamp` / `majorLabelForAxis` / `shortLabelForAxis` | 带自定义文字值、公元前的时间格式与刻度标签 |
| `parseStampInput(text, axis)` | 解析时间输入（公历/公元前/自定义文字/混合进制） |

| `unitsSignature` | 单位序列的稳定字符串签名 |
| `sortUniqueStamps` | 去重 + 升序 |

### custom.ts —— 自定义历法与历法校验

| 函数 | 作用 |
| --- | --- |
| `customLeafIndex(stamp, spec, time)` | 自定义历法时间点 → 从开始位置起算的叶子坐标 |
| `customStampFromLeafIndex(index, spec, time)` | 叶子坐标 → 时间点 |
| `customStartTop` / `customEndTop` / `customMaxLeafIndex` | 起点/终点/最大叶子（无限为 null） |
| `customStampIsValid` / `normalizeCustomStamp` | 校验/规范化自定义时间点 |
| `validateCustomCalendar(spec, time)` | 返回中文校验错误（顶层循环、文字列表、无限下级、月份/日期范围等） |
| `customPeriodStart` / `customNextPeriod` / `customNominalStep` | 自定义历法的刻度周期推进 |
| `customHiddenIntervals` | 把完整时间点省略区间换算成叶子坐标区间 |
| `customFormatStamp` / `customMajorLabel` / `customShortLabel` | 任意层的自定义文字值显示 |
| `parseCustomStampInput` | 按当前树和特殊分支解析自定义输入 |
| `customTopFirstStamp` / `customTopLastStamp` | 迁移 v5 顶层隐藏区间时取某个顶层值下的首/末完整时间点 |

> 刻度的生成必须用 `periodStart` / `nextPeriod` **逐周期推进**，不要用「步长 × 序号」乘法：后者在有上界维度回绕时会算错，日历模式下也会遇到月长不等。

## project.ts —— 「更新制」投影

`projectSections(doc, at)` 把「档案 + 时间点」折叠成那一刻的版面：

- 每个条目只看 `stamp <= at` 的版本，取其中最新的一版；
- 一版都还没出现的条目**不出现在版面**（不会显示未来内容）；
- 最新一版是 `removed: true` 的条目被跳过（隐藏）；
- 条目排序 = `doc.entries` 的顺序，不是首次出现时间。

| 函数 | 作用 |
| --- | --- |
| `revisionAt(entry, at)` | 取 `stamp <= at` 的最新版本；`at = null` 取全链最新 |
| `projectSections(doc, at)` | 版面数据：按 `Section.updatedAt` 倒序排列板块，附带 `hasNewer`、`revisionCount`、`firstStamp` |
| `keyframeStamps(doc)` | 时间轴上所有关键帧（有写入的时间点），升序去重 |
| `tagIsPending(tagAt, at)` | 游标严格晚于标签写入时间点时视为「待更新」 |
| `entryHasPendingTag(entry, at)` | 条目在当前时间点是否有待更新标签（侧栏圆点/跳转按钮用） |
| `entryHistory(entry)` | 某条目的完整版本历史，新的在前 |
| `recoverableEntriesAt(doc, sectionId, at)` | 当前时间点看不到、但整个时间线上存在的条目（隐藏/尚未出现，供「找回条目」） |
| `sectionMatchesTags(section, tags)` | 多选标签是**与**：必须同时命中全部标签；空筛选全通过 |
| `collectTags(doc)` | 正在被板块使用的标签 + 使用次数（侧栏「全部标签」用） |
| `knownTags(doc)` | 标签池 ∪ 置顶 ∪ 板块标签（**含闲置标签**，标签选择浮层用） |
| `idleTags(doc)` | 已创建但没有任何板块在用的标签 |

`hasNewer` 表示「当前时间点之后这个条目还改过」，版面借此提示「有更新」，但不提前展示内容。

## mutations.ts —— 纯函数改写

### 档案与标签

| 函数 | 语义 |
| --- | --- |
| `newArchive(name, units, time?)` | 建空档案（`version: 6`、标签池为空；可带 `meta.time`） |
| `renameArchive(doc, name)` | 改名，空名字保留原名 |
| `togglePinnedTag(doc, tag)` | 置顶/取消置顶；置顶时顺手把标签并入标签池 |
| `pruneIdleTags(doc)` | **唯一的删标签入口**：清掉没有板块在用的标签，并同步取消其置顶 |

### 板块

| 函数 | 语义 |
| --- | --- |
| `addSection(doc, {name, tags, note, noteSpans?, kind?, map?})` | 追加板块；文字板块缺省名为「新板块」、备注为「板块下不随时间线变化的内容」；`kind:"map"` 时名为「新地图」、带 `map.background`，并自动补「地图」标签；标签并入池；`noteSpans` 会按备注长度归一 |
| `updateSection(doc, id, patch)` | 就地改名称/标签/备注/备注格式/地图底图/头像，并更新 `Section.updatedAt`；`patch.avatar = null` 恢复默认头像；`patch.map` 会把板块变成地图并补「地图」标签；新标签并入池（只加不删）；**只改 `note` 而不带 `noteSpans` 时会清空旧格式**，防止区间错位 |
| `removeSection(doc, id)` | 删板块，连同它的所有条目（不可找回） |
| `duplicateSection(doc, id)` | 复制板块：名称加「（副本）」，标签/备注/头像/全部条目的全部版本深拷贝并换新 id；副本插在原板块后、条目插在原条目后；选中/展示由前端决定 |
| `reorderSectionEntries(doc, sectionId, orderedIds)` | 拖动排序：**只重排当前可见条目的槽位**，未来才出现/被隐藏的条目留在原位；同时更新板块 `updatedAt` |

`addSection` / `updateSection` 只往 `meta.tagPool` 里加，从板块移出标签只影响板块本身（变成闲置标签），这是「移出后能马上加回来」的实现基础。

### 条目与版本

| 函数 | 语义 |
| --- | --- |
| `addEntry(doc, sectionId, stamp, {title, body, spans?, images?, mapPos?, mapTargetSectionId?, mapRotation?, mapScale?, mapLayer?, mapShowLabel?})` | 新建条目并写入第一个版本，返回新 doc 与 entryId；`spans` 按 `body` 长度归一，图片/位置按输入保存；`mapTargetSectionId` 用于地图板块物件 |
| `saveRevision(doc, entryId, stamp, input)` | 在指定时间点写入新版本；**同一 stamp 是覆盖**，不会叠成两版；`images`/`mapPos`/`mapTargetSectionId`/`mapRotation`/`mapScale`/`mapLayer`/`mapShowLabel` 不传时继承该时间点可见的上一版（Word 导入用），传 `[]` 才是清空图片 |
| `removeEntryAt(doc, entryId, stamp)` | 在该时间点起隐藏；隐藏版本会带上当时的 title/body/spans，因此能原样找回 |
| `restoreEntryAt(doc, entryId, stamp)` | 在当前时间点写回一个可见版本（优先用隐藏时保留的内容与格式，并保留地图目标/位置/旋转/缩放/图层/标题显示状态） |
| `deleteRevisionAt(doc, entryId, stamp)` | 只删一个 stamp 的关键帧；删空则整个条目消失 |
| `deleteRevisionsAtStamps(doc, stamps)` | 批量删掉若干时间点上的全部条目版本；没有剩余版本的条目一并移除，并更新受影响板块时间 |
| `deleteEntryForever(doc, entryId)` | 彻底删除条目的全部版本（不可找回，UI 会二次确认） |
| `applyMatchedImport(doc, sectionId, stamp, plan)` | Word 匹配导入的落点：`note?` 更新备注、`updates` 逐条 `saveRevision`（entry id 不变）、`additions` 逐条 `addEntry`；**从不删/隐藏条目** |
| `findEntry(doc, entryId)` | 按 id 取条目 |

所有 `touch()` 过的函数都会更新 `meta.updatedAt`（现实时间），供档案库列表排序。

## match.ts —— Word 标题匹配

- `normalizeTitle()`：NFKC（全角转半角）、裁首尾、合并空白、小写，用于精确匹配。
- `titleSimilarity(a, b)`：紧凑标题（去空白、标点、符号）的字符二元组 Dice 系数；较短一侧至少 3 字的包含关系直接返回 0.9（避免「山铜」/「山铜城」这类泛词误连）；范围 0~1。
- `autoMatchTitles(left, right, threshold = 0.72)`：先精确、再相似，贪心 1:1；返回 `{ leftIndex, rightIndex, score, kind }`。
- 阈值 0.72 是「非常相似」的分界：4 字标题只差一个字（Dice 0.667）不会自动连，留给用户手动配对；包含关系（「山铜城」/「山铜城（首都）」）会连上。

## serialize.ts —— 存档解析与校验

- `serializeArchive(doc)` = `JSON.stringify(doc)`，不做压缩、不排序字段；写入 `version: 6`。
- `parseArchive(raw)` 返回 `ArchiveDoc | null`（结构对不上整份拒绝）：
  - 必须是 JSON 对象且 `version` 是 2、3、4、5 或 6、`meta.id` 是字符串，否则返回 `null`；v2/v3/v4/v5 读入后统一升级为 v6；
  - 板块缺 `id`/`name` 丢弃；条目缺 `id`/`sectionId`/`revisions` 丢弃；版本缺 `id`/`stamp` 丢弃；
  - 旧的 `folders`/`section.folderId` 字段直接忽略（文件夹功能已移除），不影响旧 v2/v3 存档读入；
  - 字段类型不对时给默认值（空标题/空正文/`removed: false`/`at: 0`）；`units` 非法时退回 `年-月-日`；
  - `spans` / `noteSpans` 缺失或损坏时按 `normalizeSpans()` 裁剪；空数组不写回对象（保持旧存档的干净形状）；
  - `section.avatar` 仅在 `data` 为 `data:image/` 且宽高有效时保留；`x/y` 夹到 0~1、`size` 夹到 0.05~1，`sourceImageId` 缺失时置空；损坏则丢弃头像，不拒绝整份存档；
  - `revision.mapRotation` 夹到 0~360、`revision.mapScale` 夹到 0.25~3、`revision.mapLayer` 取 >=0 的整数；非法则忽略（投影默认 0/1/0）；`mapShowLabel` 必须是布尔值才保留（投影默认 true）；`mapTargetSectionId` 必须是字符串且非空；
  - `tagPool` 缺失时从 `pinnedTags` + 板块标签补齐（兼容没有标签池的旧存档）；
  - `meta.time` 可选；存在时必须是合法结构（`mode`、`start`/`end`/完整时间点 `hidden`、通用历法树及其取值/特殊覆盖），自定义历法还会过 `validateCustomCalendar`；不合法的 `time` 会让整份存档被拒绝；v5 的年/月/日结构和顶层 `hidden` 会迁移成 v6；
  - 旧存档里的未知字段（例如更旧版本的 `section.tags`）被静默忽略；`kind` 不是 `"map"` 一律按文字板块处理；`kind:"map"` 且缺「地图」标签时读档自动补上。

## 测试

```powershell
npm run test          # node --test src/domain/*.test.ts src/ui/*.test.ts
```

| 文件 | 覆盖 |
| --- | --- |
| `time.test.ts` | 字典序、坐标一一对应、混合进制、年-季稠密性、公历闰年/月长/连续坐标、周期起点与进位、越界夹取 |
| `time-custom.test.ts` | 任意深度自定义历法、特殊覆盖、4 年循环/文字纪元/无限月、公元前跳 0、叶子坐标往返、完整时间点省略区间压缩、时间输入解析 |
| `marks.test.ts` | 重叠区间拆分、越界裁剪、相邻合并、空正文、纯链接片段、链接与格式重叠、零长度标签（临时/待更新）、格式/目标/标签比较 |
| `archive.test.ts` | 投影的「到了才出现」「后续更新」「累加」「同点覆盖」、关键帧、hasNewer、板块默认值、标签与、标签池/闲置标签、拖动排序、隐藏与找回、删关键帧、批量删除时间点并移除空条目、备注/正文格式随版本保留、临时标签转待更新、直接待更新标签、Word 匹配导入写新关键帧且不删条目、复制板块保留全部版本并深拷贝、参考存档往返（`STARRY_REFERENCE_ARCHIVE`） |
| `match.test.ts` | 标题归一化（NFKC/空白/大小写）、包含关系、相似度阈值、精确优先、1:1 与重名 |
| `version.test.ts` | 版本号按数字比较、前缀/后缀、空段与无效字符容错 |
| `serialize.test.ts` | 序列化往返一致、v2/v3/v4/v5→v6 迁移、任意层自定义历法与完整时间点省略区间往返、格式/引用/标签区间往返、图片/地图底图/坐标/板块物件（目标/旋转/缩放/图层/标题显示）往返、图片继承与清空、隐藏/找回保留地图字段、标签池回填、损坏存档拒绝、缺失字段容错 |

## 待办

领域层相关的待办（完整清单见 [`../../TODO.md`](../../TODO.md)）：

- [ ] 撤销 / 重做：改写函数已是纯函数，还缺一层命令栈与快照策略。
- [ ] 富文本继续扩展：字号、颜色、原生表格需要新的 `TextSpan` 字段或块级模型，并要写迁移；行内引用只支持板块，行内标签目前只有「临时 / 待更新」两种。地图目前有静态底图 + 板块物件（目标/位置/旋转/缩放），区域/图层待做。
- [ ] Word 列表编号：导入时把自动编号固化成正文文本（属于 `docx.rs`，但会影响条目正文的表示）。
- [ ] 更细的校验错误反馈：现在只有「整份拒绝 / 给默认值」两档，没有逐字段错误说明。

## 改动这一层时注意

- 改 `time.ts` 的坐标或进位，`time.test.ts` 与 `ui/timeline.test.ts` 必须一起过。
- 改投影语义，先看 `archive.test.ts` 里的例子，它们是需求文档。
- 不要在领域层引入 DOM/Tauri 依赖，否则测试与将来的复用都会断。
