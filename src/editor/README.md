# src/editor —— 富文本编辑组件

把原来的 `textarea` 换成 `contenteditable` 的编辑端：负责 **DOM ↔ `{ text, spans }`** 的来回转换，以及行内引用、行内标签、格式工具条这些编辑期行为。

这一层不依赖 `app.ts`：它只认识纯文本和 `TextSpan`，不认识“链接指向哪个板块”的业务含义（只存/读 `sectionId`），也不决定标签什么时候显示“待更新”（由传入的 `tagCursor` 和 `domain/time.ts` 的比较得出）。

> 本 README 只描述模块当前的功能与待办，不记录改动历史。

## 文件

| 文件 | 内容 |
| --- | --- |
| `rich-text.ts` | `RichTextEditor` 类、DOM 序列化/反序列化、格式/链接/标签操作、格式工具条与右键菜单的选区辅助 |

## 模型契约

```ts
interface RichTextValue {
  text: string;        // 纯文本，换行是 "\n"，缩进是 "\t"
  spans: TextSpan[];   // 不重叠的 UTF-16 半开区间，见 domain/marks.ts
}
```

`TextSpan` 的字段：`start / end / bold / italic / underline / strike / sectionId / tag / tagAt / imageId`。

- `sectionId`：这段文字是跳转到某个板块的行内引用；
- `tag`：零长度原子标签（`start === end`），`temporary` 过了 `tagAt` 显示“待更新”，`pending` 一直待更新；
- `imageId`：零长度原子图片，引用 `Revision.images` 里的图片 id；位置就是插入位置；
- 标签和图片都不占正文文字，`text` 里没有“临时/待更新”或图片占位字符。

## 公开 API

```ts
const editor = createRichTextEditor({
  className: "entry-card__body",   // 追加到根元素上的类名
  placeholder: "正文",
  ariaLabel: "条目正文",
  rows: 2,                          // 初始高度（按行数估）
  value: { text, spans },
  images: draft.images,              // 行内图片资产；没有 imageId 位置的旧图补到末尾
  onImageClick: (image) => { ... },  // 点击图片（通常是预览）
  onPickImages: (range, editor) => { ... },       // 右键「插入图片…」打开文件选择器
  onPasteImages: (files, range, editor) => { ... }, // Ctrl+V 粘贴剪贴板图片
  tagCursor: state.cursor,          // 给标签用；没有它就不能插标签
  onChange: (value) => { ... },     // 每次输入
  onCommit: (value) => { ... },     // blur 时
});
```

| 成员 | 作用 |
| --- | --- |
| `getValue()` | 把当前 DOM 序列化成 `{ text, spans }`（内部先跑 `normalizeSpans`） |
| `setValue(value)` | 用模型重建 DOM（切版本、载入旧版本时用） |
| `focus()` / `refresh()` | 聚焦 / 重新按内容长高 |
| `getSelection()` / `setSelection(start, end)` | 用 UTF-16 偏移读写选区，自动跳过标签 chip 的文字 |
| `captureSelectionRange()` | 保存当前 DOM Range（打开文件选择器前用，选区可能丢失） |
| `canInsertImage()` | 是否配置了插图回调（条目正文为 true，板块备注为 false） |
| `pickImage(savedRange?)` | 调用应用层的文件选择回调（右键「插入图片…」） |
| `insertImage(image, savedRange?)` | 在指定/当前选区处插入一行内图片 |
| `insertImages(images, savedRange?)` | 一次插入多张图片（Ctrl+V 多图共用一次 onChange） |
| `insertLink(sectionId, label?)` | 把选区包成 `.ref`；光标为空时插入 `label`（板块名）。跨行、与已有链接/标签相交、label 为空时返回 `false` |
| `updateLinkTarget(link, sectionId)` | 改已有链接的目标 |
| `selectLink(link)` | 选中整段链接显示文字（双击改名用） |
| `canInsertTag()` / `insertTag(kind)` / `removeTag(chip)` | 标签的插入与删除 |
| `format(cmd)` / `clearFormat()` | `bold` / `italic` / `underline` / `strike`；清除格式但保留 `.ref` 外壳 |
| `insertPlainText(text)` / `selectAll()` | 纯文本插入 / 全选 |
| `destroy()` | 解绑事件、从 WeakMap 注销 |

模块级辅助：`editorFromNode(node)`（从任意 DOM 节点找所属编辑器）、`refreshRichEditors(root)`（重绘后统一按内容长高）、`hideFormatToolbar()`。

## DOM 表示

编辑区根元素：`<div class="rich-editor inline-input inline-textarea …" contenteditable="true">`，带 `data-placeholder` 和 `data-empty`（空态占位符由 CSS 画）。

| 语义 | DOM |
| --- | --- |
| 粗体 / 斜体 / 下划线 / 删除线 | `<strong>` / `<em>` / `<u>` / `<s>`（也接受 `<b>` / `<i>` / `<del>`，序列化时归一） |
| 行内引用 | `<span class="ref" data-section-id="sec-…">显示文字</span>` |
| 行内标签 | `<span class="inline-tag inline-tag--pending\|inline-tag--temporary" data-tag="pending\|temporary" data-tag-at="2010-11-1" data-tag-state="…">待更新</span>` |
| 行内图片 | `<img class="rich-editor__inline-image" data-image-id="img-…" contenteditable="false" draggable="false">` |
| 末尾换行占位 | `<br data-sentinel="1">`（保证结尾的空行能落进 `text`） |
| 块级结构 | 一律拍平成换行，不保留段落标签（`BLOCK_TAGS` 集合决定哪些标签算换行） |

序列化时 `inline-tag` 的子节点会被跳过，chip 只在对应位置生成一个零长度 `TextSpan`；行内图片生成 `imageId` 零长度片段（图片资产仍由 `Revision.images` 保存）；`.ref` 的文字照常进入 `text`，`sectionId` 挂在它覆盖的片段上。

## 输入行为

- **Tab / Shift+Tab**：Tab 插入真正的 `\t`（`.rich-editor { tab-size: 16 }`，14px 字体下视觉约 4 个汉字宽）；Shift+Tab 删除光标前的制表符或最多 4 个空格。单行输入框的 Tab 仍是切换焦点。
- **Enter / 多行粘贴**：用 `Range` 直接插入文本节点（配合 `white-space: pre-wrap`），不依赖 `execCommand('insertText', '\n')` 生成的 `<div>/<br>`，否则空行数会算错。**末尾换行/空内容时必须在最后留一个 `<br data-sentinel="1">`**，否则浏览器不渲染最后一行、Backspace 会删前一个字；文本不再以换行结尾时移除占位，并清掉浏览器补的无标记尾部 `<br>`（删除末行字符时的光标占位），序列化跳过 sentinel。单行输入仍用 `execCommand("insertText")` 保留浏览器原生撤销。
- **快捷键**：`Ctrl+B` / `Ctrl+I` / `Ctrl+U` 加粗/斜体/下划线，`Ctrl+Shift+X` 删除线。
- **复制 / 粘贴图片**：`copy` 事件把 `.inline-tag` chip 替换成当前文字（`临时` / `待更新`）再写剪贴板，粘贴回来是纯文本，不会还原成标签；`paste` 事件若发现 `clipboardData.items/files` 里有 `image/*` 文件，会拦截文本粘贴并回调 `onPasteImages`（截图/QQ/微信的剪贴板图片都走这里）。
- **格式工具条**：全局单例 `#format-toolbar`，只在选区非空且落在同一个 `.rich-editor` 内时出现；滚动、resize、切板块/时间点、焦点移出编辑器时关闭。按 `data-format` 调 `format()`。
- **高度**：只增不减（`refresh()` 读 `scrollHeight` 后只往上调），避免靠近底部输入时版面跳动；缩短要等下次重建编辑器。

## 标签的状态

`temporary` 标签在 `tagCursor` 严格晚于 `tagAt` 时渲染成“待更新”（`inline-tag--pending`），回到写入时间点又显示“临时”。`pending` 一直待更新。**状态是渲染时派生的，不写进存档**；`data-tag-state` 只是给样式/测试看的。

## 生命周期与约定

- 编辑器实例存在 `WeakMap<HTMLElement, RichTextEditor>` 里，`editorFromNode()` 沿 DOM 往上找 `.rich-editor`。
- 版面重绘后调 `refreshRichEditors(boardEl)`，让新编辑器按内容长高。
- 进入模型的永远是 `{ text, spans }`，**不要把 HTML 写进 `Revision.body`**；图片本体仍存 `Revision.images`，`spans[].imageId` 只存位置；`spans` 必须先过 `normalizeSpans()`。
- 选区偏移统一用 UTF-16 偏移；内部用 `countTextOutsideTags()` / `pointAtOffset()` 跳过 chip 文字，否则链接插入、右键恢复选区会偏。
- 链接目标只存 `sectionId`，点击语义（单击放光标、`Ctrl+点击` 跳转、双击改名）由 `app.ts` 的事件委托决定，不在本模块里。

## 待办

- [ ] 更多行内格式：字号、颜色、高亮、链接到条目/外部 URL（需要给 `TextSpan` 加字段并写迁移）。
- [ ] 粘贴保留源格式（现在粘贴按纯文本处理）。
- [ ] 原生撤销对“Range 直接插文本节点”的操作可能不完整；等命令栈做撤销/重做时统一处理。
- [ ] 行内图片的缩放/拖拽调整大小（目前只按 CSS 限制最大宽高）。
- [ ] 原生表格（块级模型，不是行内片段）。
- [ ] 移动端/输入法组合输入（IME）下的极端选区情况还没有专门测试。

## 测试

编辑器的 DOM 行为没有自动化测试（UI 只能在桌面窗口里肉眼验证）；它依赖的纯逻辑在 `src/domain/marks.test.ts` 覆盖：区间拆分/合并、越界裁剪、链接与格式重叠、零长度标签、`spansEqual`。
