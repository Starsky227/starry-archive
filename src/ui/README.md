# src/ui —— 时间轴组件

窗口底部那条时间轴的全部实现：固定居中的播放头、自动换档的三层刻度、平移/缩放/吸附、关键帧跳转。

组件是一个普通的 TypeScript 类 `Timeline`，不依赖框架，只认识 `domain/time.ts` 的坐标数学和三个 DOM 容器。

> 本 README 只描述模块当前的功能与待办，不记录改动历史。

## 文件

| 文件 | 内容 |
| --- | --- |
| `timeline.ts` | `Timeline` 类 + 纯函数 `chooseTiers` / `collectTickMarks` / `majorLabel` / `shortLabel` |
| `timeline.test.ts` | 刻度换档、边界补画、占位去重、标签递增等回归测试 |

## DOM 契约

`app.ts` 在构造时传入：

```ts
new Timeline(
  {
    viewport: #timeline-viewport,   // 可拖动的视窗（拖动平移、滚轮缩放都绑在这里）
    ticks:    #timeline-ticks,      // 刻度与关键帧的容器，每帧整体替换
    playhead: .timeline__playhead,  // 居中的播放头，只是视觉元素
  },
  { axis, units, keyframes },
  (stamp) => { /* 游标变化回调，app.ts 用它刷新版面 */ },
);
```

刻度元素类名：`tick tick--major|fine|minor`、`tick__label`、`timeline__void`（档案之外死区）、`timeline__void-label`、`timeline__break`（省略时间段的「⋯」标记）、`keyframe > .keyframe__dot`。

## 对外 API

| 方法 | 作用 |
| --- | --- |
| `new Timeline(els, doc, onCursor)` | 绑定事件并请求首帧 |
| `setDocument(doc)` | 文档变化时更新；坐标轴（进制/开始结束/省略区间/历法）变了就按时间点重新换算显示坐标，避免视野跳动 |
| `reset(doc, cursor, maxPx?)` | 打开档案时调用：缩放适配关键帧、视野对准游标；`maxPx` 可限制适配后的最大刻度宽度（冻结时间小窗用 90px） |
| `goTo(stamp)` | 把某个时间点移到正中（关键帧点击、时间轴关键帧导航）；受关键帧附近的可平移范围限制 |
| `goToExact(stamp)` | 跳转用：只按轴线的 min/max 限制视野，不受关键帧/拖动范围限制；时间轮盘跳转使用它 |
| `step(delta)` | 在最小单位上前进/后退 N 格（键盘 ←/→） |
| `zoom(direction)` | 1.4 倍放大 / 缩小（按钮、Ctrl +/-） |
| `fit()` | 缩放到刚好看到全部关键帧，并把视野中心放到关键帧跨度中点 |

## 内部状态

| 字段 | 含义 |
| --- | --- |
| `px` | 一个显示坐标（最小时间单位）占多少像素，手动缩放范围 `0.002 ~ 400`，初值 14；打开/适配默认最多 200 |
| `centerIndex` | 视野中心（播放头）的显示坐标，可以不是整数（滚动/拖动过程中）；显示坐标已由省略区间压缩 |
| `centerStamp` | 上一次渲染中心对应的合法时间点，用于进制变化后重新定位 |
| `emittedKey` | 上一次通过 `onCursor` 抛出的时间点 key，去重避免每帧都触发重渲染 |
| `frame` | `requestAnimationFrame` 句柄，合并同一帧内的多次渲染请求 |
| `drag` | 拖动状态 `{ startX, startCenter }` |

## 渲染流程

1. 视窗宽度 `width`，半宽 `half`；左侧坐标 `leftIndex = centerIndex - half / px`，右侧同理。
2. 若 `axis.displayMinIndex > leftIndex`，先画一块 `timeline__void` 死区（宽度夹到视窗宽），够宽时写「档案之外」。
3. `chooseTiers(axis, px)` 选出三层刻度层级，按「粗 → 细」依次 `collectTickMarks`，已占用的坐标记进 `taken` 跳过，因此同一时刻只会出现一块刻度。
4. 省略区间：`hiddenDisplayRanges(axis)` 给出的显示坐标处画 `.timeline__break`「⋯」；刻度会跳过落在隐藏语义区间的周期，关键帧不允许落在省略区间内。
5. 关键帧：每个有写入的时间点用 `displayIndex(stamp, axis)` 画圆点，悬停显示 `formatAxisStamp`；点击（`pointerdown`）直接 `goTo`，并阻止拖动事件。
6. **整体替换** `#timeline-ticks` 的子节点（`replaceChildren`），不做增量 diff —— 一帧最多 400 块刻度，实测够快。
7. 用 `stampFromDisplayIndex` 把 `centerIndex` 归一化成时间点，key 变化时回调 `onCursor`。

## 刻度换档（`chooseTiers`）

- 每一维的「一格占多少像素」= `nominalStep(axis, dim) * px`。
- 从最细维度往粗找，第一个 `>= 88px` 的维度作**主刻度**（带「上一级」标签，如 `2010年11月`）。
- 主刻度的下一维若 `>= 46px` 作**细刻度**（只带短标签，如 `11月`）。
- 再下一维若 `>= 14px` 作**微刻度**（只有短线，没有文字）。
- 放大到最细一维的间距也够时，最细维度自己会成为主刻度，这样「季」也能看到标签。
- 单维档案（如「页」）的主刻度标签不带上一级。

## 平移、缩放与吸附

- **滚轮**：只缩放时间轴，以播放头/中心为锚点，当前时间不变；`px *= exp(-deltaY * 0.0015)` 并夹到 `0.002 ~ 200`，`passive: false` 阻止页面滚动；不触发吸附。横向滚轮退化为 `deltaX`。
- **拖动**：`pointerdown` 时 `setPointerCapture` 记录起点，`pointermove` 反向平移，`pointerup` / `pointercancel` 立即吸附。没有 keyframes 且没有显式结束时间时，视野上界不设 `dataMax + pad` 限制，避免新建 YMD 档案的当天初始游标被拖回起点附近。
- **吸附**：把 `centerIndex` 取整（即对齐到最小时间单位），再夹取一次；位置没变就不重绘。
- **活动范围**：左边界 = `axis.displayMinIndex`（拖不进「档案之外」）；有结束时间时右边界 = `axis.displayMaxIndex`，否则为最后一个关键帧 + max(3 屏, 10) 个显示坐标；没有关键帧时右边界从 `displayMinIndex` 起算。
- **适配**：`fitPx = 视窗宽 / 关键帧跨度 / 1.15`，关键帧少于两个时不做缩放；打开/适配默认最多 200px，`reset` 的 `maxPx` 可再封顶（冻结时间小窗传 90px），手动缩放可达 400px。

## 刻度收集（`collectTickMarks`）

从「包含左边界那一刻所在周期的起点」开始（`periodStartForAxis`），每步用 `nextPeriodForAxis` 推进到下一周期，直到越过右边界 + 1。坐标使用 `displayIndex` / `stampFromDisplayIndex`，隐藏区间里的周期跳过。最多 400 块（`MAX_TICKS`）防止极端缩放死循环；若某一步显示坐标不增（进制异常）就停下来。

> 不要改成「起点 + 步长 × i」：在混合进制回绕和真实月长下会算错位置，早期版本因此漏画过最左边的刻度。

## 测试

`timeline.test.ts` 覆盖：4季/2年边界补画、粗刻度占位后只留一块、放大时「季」成为主轴、中等缩放「年 + 季」两层、缩小时仍画细刻度、年刻度文字不回绕、年月日放大后主轴落到「日」。

```powershell
node src/ui/timeline.test.ts     # 也可 npm run test
```

## 待办

- [ ] 触屏/触控板双指缩放：现在只有滚轮、拖动、`Ctrl +` / `Ctrl -` 和「适配」按钮。
- [ ] 关键帧目前只能点击跳转，没有「拖动关键帧改时间点」的入口（改 stamp 会影响版本链，需要先定交互语义）。
- [ ] 时间轴没有「跳到上一个/下一个关键帧」的快捷键（现在 `←`/`→` 是最小单位步进）。

## 约定

- 组件的输入只有 `TimelineDocument`（`axis` + `units` + `keyframes`）与 `onCursor` 回调；不要让它直接读写 `ArchiveDoc`。
- 时间数学一律走 `domain/time.ts`，组件内只做坐标 ↔ 像素换算。
