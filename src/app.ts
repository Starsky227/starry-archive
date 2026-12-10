/**
 * 应用主控：档案库 ↔ 档案主页，时间轴游标驱动整个版面。
 *
 * 数据流：任何改动 → 不可变的 ArchiveDoc → 立刻投影出「当前时间点的版面」→ 渲染；
 * 落盘是防抖的，界面不等 IO。
 *
 * 存档两种形态：
 *  - 库内存档：存在应用数据目录的 archives/ 下（新建档案走这条）
 *  - 外部文件：通过「打开存档…」或双击关联文件打开的 .stararchive，改动直接写回原文件
 */

import { open as openFileDialog, save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

import {
  NEW_SECTION_NAME,
  NEW_SECTION_NOTE,
  addEntry,
  addSection,
  deleteEntryForever,
  deleteRevisionAt,
  findEntry,
  newArchive,
  newId,
  pruneIdleTags,
  removeEntryAt,
  removeSection,
  reorderSectionEntries,
  restoreEntryAt,
  saveRevision,
  togglePinnedTag,
  updateSection,
} from "./domain/mutations.ts";
import {
  collectTags,
  entryHasPendingTag,
  entryHistory,
  idleTags,
  keyframeStamps,
  knownTags,
  projectSections,
  recoverableEntriesAt,
  revisionAt,
  sectionMatchesTags,
  type ProjectedEntry,
  type ProjectedSection,
} from "./domain/project.ts";
import { spansEqual } from "./domain/marks.ts";
import {
  UNIT_PRESETS,
  compareStamps,
  createAxis,
  defaultUnits,
  formatStamp,
  sameStamp,
} from "./domain/time.ts";
import type {
  ArchiveDoc,
  Entry,
  Section,
  Stamp,
  TextSpan,
  TimeUnit,
} from "./domain/types.ts";
import {
  createRichTextEditor,
  editorFromNode,
  hideFormatToolbar,
  refreshRichEditors,
  type RichTextEditor,
} from "./editor/rich-text.ts";
import {
  exportDocxFile,
  importDocxFile,
  textRuns,
  type DocxContent,
  type DocxExportContent,
} from "./docx.ts";
import { Timeline, type TimelineDocument } from "./ui/timeline.ts";
import {
  archiveStorageDir,
  isTauri,
  listStoredArchives,
  openArchiveFolder,
  readArchiveDoc,
  readArchiveFile,
  removeArchiveDoc,
  startupArchivePath,
  writeArchiveDoc,
  writeArchiveFile,
  type StoredArchive,
} from "./storage.ts";

/* ---------- 取元素 ---------- */

function must<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`页面缺少元素：${selector}`);
  return el;
}

const menubarPathEl = must<HTMLElement>("#menubar-path");
const screenPicker = must<HTMLElement>("#screen-picker");
const screenArchive = must<HTMLElement>("#screen-archive");
const archiveGrid = must<HTMLElement>("#archive-grid");
const pickerEmpty = must<HTMLElement>("#picker-empty");
const storagePathEl = must<HTMLElement>("#storage-path");
const btnNewArchive = must<HTMLButtonElement>("#btn-new-archive");

const btnBack = must<HTMLButtonElement>("#btn-back");
const archiveTitleEl = must<HTMLElement>("#archive-title");
const archiveUnitsEl = must<HTMLElement>("#archive-units");
const btnAddSection = must<HTMLButtonElement>("#btn-add-section");
const btnSaveArchive = must<HTMLButtonElement>("#btn-save-archive");

const timelineCursorEl = must<HTMLElement>("#timeline-cursor");
const timelineModeEl = must<HTMLElement>("#timeline-mode");
const btnLatest = must<HTMLButtonElement>("#btn-latest");
const btnZoomIn = must<HTMLButtonElement>("#btn-zoom-in");
const btnZoomOut = must<HTMLButtonElement>("#btn-zoom-out");
const btnFit = must<HTMLButtonElement>("#btn-fit");

const pinnedTagsEl = must<HTMLElement>("#pinned-tags");
const btnAllTags = must<HTMLButtonElement>("#btn-all-tags");
const sectionListEl = must<HTMLUListElement>("#section-list");
const sectionSearchEl = must<HTMLInputElement>("#section-search");
const boardEl = must<HTMLElement>("#board");

const archiveDialog = must<HTMLDialogElement>("#archive-dialog");
const archiveForm = must<HTMLFormElement>("#archive-form");
const archiveNameEl = must<HTMLInputElement>("#archive-name");
const archiveCancel = must<HTMLButtonElement>("#archive-cancel");
const unitRowsEl = must<HTMLElement>("#unit-rows");
const btnAddUnit = must<HTMLButtonElement>("#btn-add-unit");
const unitPreviewEl = must<HTMLElement>("#unit-preview");
const unitPresetsEl = must<HTMLElement>("#unit-presets");

const confirmDialog = must<HTMLDialogElement>("#confirm-dialog");
const confirmTextEl = must<HTMLElement>("#confirm-text");
const confirmOk = must<HTMLButtonElement>("#confirm-ok");
const confirmAlt = must<HTMLButtonElement>("#confirm-alt");
const confirmCancel = must<HTMLButtonElement>("#confirm-cancel");

const aboutDialog = must<HTMLDialogElement>("#about-dialog");
const aboutVersions = must<HTMLElement>("#about-versions");
const aboutClose = must<HTMLButtonElement>("#about-close");

const tagsPopover = must<HTMLElement>("#tags-popover");
const tagsSearchEl = must<HTMLInputElement>("#tags-search");
const tagsListEl = must<HTMLUListElement>("#tags-list");
const tagsCountEl = must<HTMLElement>("#tags-count");
const tagsCloseBtn = must<HTMLButtonElement>("#tags-close");
const sidebarEl = must<HTMLElement>(".sidebar");

const sectionTagPicker = must<HTMLElement>("#section-tag-picker");
const sectionTagSearchEl = must<HTMLInputElement>("#section-tag-search");
const sectionTagListEl = must<HTMLUListElement>("#section-tag-list");
const sectionTagCountEl = must<HTMLElement>("#section-tag-count");
const sectionTagCleanBtn = must<HTMLButtonElement>("#section-tag-clean");
const sectionTagCloseBtn = must<HTMLButtonElement>("#section-tag-close");

const sectionMenu = must<HTMLElement>("#section-menu");
const newSectionMenu = must<HTMLElement>("#new-section-menu");
const entryJump = must<HTMLElement>("#entry-jump");
const entryJumpList = must<HTMLUListElement>("#entry-jump-list");
const entryMenu = must<HTMLElement>("#entry-menu");
const entryPicker = must<HTMLElement>("#entry-picker");
const entryPickerList = must<HTMLUListElement>("#entry-picker-list");

const contextMenu = must<HTMLElement>("#context-menu");
const inlineTagPickerEl = must<HTMLElement>("#tag-picker");
const pendingJumpBtn = must<HTMLButtonElement>("#pending-jump");
const linkDialog = must<HTMLDialogElement>("#link-dialog");
const linkDialogTitle = must<HTMLElement>("#link-dialog-title");
const linkSearchEl = must<HTMLInputElement>("#link-search");
const linkTagFilterEl = must<HTMLElement>("#link-tag-filter");
const linkListEl = must<HTMLUListElement>("#link-list");
const linkCountEl = must<HTMLElement>("#link-count");
const linkCancelBtn = must<HTMLButtonElement>("#link-cancel");
const linkPreview = must<HTMLElement>("#link-preview");
const linkPreviewTitle = must<HTMLElement>("#link-preview-title");
const linkPreviewTags = must<HTMLElement>("#link-preview-tags");
const linkPreviewBody = must<HTMLElement>("#link-preview-body");
const linkPinBtn = must<HTMLButtonElement>("#link-pin");
const linkCloseBtn = must<HTMLButtonElement>("#link-close");
const linkOpenBtn = must<HTMLButtonElement>("#link-open");

/* ---------- 状态 ---------- */

/**
 * 条目编辑缓冲。
 *
 * 草稿绑定「开始编辑时的那个时间点」：在 3 日改的内容即使还没保存，拖到 1 日也不会跟过去；
 * 1 日显示的仍是 1 日自己的版本。保存时按各自绑定的时间点写回。
 * 新建条目同样绑定创建时的时间点。板块本身不参与时间旅行，改名/标签/备注直接写进文档。
 */
interface EntryDraft {
  /** 已有条目的 id；新建条目为 null。 */
  entryId: string | null;
  /** 新条目的临时 key，渲染后用来聚焦。 */
  key: string;
  sectionId: string;
  /** 这份改动要写进的时间点。 */
  stamp: Stamp;
  title: string;
  body: string;
  /** 正文的行内格式（粗体/斜体等），与 body 一起保存。 */
  spans: TextSpan[];
}

/** 右键菜单里保存的文本选区；选完板块后要恢复它。 */
interface LinkSelection {
  editor: RichTextEditor;
  start: number;
  end: number;
  /** 右键落在已有链接上时，指向那个 .ref。 */
  link: HTMLElement | null;
  /** 右键落在行内标签上时，指向那个 .inline-tag。 */
  tag: HTMLElement | null;
}

interface LinkPickerState extends LinkSelection {
  mode: "insert" | "change";
  currentSectionId: string | null;
}

interface LinkPreviewState {
  sectionId: string;
  pinned: boolean;
  anchor: HTMLElement;
}

interface TagPickerState {
  editor: RichTextEditor;
  start: number;
  end: number;
}

interface State {
  archives: StoredArchive[];
  doc: ArchiveDoc | null;
  /** 非空表示当前编辑的是外部存档文件，写回这个路径。 */
  externalPath: string | null;
  cursor: Stamp;
  /** 当前正在看的板块；null 表示还没选，版面留空。 */
  activeSectionId: string | null;
  /** 选中的标签（可多选）；板块必须同时具备全部选中标签才算命中。 */
  tagFilter: string[];
  /** 板块搜索框内容。 */
  sectionQuery: string;
  unitDraft: TimeUnit[];
  drafts: EntryDraft[];
  /** 正在给哪个板块挑标签；trigger 用于给浮层定位。 */
  tagPicker: { sectionId: string; trigger: HTMLElement } | null;
  /** 顶栏「＋ 板块」的菜单。 */
  newSectionMenu: { trigger: HTMLElement } | null;
  /** 正在打开哪个板块的三点菜单；trigger 用于定位。 */
  sectionMenu: { sectionId: string; trigger: HTMLElement } | null;
  /** 板块内快速跳转/排序浮层。 */
  entryJump: { sectionId: string; trigger: HTMLElement } | null;
  /** 条目的三点菜单。 */
  entryMenu: { entryId: string; sectionId: string; trigger: HTMLElement } | null;
  /** (+条目 ▾) 的找回条目浮层。 */
  entryPicker: { sectionId: string; trigger: HTMLElement } | null;
  /** 正在等待选择板块的引用操作。 */
  linkPicker: LinkPickerState | null;
  /** 引用板块弹窗里的标签筛选（局部状态，不改侧栏筛选）。 */
  linkPickerTags: string[];
  /** 当前悬停/固定的板块浮窗。 */
  linkPreview: LinkPreviewState | null;
  /** 当前打开的文本右键菜单对应的选区。 */
  textMenu: LinkSelection | null;
  /** 当前打开的「插入标签」浮窗。 */
  inlineTagPicker: TagPickerState | null;
}

const state: State = {
  archives: [],
  doc: null,
  externalPath: null,
  cursor: [1, 1, 1],
  activeSectionId: null,
  tagFilter: [],
  sectionQuery: "",
  unitDraft: defaultUnits(),
  drafts: [],
  tagPicker: null,
  sectionMenu: null,
  newSectionMenu: null,
  entryJump: null,
  entryMenu: null,
  entryPicker: null,
  linkPicker: null,
  linkPickerTags: [],
  linkPreview: null,
  textMenu: null,
  inlineTagPicker: null,
};

/** 正在拖拽的板块 id（HTML5 DnD 的 dragover 阶段读不到 dataTransfer）。 */
let draggingSectionId: string | null = null;

const timeline = new Timeline(
  {
    viewport: must<HTMLElement>("#timeline-viewport"),
    ticks: must<HTMLElement>("#timeline-ticks"),
    playhead: must<HTMLElement>(".timeline__playhead"),
  },
  { axis: createAxis(defaultUnits()), units: defaultUnits(), keyframes: [] },
  (stamp) => {
    state.cursor = stamp;
    renderView();
  },
);

/* ---------- 小工具 ---------- */

/** 中文按拼音、西文按字母、数字按大小，用于全部标签的「首字母」顺序。 */
const tagCollator = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });

/**
 * 模糊匹配打分：前缀命中 0，包含命中按出现位置加权，拆散的子序列命中 1000+。
 * 完全不匹配返回 null。分数越低越靠前。
 */
function fuzzyScore(text: string, needle: string): number | null {
  const hay = text.toLocaleLowerCase();
  const target = needle.toLocaleLowerCase();
  if (!target) return 0;

  const at = hay.indexOf(target);
  if (at >= 0) return at === 0 ? 0 : 100 + at;

  let cursor = 0;
  let gaps = 0;
  for (const ch of target) {
    const found = hay.indexOf(ch, cursor);
    if (found < 0) return null;
    gaps += found - cursor;
    cursor = found + ch.length;
  }
  return 1000 + gaps;
}

/** 空格分隔的多个关键词需全部命中；结果先按匹配度、再按首字母排序。 */
function filterTagsByQuery<T extends { tag: string }>(tags: readonly T[], raw: string): T[] {
  const tokens = raw.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [...tags];

  const scored: { item: T; score: number }[] = [];
  for (const item of tags) {
    let score = 0;
    let matched = true;
    for (const token of tokens) {
      const part = fuzzyScore(item.tag, token);
      if (part === null) {
        matched = false;
        break;
      }
      score += part;
    }
    if (matched) scored.push({ item, score });
  }

  scored.sort((a, b) => a.score - b.score || tagCollator.compare(a.item.tag, b.item.tag));
  return scored.map((entry) => entry.item);
}

function unitsLabel(units: readonly TimeUnit[]): string {
  return units.map((unit) => unit.label).join("-");
}

function inlineInput(className: string, value: string, placeholder: string): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "text";
  input.className = `inline-input ${className}`;
  input.value = value;
  input.placeholder = placeholder;
  input.spellcheck = false;
  return input;
}

function formatWallTime(ms: number): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

function pendingDot(): HTMLElement {
  const dot = document.createElement("span");
  dot.className = "pending-dot";
  dot.title = "有待更新标签";
  dot.setAttribute("aria-label", "有待更新标签");
  return dot;
}

function showToast(text: string): void {  const toast = document.createElement("div");
  toast.className = "toast";
  toast.textContent = text;
  document.body.append(toast);
  window.setTimeout(() => toast.classList.add("toast--out"), 2200);
  window.setTimeout(() => toast.remove(), 2800);
}

/**
 * 同一时刻只允许一个确认框。
 * 连着来第二个请求时，先让上一个以「取消」收场 —— 否则它的调用方会永远等不到结果，
 * 而关闭窗口又是在 preventDefault 之后等确认框，一旦等到死就表现为「点 X 没反应」。
 */
type ConfirmChoice = "ok" | "alt" | "cancel";

interface ConfirmOptions {
  ok?: string;
  alt?: string | null;
  cancel?: string;
  okTone?: "primary" | "danger" | "normal";
  altTone?: "primary" | "danger" | "normal";
}

interface PendingConfirm {
  resolve: (value: ConfirmChoice) => void;
  cleanup: () => void;
}

let pendingConfirm: PendingConfirm | null = null;

function toneClass(tone: ConfirmOptions["okTone"]): string {
  if (tone === "primary") return "btn btn--primary";
  if (tone === "normal") return "btn";
  return "btn btn--danger";
}

function settleConfirm(value: ConfirmChoice): void {
  const pending = pendingConfirm;
  if (!pending) return;
  pendingConfirm = null;
  pending.cleanup();
  if (confirmDialog.open) confirmDialog.close();
  pending.resolve(value);
}

function askChoice(text: string, options: ConfirmOptions = {}): Promise<ConfirmChoice> {
  if (pendingConfirm) settleConfirm("cancel");

  confirmTextEl.textContent = text;
  confirmOk.textContent = options.ok ?? "确定";
  confirmOk.className = toneClass(options.okTone);
  confirmCancel.textContent = options.cancel ?? "取消";
  confirmAlt.hidden = !options.alt;
  if (options.alt) {
    confirmAlt.textContent = options.alt;
    confirmAlt.className = toneClass(options.altTone);
  }

  try {
    confirmDialog.showModal();
  } catch (err) {
    console.error("确认框打不开", err);
    return Promise.resolve("cancel");
  }

  return new Promise((resolve) => {
    const onOk = () => settleConfirm("ok");
    const onAlt = () => settleConfirm("alt");
    const onCancel = () => settleConfirm("cancel");

    confirmOk.addEventListener("click", onOk);
    confirmAlt.addEventListener("click", onAlt);
    confirmCancel.addEventListener("click", onCancel);
    confirmDialog.addEventListener("cancel", onCancel);

    pendingConfirm = {
      resolve,
      cleanup: () => {
        confirmOk.removeEventListener("click", onOk);
        confirmAlt.removeEventListener("click", onAlt);
        confirmCancel.removeEventListener("click", onCancel);
        confirmDialog.removeEventListener("cancel", onCancel);
      },
    };
  });
}

function askConfirm(text: string, okLabel = "确定"): Promise<boolean> {
  return askChoice(text, { ok: okLabel }).then((choice) => choice === "ok");
}

function setScreen(name: "picker" | "archive"): void {
  screenPicker.hidden = name !== "picker";
  screenArchive.hidden = name !== "archive";
  if (name === "picker") menubarPathEl.textContent = "";
  updateMenuState();
}

/* ---------- 落盘 ---------- */

let saveTimer: number | undefined;
let saving = false;

function persist(): void {
  if (!state.doc) return;
  if (saveTimer !== undefined) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    void flush();
  }, 250);
}

async function flush(): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  if (saving) {
    persist();
    return;
  }

  saving = true;
  try {
    if (state.externalPath) await writeArchiveFile(state.externalPath, doc);
    else await writeArchiveDoc(doc);
  } catch (err) {
    console.error("保存档案失败", err);
    await askConfirm("档案保存失败，可能是目标文件或目录没有写权限。", "知道了");
  } finally {
    saving = false;
  }
}

/* ---------- 档案库 ---------- */

async function refreshPicker(): Promise<void> {
  state.archives = await listStoredArchives();
  renderPicker();
}

function renderPicker(): void {
  archiveGrid.replaceChildren();
  pickerEmpty.hidden = state.archives.length > 0;

  for (const item of state.archives) {
    const card = document.createElement("article");
    card.className = "archive-card";
    card.tabIndex = 0;

    const name = document.createElement("h2");
    name.className = "archive-card__name";
    name.textContent = item.name;

    const meta = document.createElement("p");
    meta.className = "archive-card__meta";
    meta.textContent = `最后修改 ${formatWallTime(item.updatedAt)}`;

    const del = document.createElement("button");
    del.type = "button";
    del.className = "icon-btn archive-card__del";
    del.title = "删除档案";
    del.textContent = "🗑";
    del.addEventListener("click", async (event) => {
      event.stopPropagation();
      await deleteArchive(item);
    });

    card.append(name, meta, del);
    card.addEventListener("click", () => {
      void openLibraryArchive(item.id);
    });
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void openLibraryArchive(item.id);
      }
    });

    archiveGrid.append(card);
  }
}

async function deleteArchive(item: StoredArchive): Promise<void> {
  const ok = await askConfirm(`删除档案《${item.name}》？这会删掉整个文件，无法撤销。`, "删除");
  if (!ok) return;

  await removeArchiveDoc(item.id);
  await refreshPicker();
}

/** 打开库内存档。 */
async function openLibraryArchive(id: string): Promise<void> {
  const doc = await readArchiveDoc(id);
  if (!doc) {
    await askConfirm("档案读取失败，文件可能已损坏。", "知道了");
    return;
  }
  await openDocument(doc, null);
}

/** 打开一份文档（库内或外部文件）。 */
async function openDocument(doc: ArchiveDoc, externalPath: string | null): Promise<void> {
  state.doc = doc;
  state.externalPath = externalPath;
  state.activeSectionId = null;
  state.tagFilter = [];
  state.sectionQuery = "";
  sectionSearchEl.value = "";
  state.drafts = [];
  state.entryJump = null;
  state.entryMenu = null;
  state.entryPicker = null;
  state.newSectionMenu = null;
  state.linkPicker = null;
  state.linkPickerTags = [];
  state.linkPreview = null;
  state.textMenu = null;
  state.cursor = initialCursor(doc);

  draggingSectionId = null;
  document.body.classList.remove("is-section-dragging");
  boardEl.classList.remove("is-section-drop-target");

  closeLinkDialog(false);
  closeTextContextMenu();
  closeTagPicker();
  closeLinkPreview();
  hidePendingJump();
  hideFormatToolbar();
  setScreen("archive");
  timeline.reset(timelineDocument(doc), state.cursor);
  renderView();
  updatePathLabel();
}

/** 打开档案时的默认游标：有内容就停在最新关键帧。 */
function initialCursor(doc: ArchiveDoc): Stamp {
  const keyframes = keyframeStamps(doc);
  if (keyframes.length > 0) return [...keyframes[keyframes.length - 1]];

  const labels = doc.meta.units.map((unit) => unit.label).join("");
  if (labels.startsWith("年月日")) {
    const now = new Date();
    return [now.getFullYear(), now.getMonth() + 1, now.getDate()].slice(0, doc.meta.units.length);
  }
  return doc.meta.units.map(() => 1);
}

function updatePathLabel(): void {
  const doc = state.doc;
  if (!doc) {
    menubarPathEl.textContent = "";
    menubarPathEl.title = "";
    return;
  }

  const text = state.externalPath ? `打开中：${state.externalPath}` : `库内存档 · ${doc.meta.name}`;
  menubarPathEl.textContent = text;
  menubarPathEl.title = state.externalPath ?? "";
}

/* ---------- 档案主页渲染 ---------- */

function timelineDocument(doc: ArchiveDoc): TimelineDocument {
  return {
    axis: createAxis(doc.meta.units, keyframeStamps(doc)),
    units: doc.meta.units,
    keyframes: keyframeStamps(doc),
  };
}

/** 文档结构变了：重排时间轴刻度，再重画版面。 */
function renderArchive(): void {
  const doc = state.doc;
  if (!doc) return;
  timeline.setDocument(timelineDocument(doc));
  renderView();
}

/** 只有游标或内容变了：不动时间轴视野。 */
function renderView(): void {
  const doc = state.doc;
  if (!doc) return;

  hideFormatToolbar();
  closeTextContextMenu();
  closeTagPicker();
  closeLinkPreview();
  closeLinkDialog(false);
  closeSectionTagPicker();
  closeSectionMenu();
  closeNewSectionMenu();
  closeEntryJump();
  closeEntryMenu();
  closeEntryPicker();

  // 单板块视图里 scrollTop 就是「视窗距板块顶端」的距离。
  // 保存/切时间点都会重建版面，这里原样恢复，避免锚点计算把视窗带跑。
  const scrollTop = boardEl.scrollTop;
  const projected = projectSections(doc, state.cursor);
  renderHeader(doc);
  renderSidebar(doc, projected);
  renderBoard(doc, projected);
  markBrokenLinks();
  refreshArchiveSaveButton();

  // 富文本编辑器会按内容再长一次高度，等它跑完才恢复滚动位置
  refreshRichEditors(boardEl);
  refreshPendingJump();

  boardEl.scrollTop = scrollTop;
}

function renderHeader(doc: ArchiveDoc): void {
  archiveTitleEl.textContent = doc.meta.name;
  archiveUnitsEl.textContent = unitsLabel(doc.meta.units);

  const keyframes = keyframeStamps(doc);
  const latest = keyframes[keyframes.length - 1];
  const historical = latest !== undefined && compareStamps(state.cursor, latest) < 0;

  timelineCursorEl.textContent = formatStamp(state.cursor, doc.meta.units, " ");
  timelineModeEl.hidden = !historical;
  btnLatest.disabled = !historical;
}

/** 多选是「与」：板块必须同时具备所有选中的标签。条目不再有标签。 */
function matchesFilter(section: Section): boolean {
  return sectionMatchesTags(section, state.tagFilter);
}

function toggleTagFilter(tag: string): void {
  const selected = state.tagFilter.includes(tag);
  state.tagFilter = selected
    ? state.tagFilter.filter((item) => item !== tag)
    : [...state.tagFilter, tag];
}

/** 侧栏标签上 Ctrl+点击：切换置顶，不动筛选。 */
function togglePinnedFromSidebar(tag: string): void {
  if (!state.doc) return;
  state.doc = togglePinnedTag(state.doc, tag);
  persist();
  renderView();
  renderTagsPopover();
}

function renderSidebar(doc: ArchiveDoc, projected: ProjectedSection[]): void {
  pinnedTagsEl.replaceChildren();
  const pinned = doc.meta.pinnedTags;
  // 已选但未置顶的标签临时排到最前，关掉浮层也能看见并取消
  const temporary = state.tagFilter.filter((tag) => !pinned.includes(tag));
  const visibleTags = [...temporary, ...pinned];

  if (visibleTags.length === 0) {
    const hint = document.createElement("span");
    hint.className = "muted";
    hint.textContent = "在「全部标签」点 ☆，或 Ctrl+点击标签置顶";
    pinnedTagsEl.append(hint);
  }

  for (const tag of visibleTags) {
    const pinnedNow = pinned.includes(tag);
    const selected = state.tagFilter.includes(tag);

    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip chip--tag";
    chip.setAttribute("aria-pressed", String(selected));
    if (selected) chip.classList.add("chip--active");
    chip.textContent = tag;
    chip.title = `${selected ? "点击取消筛选" : "点击加入筛选"}；Ctrl+点击${pinnedNow ? "取消置顶" : "置顶"}`;
    chip.addEventListener("click", (event) => {
      if (event.ctrlKey) {
        togglePinnedFromSidebar(tag);
        return;
      }
      toggleTagFilter(tag);
      renderView();
      renderTagsPopover();
    });

    // 五角星只是状态显示：普通点击不动作，Ctrl+点击才切换置顶
    const star = document.createElement("span");
    star.className = "chip__pin";
    star.setAttribute("aria-hidden", "true");
    if (pinnedNow) star.classList.add("is-pinned");
    star.textContent = pinnedNow ? "★" : "☆";
    star.title = pinnedNow ? "已置顶；Ctrl+点击取消置顶" : "未置顶；Ctrl+点击置顶";
    star.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!event.ctrlKey) return;
      togglePinnedFromSidebar(tag);
    });
    chip.append(star);

    pinnedTagsEl.append(chip);
  }

  renderSectionList(projected);
}

/* ---------- 板块列表 ---------- */

function renderSidebarOnly(): void {
  const doc = state.doc;
  if (!doc) return;
  renderSidebar(doc, projectSections(doc, state.cursor));
}

function sectionMatchesQuery(section: Section, query: string): boolean {
  if (!query) return true;
  return (
    section.name.toLocaleLowerCase().includes(query) ||
    section.tags.some((tag) => tag.toLocaleLowerCase().includes(query))
  );
}

function renderSectionList(projected: ProjectedSection[]): void {
  sectionListEl.replaceChildren();
  const query = state.sectionQuery.trim().toLocaleLowerCase();
  const filterActive = state.tagFilter.length > 0;

  let listed = query
    ? projected.filter((item) => sectionMatchesQuery(item.section, query))
    : projected;

  // 标签筛选只影响排序和高亮，不隐藏板块；同组内仍按最近编辑排序。
  if (filterActive) {
    listed = [...listed].sort(
      (a, b) => Number(matchesFilter(b.section)) - Number(matchesFilter(a.section)),
    );
  }

  if (projected.length === 0) {
    const item = document.createElement("li");
    item.className = "muted";
    item.textContent = "还没有板块";
    sectionListEl.append(item);
    return;
  }

  if (listed.length === 0) {
    const item = document.createElement("li");
    item.className = "muted";
    item.textContent = query ? "没有匹配的板块" : "还没有板块";
    sectionListEl.append(item);
    return;
  }

  for (const item of listed) {
    sectionListEl.append(
      sectionRow(item, filterActive && matchesFilter(item.section)),
    );
  }
}

function sectionRow(item: ProjectedSection, highlighted: boolean): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "section-link";
  li.dataset.sectionId = item.section.id;
  li.draggable = true;
  li.tabIndex = 0;
  li.setAttribute("role", "button");
  li.title = "拖到右侧版面打开；Enter 打开";
  if (state.activeSectionId === item.section.id) li.classList.add("is-active");
  if (highlighted) li.classList.add("is-matched");

  const name = document.createElement("span");
  name.className = "section-link__name";
  name.textContent = item.section.name;

  const count = document.createElement("span");
  count.className = "section-link__count";
  count.textContent = String(item.entries.length);

  const hasPending = item.entries.some((entry) => entryHasPendingTag(entry, state.cursor));
  const label = document.createElement("span");
  label.className = "section-link__label";
  label.append(name);
  if (hasPending) label.append(pendingDot());

  li.append(label, count);
  // 单击不再打开板块：只保留拖到版面打开；Enter 作为键盘替代。
  li.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    selectSection(item.section.id);
  });
  li.addEventListener("dragstart", (event) => {
    draggingSectionId = item.section.id;
    li.classList.add("is-dragging");
    document.body.classList.add("is-section-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.section.id);
    }
  });
  li.addEventListener("dragend", () => {
    finishSectionDrag();
  });
  return li;
}

function finishSectionDrag(): void {
  draggingSectionId = null;
  document.body.classList.remove("is-section-dragging");
  boardEl.classList.remove("is-section-drop-target");
  for (const el of sectionListEl.querySelectorAll(".is-dragging")) {
    el.classList.remove("is-dragging");
  }
}
function selectSection(sectionId: string): void {
  if (!state.doc) return;
  state.activeSectionId = sectionId;
  boardEl.scrollTop = 0;
  renderView();
}

/* ---------- 全部标签浮层 ---------- */

/** 宽度跟随侧栏，左上角对准「全部标签」按钮的右上角（向右展开）。 */
function positionTagsPopover(): void {
  const sidebar = sidebarEl.getBoundingClientRect();
  const trigger = btnAllTags.getBoundingClientRect();
  const width = Math.round(sidebar.width);
  const top = Math.round(trigger.top);
  const available = sidebar.bottom - top - 8;

  tagsPopover.style.width = `${width}px`;
  tagsPopover.style.left = `${Math.round(trigger.right)}px`;
  tagsPopover.style.top = `${top}px`;
  tagsPopover.style.maxHeight = `${Math.max(160, Math.min(420, available))}px`;
}

function closeTagsPopover(): void {
  if (tagsPopover.matches(":popover-open")) tagsPopover.hidePopover();
}

function emptyTagRow(text: string): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "tags-row tags-row--empty";
  li.textContent = text;
  return li;
}

function renderTagsPopover(): void {
  const doc = state.doc;
  if (!doc) return;

  const all = collectTags(doc);
  const query = tagsSearchEl.value.trim();
  const visible = query
    ? filterTagsByQuery(all, query)
    : [...all].sort((a, b) => tagCollator.compare(a.tag, b.tag));

  tagsCountEl.textContent = query
    ? `匹配 ${visible.length} / ${all.length}`
    : `共 ${all.length} 个`;

  tagsListEl.replaceChildren();

  if (all.length === 0) {
    tagsListEl.append(emptyTagRow("还没有标签"));
    return;
  }

  if (visible.length === 0) {
    tagsListEl.append(emptyTagRow(`没有匹配「${query}」的标签`));
    return;
  }

  for (const { tag } of visible) {
    const row = document.createElement("li");
    row.className = "tags-row";
    const selected = state.tagFilter.includes(tag);
    if (selected) row.classList.add("is-active");

    const filter = document.createElement("button");
    filter.type = "button";
    filter.className = "tags-row__filter";
    filter.textContent = tag;
    filter.title = selected ? `把「${tag}」移出筛选` : `把「${tag}」加入筛选（可多选）`;
    filter.addEventListener("click", () => {
      toggleTagFilter(tag);
      renderView();
      // 浮层不关，方便连续勾选多个标签
      renderTagsPopover();
    });

    const pinned = doc.meta.pinnedTags.includes(tag);
    const pin = document.createElement("button");
    pin.type = "button";
    pin.className = "tags-row__pin";
    pin.textContent = pinned ? "★" : "☆";
    pin.title = pinned ? "取消置顶" : "置顶到侧栏";
    pin.setAttribute("aria-label", `${pinned ? "取消置顶" : "置顶"}：${tag}`);
    if (pinned) pin.classList.add("is-pinned");
    pin.addEventListener("click", () => {
      if (!state.doc) return;
      const scrollTop = tagsListEl.scrollTop;
      state.doc = togglePinnedTag(state.doc, tag);
      persist();
      renderView();
      renderTagsPopover();
      tagsListEl.scrollTop = scrollTop;
    });

    row.append(filter, pin);
    tagsListEl.append(row);
  }
}

/* ---------- 板块标签选择浮层 ---------- */

/** 板块标签显示成和「置顶标签」一样的 chip；点任意一个都能打开选择浮层。 */
function renderSectionTagChips(container: HTMLElement, section: Section): void {
  container.replaceChildren();

  for (const tag of section.tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    if (state.tagFilter.includes(tag)) chip.classList.add("chip--active");
    chip.textContent = tag;
    chip.title = `编辑标签「${tag}」`;
    chip.addEventListener("click", () => openSectionTagPicker(section.id, chip));
    container.append(chip);
  }

  const add = document.createElement("button");
  add.type = "button";
  add.className = "chip chip--edit";
  add.textContent = "修改";
  add.title = "修改板块标签";
  add.addEventListener("click", () => openSectionTagPicker(section.id, add));
  container.append(add);
}

/* ---------- 新建板块菜单 ---------- */

function openNewSectionMenu(trigger: HTMLElement): void {
  if (!state.doc) return;

  if (newSectionMenu.matches(":popover-open")) {
    closeNewSectionMenu();
    return;
  }

  state.newSectionMenu = { trigger };
  newSectionMenu.showPopover();
}

function closeNewSectionMenu(): void {
  if (newSectionMenu.matches(":popover-open")) newSectionMenu.hidePopover();
}

function positionNewSectionMenu(): void {
  const context = state.newSectionMenu;
  if (!context || !context.trigger.isConnected) {
    closeNewSectionMenu();
    return;
  }

  const trigger = context.trigger.getBoundingClientRect();
  const width = 238;
  const margin = 8;
  const height = newSectionMenu.getBoundingClientRect().height || 90;
  const below = window.innerHeight - trigger.bottom - margin;
  const top =
    below >= height + 6 || trigger.top < height + margin
      ? trigger.bottom + 6
      : trigger.top - height - 6;

  newSectionMenu.style.width = `${width}px`;
  newSectionMenu.style.left = `${Math.round(
    Math.min(Math.max(margin, trigger.right - width), window.innerWidth - width - margin),
  )}px`;
  newSectionMenu.style.top = `${Math.round(top)}px`;
}

/* ---------- 行内引用 ---------- */

let linkPreviewTimer: number | undefined;
let textMenuPoint = { x: 0, y: 0 };
let pendingJumpTarget: HTMLElement | null = null;
let pendingJumpFrame = 0;
let linkPreviewDrag: {
  pointerId: number;
  startX: number;
  startY: number;
  left: number;
  top: number;
} | null = null;

function stopLinkPreviewDrag(): void {
  linkPreviewDrag = null;
  linkPreview.classList.remove("is-dragging");
  window.removeEventListener("pointermove", moveLinkPreviewDrag);
  window.removeEventListener("pointerup", endLinkPreviewDrag);
  window.removeEventListener("pointercancel", endLinkPreviewDrag);
}

function moveLinkPreviewDrag(event: PointerEvent): void {
  if (!linkPreviewDrag || event.pointerId !== linkPreviewDrag.pointerId) return;

  const margin = 8;
  const width = linkPreview.offsetWidth;
  const height = linkPreview.offsetHeight;
  const maxLeft = Math.max(margin, window.innerWidth - width - margin);
  const maxTop = Math.max(margin, window.innerHeight - height - margin);

  const left = Math.max(
    margin,
    Math.min(
      maxLeft,
      linkPreviewDrag.left + event.clientX - linkPreviewDrag.startX,
    ),
  );
  const top = Math.max(
    margin,
    Math.min(
      maxTop,
      linkPreviewDrag.top + event.clientY - linkPreviewDrag.startY,
    ),
  );

  linkPreview.style.left = `${Math.round(left)}px`;
  linkPreview.style.top = `${Math.round(top)}px`;
}

function endLinkPreviewDrag(event?: PointerEvent): void {
  if (
    event &&
    linkPreviewDrag &&
    event.pointerId !== linkPreviewDrag.pointerId
  ) {
    return;
  }
  stopLinkPreviewDrag();
}

function clearLinkPreviewTimer(): void {
  if (linkPreviewTimer !== undefined) {
    window.clearTimeout(linkPreviewTimer);
    linkPreviewTimer = undefined;
  }
}

function closeLinkPreview(): void {
  clearLinkPreviewTimer();
  stopLinkPreviewDrag();
  linkPreview.hidden = true;
  linkPreview.classList.remove("is-pinned", "is-broken");
  linkPreview.removeAttribute("data-section-id");
  linkPinBtn.setAttribute("aria-pressed", "false");
  linkPinBtn.classList.remove("is-pinned");
  linkPinBtn.title = "固定浮窗";
  linkPreviewTitle.title = "";
  state.linkPreview = null;
}

function scheduleLinkPreviewClose(): void {
  clearLinkPreviewTimer();
  if (state.linkPreview?.pinned) return;
  linkPreviewTimer = window.setTimeout(() => {
    linkPreviewTimer = undefined;
    if (!state.linkPreview?.pinned) closeLinkPreview();
  }, 180);
}

function jumpToSection(sectionId: string): void {
  const doc = state.doc;
  if (!doc) return;

  const section = doc.sections.find((item) => item.id === sectionId);
  if (!section) {
    showToast("目标板块已不存在");
    closeLinkPreview();
    return;
  }

  state.tagFilter = [];
  state.activeSectionId = section.id;
  closeTagsPopover();
  closeLinkPreview();
  closeTextContextMenu();
  closeTagPicker();
  renderView();
  boardEl.scrollTop = 0;
}

/** 目标板块被删掉的引用标成虚线；Word 导出仍然只输出显示文字。 */
function markBrokenLinks(): void {
  const doc = state.doc;
  if (!doc) return;

  const ids = new Set(doc.sections.map((section) => section.id));
  for (const link of boardEl.querySelectorAll<HTMLElement>(".ref[data-section-id]")) {
    const broken = !ids.has(link.dataset.sectionId ?? "");
    link.classList.toggle("ref--broken", broken);
    if (broken) link.setAttribute("aria-label", "引用目标板块已删除");
    else link.removeAttribute("aria-label");
  }
}

function hidePendingJump(): void {
  pendingJumpTarget = null;
  pendingJumpBtn.hidden = true;
  pendingJumpBtn.classList.remove("is-top");
}

function updatePendingJump(): void {
  const doc = state.doc;
  if (!doc || !state.activeSectionId) {
    hidePendingJump();
    return;
  }

  const tags = [...boardEl.querySelectorAll<HTMLElement>(".inline-tag--pending")];
  if (tags.length === 0) {
    hidePendingJump();
    return;
  }

  const boardRect = boardEl.getBoundingClientRect();
  const sticky = boardEl.querySelector<HTMLElement>(".section-card__sticky");
  const top = Math.max(
    boardRect.top,
    sticky ? sticky.getBoundingClientRect().bottom : boardRect.top,
  ) + 2;
  const bottom = boardRect.bottom - 2;

  for (const tag of tags) {
    const rect = tag.getBoundingClientRect();
    if (rect.top >= top && rect.bottom <= bottom) continue;

    pendingJumpTarget = tag;
    const above = rect.top < top;
    pendingJumpBtn.hidden = false;
    pendingJumpBtn.classList.toggle("is-top", above);
    pendingJumpBtn.textContent = above ? "待更新 ↑" : "待更新 ↓";
    pendingJumpBtn.title = above
      ? "有待更新标签在视窗上方"
      : "有待更新标签在视窗下方";
    return;
  }

  hidePendingJump();
}

function refreshPendingJump(): void {
  if (pendingJumpFrame !== 0) return;
  pendingJumpFrame = window.requestAnimationFrame(() => {
    pendingJumpFrame = 0;
    updatePendingJump();
  });
}

function positionLinkPreview(anchor: HTMLElement): void {
  if (linkPreview.hidden) return;

  const rect = anchor.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0 && !document.body.contains(anchor)) {
    closeLinkPreview();
    return;
  }

  const margin = 8;
  const gap = 10;
  const width = linkPreview.offsetWidth;
  const height = linkPreview.offsetHeight;
  const maxLeft = Math.max(margin, window.innerWidth - width - margin);
  const maxTop = Math.max(margin, window.innerHeight - height - margin);

  // 优先放在链接右侧；右侧放不下就翻到左侧。
  const rightSpace = window.innerWidth - rect.right - gap - margin;
  const leftSpace = rect.left - gap - margin;

  let left: number;
  let top = rect.top;
  let placedSide = true;

  if (rightSpace >= width) {
    left = rect.right + gap;
  } else if (leftSpace >= width) {
    left = rect.left - width - gap;
  } else {
    // 两边都放不下：退到上/下方，至少不要盖住链接文字。
    placedSide = false;
    left = rect.left;
    top = rect.bottom + gap;
    if (top + height > window.innerHeight - margin) {
      top = rect.top - height - gap;
    }
  }

  left = Math.max(margin, Math.min(maxLeft, left));
  top = Math.max(margin, Math.min(maxTop, top));

  linkPreview.style.left = `${Math.round(left)}px`;
  linkPreview.style.top = `${Math.round(top)}px`;

  if (!placedSide) linkPreview.dataset.placement = "fallback";
  else delete linkPreview.dataset.placement;
}

function renderLinkPreview(): void {
  const preview = state.linkPreview;
  const doc = state.doc;
  linkPreviewTitle.textContent = "";
  linkPreviewTags.replaceChildren();
  linkPreviewBody.replaceChildren();
  linkPreviewBody.scrollTop = 0;
  linkOpenBtn.disabled = true;

  if (!preview || !doc) {
    linkPreview.hidden = true;
    return;
  }

  const section = doc.sections.find((item) => item.id === preview.sectionId);
  if (!section) {
    linkPreview.classList.add("is-broken");
    linkPreview.classList.toggle("is-pinned", preview.pinned);
    linkPinBtn.setAttribute("aria-pressed", String(preview.pinned));
    linkPinBtn.classList.toggle("is-pinned", preview.pinned);
    linkPreviewTitle.title = preview.pinned ? "拖动标题栏移动浮窗" : "";
    linkPreviewTitle.textContent = "板块已不存在";
    const text = document.createElement("p");
    text.className = "link-preview__empty";
    text.textContent = "这个引用指向的板块已被删除。";
    linkPreviewBody.append(text);
    return;
  }

  linkPreview.classList.remove("is-broken");
  linkPreviewTitle.textContent = section.name || "未命名板块";

  for (const tag of section.tags) {
    const chip = document.createElement("span");
    chip.className = "link-preview__tag";
    chip.textContent = tag;
    linkPreviewTags.append(chip);
  }

  const projected = projectSections(doc, state.cursor).find(
    (item) => item.section.id === section.id,
  );
  const entries = projected?.entries ?? [];

  const note = section.note.trim();
  const hasNote = Boolean(note) && note !== NEW_SECTION_NOTE;
  if (hasNote) {
    const block = document.createElement("div");
    block.className = "link-preview__note";
    block.textContent = section.note.replace(/\s+$/, "");
    linkPreviewBody.append(block);
  }

  for (const entry of entries) {
    const block = document.createElement("article");
    block.className = "link-preview__entry";

    const title = document.createElement("h4");
    title.className = "link-preview__entry-title";
    title.textContent = entry.title.trim() || "（空标题）";
    block.append(title);

    if (entry.body.trim()) {
      const body = document.createElement("p");
      body.className = "link-preview__entry-body";
      body.textContent = entry.body.replace(/\s+$/, "");
      block.append(body);
    }

    linkPreviewBody.append(block);
  }

  if (!hasNote && entries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "link-preview__empty";
    empty.textContent = "这个时间点还没有内容。";
    linkPreviewBody.append(empty);
  }

  linkPreview.classList.toggle("is-pinned", preview.pinned);
  linkPinBtn.setAttribute("aria-pressed", String(preview.pinned));
  linkPinBtn.classList.toggle("is-pinned", preview.pinned);
  linkPreviewTitle.title = preview.pinned ? "拖动标题栏移动浮窗" : "";
  linkOpenBtn.disabled = false;
}

function showLinkPreview(sectionId: string, anchor: HTMLElement): void {
  if (!state.doc) return;
  if (state.linkPreview?.pinned) return;

  state.linkPreview = { sectionId, pinned: false, anchor };
  linkPreview.dataset.sectionId = sectionId;
  linkPreview.classList.remove("is-pinned");
  linkPinBtn.setAttribute("aria-pressed", "false");
  linkPinBtn.classList.remove("is-pinned");
  linkPinBtn.title = "固定浮窗";
  linkPreview.hidden = false;
  renderLinkPreview();
  positionLinkPreview(anchor);
}

function closeTextContextMenu(): void {
  contextMenu.hidden = true;
  contextMenu.replaceChildren();
  state.textMenu = null;
}

function closeTagPicker(): void {
  inlineTagPickerEl.hidden = true;
  state.inlineTagPicker = null;
}

function positionTagPicker(x: number, y: number): void {
  const margin = 8;
  const gap = 4;
  const width = inlineTagPickerEl.offsetWidth;
  const height = inlineTagPickerEl.offsetHeight;

  let left = x;
  let top = y + gap;
  if (top + height > window.innerHeight - margin) {
    top = y - height - gap;
  }

  left = Math.max(margin, Math.min(window.innerWidth - width - margin, left));
  top = Math.max(margin, Math.min(window.innerHeight - height - margin, top));

  inlineTagPickerEl.style.left = `${Math.round(left)}px`;
  inlineTagPickerEl.style.top = `${Math.round(top)}px`;
}

function openTagPicker(selection: LinkSelection, x: number, y: number): void {
  closeTextContextMenu();
  closeTagPicker();
  state.inlineTagPicker = {
    editor: selection.editor,
    start: selection.start,
    end: selection.end,
  };
  inlineTagPickerEl.hidden = false;
  positionTagPicker(x, y);
}

function chooseTag(kind: string): void {
  const picker = state.inlineTagPicker;
  if (!picker) return;
  if (kind !== "temporary" && kind !== "pending") return;

  closeTagPicker();
  picker.editor.focus();
  picker.editor.setSelection(picker.start, picker.end);
  if (!picker.editor.insertTag(kind)) {
    showToast("无法在这里插入标签：请避开引用和已有标签。");
  }
}

function selectedTextOf(selection: LinkSelection): string {
  const value = selection.editor.getValue();
  const start = Math.max(0, Math.min(value.text.length, Math.min(selection.start, selection.end)));
  const end = Math.max(0, Math.min(value.text.length, Math.max(selection.start, selection.end)));
  return value.text.slice(start, end);
}

function addContextMenuItem(
  label: string,
  action: string,
  options: { danger?: boolean; disabled?: boolean; title?: string } = {},
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("role", "menuitem");
  button.dataset.contextAction = action;
  button.textContent = label;
  if (options.danger) button.classList.add("is-danger");
  if (options.disabled) button.disabled = true;
  if (options.title) button.title = options.title;
  contextMenu.append(button);
  return button;
}

function addContextMenuSeparator(): void {
  const sep = document.createElement("div");
  sep.className = "context-menu__sep";
  contextMenu.append(sep);
}

function openTextContextMenu(x: number, y: number, selection: LinkSelection): void {
  closeTextContextMenu();
  closeTagPicker();
  textMenuPoint = { x, y };
  state.textMenu = selection;
  contextMenu.replaceChildren();

  const doc = state.doc;
  const link = selection.link;
  const tag = selection.tag;
  const linkTarget = link?.dataset.sectionId ?? "";
  const linkExists = doc?.sections.some((section) => section.id === linkTarget) ?? false;

  if (tag) {
    const stateLabel = tag.dataset.tagState === "pending" ? "待更新" : "临时";
    addContextMenuItem(`标签：${stateLabel}`, "noop", { disabled: true });
    addContextMenuSeparator();
    addContextMenuItem("删除标签", "delete-tag", { danger: true });
  } else if (link) {
    addContextMenuItem("打开板块", "open", { disabled: !linkExists });
    addContextMenuItem("更改引用目标…", "change", { disabled: !doc });
    addContextMenuItem("重命名引用", "rename");
    addContextMenuSeparator();
    addContextMenuItem("解除引用（保留文字）", "unlink");
    addContextMenuItem("删除引用及文字", "delete", { danger: true });
  } else {
    const selected = selectedTextOf(selection);
    addContextMenuItem("引用…", "reference", {
      disabled: selected.includes("\n"),
      title: selected.includes("\n") ? "跨行文字不能做成一个引用" : "选择一个板块作为引用目标",
    });
    addContextMenuItem("插入标签", "insert-tag", {
      disabled: !selection.editor.canInsertTag(),
      title: selection.editor.canInsertTag()
        ? "选择要插入的标签"
        : "标签只能插入条目正文",
    });
    addContextMenuSeparator();
    addContextMenuItem("剪切", "cut");
    addContextMenuItem("复制", "copy");
    addContextMenuItem("粘贴", "paste");
    addContextMenuItem("全选", "select-all");
  }

  contextMenu.hidden = false;
  const rect = contextMenu.getBoundingClientRect();
  const margin = 8;
  let left = x;
  let top = y;

  if (left + rect.width > window.innerWidth - margin) {
    left = Math.max(margin, window.innerWidth - rect.width - margin);
  }
  if (top + rect.height > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - rect.height - margin);
  }

  contextMenu.style.left = `${Math.round(left)}px`;
  contextMenu.style.top = `${Math.round(top)}px`;
}

function closeLinkDialog(restoreSelection = true): void {
  const picker = state.linkPicker;
  state.linkPicker = null;
  state.linkPickerTags = [];
  if (linkDialog.open) linkDialog.close();

  if (restoreSelection && picker) {
    picker.editor.focus();
    picker.editor.setSelection(picker.start, picker.end);
  }
}

function openLinkDialog(
  mode: "insert" | "change",
  selection: LinkSelection,
  currentSectionId: string | null,
): void {
  if (!state.doc) return;

  closeTextContextMenu();
  closeTagPicker();
  closeLinkPreview();
  if (linkDialog.open) linkDialog.close();

  state.linkPicker = { ...selection, mode, currentSectionId };
  state.linkPickerTags = [];
  linkSearchEl.value = "";
  linkListEl.scrollTop = 0;
  linkDialogTitle.textContent = mode === "change" ? "更改引用目标" : "引用板块";
  renderLinkPicker();
  linkDialog.showModal();
  linkSearchEl.focus();
}

function linkSectionScore(section: Section, tokens: string[]): number | null {
  if (tokens.length === 0) return 0;

  let total = 0;
  for (const token of tokens) {
    let best: number | null = null;
    for (const candidate of [section.name, ...section.tags]) {
      const score = fuzzyScore(candidate, token);
      if (score === null) continue;
      best = best === null ? score : Math.min(best, score);
    }
    if (best === null) return null;
    total += best;
  }
  return total;
}

function renderLinkPicker(): void {
  const doc = state.doc;
  const picker = state.linkPicker;
  if (!doc || !picker) return;

  const query = linkSearchEl.value.trim();
  const tokens = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const selectedTags = state.linkPickerTags;
  const counts = new Map(
    projectSections(doc, state.cursor).map((item) => [item.section.id, item.entries.length]),
  );

  linkTagFilterEl.replaceChildren();
  const tags = collectTags(doc)
    .map((item) => item.tag)
    .sort((a, b) => tagCollator.compare(a, b));

  for (const tag of tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip link-tag-filter__chip";
    if (selectedTags.includes(tag)) chip.classList.add("chip--active");
    chip.textContent = tag;
    chip.addEventListener("click", () => {
      state.linkPickerTags = selectedTags.includes(tag)
        ? selectedTags.filter((item) => item !== tag)
        : [...selectedTags, tag];
      const scroll = linkListEl.scrollTop;
      renderLinkPicker();
      linkListEl.scrollTop = scroll;
      linkSearchEl.focus();
    });
    linkTagFilterEl.append(chip);
  }

  const candidates = doc.sections
    .map((section, index) => ({ section, index }))
    .filter(({ section }) => selectedTags.every((tag) => section.tags.includes(tag)))
    .map(({ section, index }) => ({
      section,
      index,
      score: linkSectionScore(section, tokens),
    }))
    .filter((item): item is { section: Section; index: number; score: number } => item.score !== null);

  if (tokens.length > 0) {
    candidates.sort((a, b) => a.score - b.score || a.index - b.index);
  }

  linkListEl.replaceChildren();

  if (doc.sections.length === 0) {
    const empty = document.createElement("li");
    empty.className = "link-list__empty";
    empty.textContent = "还没有板块，先新建一个板块再引用。";
    linkListEl.append(empty);
  } else if (candidates.length === 0) {
    const empty = document.createElement("li");
    empty.className = "link-list__empty";
    empty.textContent = "没有匹配的板块。";
    linkListEl.append(empty);
  }

  for (const { section } of candidates) {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "link-row";
    button.dataset.sectionId = section.id;

    const main = document.createElement("span");
    main.className = "link-row__main";

    const name = document.createElement("span");
    name.className = "link-row__name";
    name.textContent = section.name;

    const meta = document.createElement("span");
    meta.className = "link-row__meta";

    for (const tag of section.tags) {
      const chip = document.createElement("span");
      chip.className = "link-row__tag";
      chip.textContent = tag;
      meta.append(chip);
    }

    const count = document.createElement("span");
    count.className = "link-row__count";
    count.textContent = `${counts.get(section.id) ?? 0} 条`;
    meta.append(count);

    main.append(name, meta);

    if (picker.mode === "change" && section.id === picker.currentSectionId) {
      const badge = document.createElement("span");
      badge.className = "badge badge--warn";
      badge.textContent = "当前引用";
      main.append(badge);
    } else if (section.id === state.activeSectionId) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = "当前板块";
      main.append(badge);
    }

    button.append(main);
    button.addEventListener("click", () => chooseLinkTarget(section.id));
    li.append(button);
    linkListEl.append(li);
  }

  linkCountEl.textContent =
    tokens.length > 0 || selectedTags.length > 0
      ? `匹配 ${candidates.length} / ${doc.sections.length}`
      : `共 ${doc.sections.length} 个`;
}

function chooseLinkTarget(sectionId: string): void {
  const picker = state.linkPicker;
  const doc = state.doc;
  if (!picker || !doc) return;

  const section = doc.sections.find((item) => item.id === sectionId);
  if (!section) return;

  state.linkPicker = null;
  state.linkPickerTags = [];
  if (linkDialog.open) linkDialog.close();

  picker.editor.focus();
  picker.editor.setSelection(picker.start, picker.end);

  if (picker.mode === "change") {
    if (picker.link) picker.editor.updateLinkTarget(picker.link, section.id);
  } else {
    const ok = picker.editor.insertLink(section.id, section.name);
    if (!ok) showToast("无法在这里插入引用：请选中单行文字，或避开已有引用。");
  }

  closeLinkPreview();
}

async function pasteIntoEditor(editor: RichTextEditor): Promise<void> {
  try {
    if (navigator.clipboard?.readText) {
      const text = await navigator.clipboard.readText();
      if (text) {
        editor.insertPlainText(text);
        return;
      }
    }
  } catch {
    // 剪贴板权限不可用时退回 execCommand。
  }

  try {
    if (!document.execCommand("paste")) showToast("无法读取剪贴板，请用 Ctrl+V 粘贴");
  } catch {
    showToast("无法读取剪贴板，请用 Ctrl+V 粘贴");
  }
}

async function runTextContextAction(action: string): Promise<void> {
  const selection = state.textMenu;
  if (!selection) return;

  const editor = selection.editor;
  const link = selection.link;
  closeTextContextMenu();

  switch (action) {
    case "open": {
      const sectionId = link?.dataset.sectionId;
      if (sectionId) jumpToSection(sectionId);
      break;
    }
    case "change": {
      if (!link) break;
      const current = link.dataset.sectionId ?? null;
      openLinkDialog("change", selection, current);
      break;
    }
    case "rename":
      if (link) {
        closeLinkPreview();
        editor.selectLink(link);
      }
      break;
    case "unlink":
      if (link) editor.removeLink(link, true);
      break;
    case "delete":
      if (link) editor.removeLink(link, false);
      break;
    case "reference":
      openLinkDialog("insert", selection, null);
      break;
    case "insert-tag":
      openTagPicker(selection, textMenuPoint.x, textMenuPoint.y);
      break;
    case "delete-tag":
      if (selection.tag) editor.removeTag(selection.tag);
      break;
    case "noop":
      break;
    case "cut":
      editor.focus();
      editor.setSelection(selection.start, selection.end);
      try {
        document.execCommand("cut");
      } catch {
        showToast("剪切失败，请用 Ctrl+X");
      }
      break;
    case "copy":
      editor.focus();
      editor.setSelection(selection.start, selection.end);
      try {
        document.execCommand("copy");
      } catch {
        showToast("复制失败，请用 Ctrl+C");
      }
      break;
    case "paste":
      editor.focus();
      editor.setSelection(selection.start, selection.end);
      await pasteIntoEditor(editor);
      break;
    case "select-all":
      editor.selectAll();
      break;
    default:
      break;
  }
}

/* ---------- 板块三点菜单 ---------- */

function openSectionMenu(sectionId: string, trigger: HTMLElement): void {
  if (!state.doc) return;

  if (sectionMenu.matches(":popover-open") && state.sectionMenu?.sectionId === sectionId) {
    closeSectionMenu();
    return;
  }

  state.sectionMenu = { sectionId, trigger };
  if (sectionMenu.matches(":popover-open")) {
    positionSectionMenu();
    return;
  }
  sectionMenu.showPopover();
}

function closeSectionMenu(): void {
  if (sectionMenu.matches(":popover-open")) sectionMenu.hidePopover();
}

/** 贴着三点按钮向下展开；下面放不下就翻到上面。 */
function positionSectionMenu(): void {
  const menu = state.sectionMenu;
  if (!menu || !menu.trigger.isConnected) {
    closeSectionMenu();
    return;
  }

  const trigger = menu.trigger.getBoundingClientRect();
  const width = 224;
  const margin = 8;
  const height = sectionMenu.getBoundingClientRect().height || 168;
  const left = Math.min(
    Math.max(margin, trigger.right - width),
    window.innerWidth - width - margin,
  );
  const below = window.innerHeight - trigger.bottom - margin;
  const top =
    below >= height + 6 || trigger.top < height + margin
      ? trigger.bottom + 6
      : trigger.top - height - 6;

  sectionMenu.style.width = `${width}px`;
  sectionMenu.style.left = `${Math.round(left)}px`;
  sectionMenu.style.top = `${Math.round(top)}px`;
}

/* ---------- 板块内快速跳转 / 拖动排序 ---------- */

function openEntryJump(sectionId: string, trigger: HTMLElement): void {
  const doc = state.doc;
  if (!doc) return;

  if (entryJump.matches(":popover-open") && state.entryJump?.sectionId === sectionId) {
    closeEntryJump();
    return;
  }

  state.entryJump = { sectionId, trigger };
  renderEntryJump();

  if (entryJump.matches(":popover-open")) {
    positionEntryJump();
    return;
  }
  entryJump.showPopover();
}

function closeEntryJump(): void {
  if (entryJump.matches(":popover-open")) entryJump.hidePopover();
}

/** 贴着快速跳转按钮向下展开；下面放不下就翻到上面。 */
function positionEntryJump(): void {
  const jump = state.entryJump;
  if (!jump || !jump.trigger.isConnected) {
    closeEntryJump();
    return;
  }

  const trigger = jump.trigger.getBoundingClientRect();
  const width = Math.min(300, window.innerWidth - 16);
  const margin = 8;
  const below = window.innerHeight - trigger.bottom - margin;
  const above = trigger.top - margin;
  const maxHeight = Math.min(420, Math.max(160, Math.max(below, above)));

  entryJump.style.width = `${width}px`;
  entryJump.style.maxHeight = `${maxHeight}px`;
  entryJump.style.left = `${Math.round(
    Math.min(Math.max(margin, trigger.right - width), window.innerWidth - width - margin),
  )}px`;
  entryJump.style.top = `${Math.round(trigger.bottom + 6)}px`;

  const height = entryJump.getBoundingClientRect().height;
  if (height > below && above > below) {
    entryJump.style.top = `${Math.round(trigger.top - height - 6)}px`;
  }
}

function renderEntryJump(): void {
  const doc = state.doc;
  const jump = state.entryJump;
  if (!doc || !jump) return;

  const projected = projectSections(doc, state.cursor).find(
    (item) => item.section.id === jump.sectionId,
  );
  if (!projected) {
    closeEntryJump();
    return;
  }

  entryJumpList.replaceChildren();
  if (projected.entries.length === 0) {
    const empty = document.createElement("li");
    empty.className = "entry-jump__empty";
    empty.textContent = "当前时间点没有条目";
    entryJumpList.append(empty);
    return;
  }

  const initialOrder = projected.entries.map((entry) => entry.entryId);
  let suppressClick = false;

  for (const entry of projected.entries) {
    const draft = draftForEntryAt(entry.entryId, state.cursor);
    const title = (draft?.title ?? entry.title).trim() || "（空标题）";

    const item = document.createElement("li");
    item.className = "entry-jump__item";
    item.dataset.entryId = entry.entryId;

    const grip = document.createElement("span");
    grip.className = "entry-jump__grip";
    grip.setAttribute("aria-hidden", "true");
    grip.title = "拖动排序";
    grip.textContent = "⠿";

    const label = document.createElement("button");
    label.type = "button";
    label.className = "entry-jump__label";
    label.textContent = title;
    label.title = "跳转到这条内容";
    label.addEventListener("click", (event) => {
      event.stopPropagation();
      if (suppressClick) return;
      jumpToEntry(entry.entryId);
    });

    const stamp = document.createElement("span");
    stamp.className = "entry-jump__stamp";
    stamp.textContent = formatStamp(entry.stamp, doc.meta.units, " ");

    if (entryHasPendingTag(entry, state.cursor)) item.append(grip, label, pendingDot(), stamp);
    else item.append(grip, label, stamp);

    // 用 Pointer Events 自己排序：HTML5 drag 在 WebView2 的原生 popover 里会显示禁止符号
    grip.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();

      const startY = event.clientY;
      const pointerId = event.pointerId;
      let dragging = false;

      try {
        grip.setPointerCapture(pointerId);
      } catch {
        // 极旧内核不支持指针捕获时，窗口级监听仍可兜底
      }

      const onMove = (move: PointerEvent) => {
        if (!dragging) {
          if (Math.abs(move.clientY - startY) < 4) return;
          dragging = true;
          item.classList.add("is-dragging");
          document.body.classList.add("is-entry-dragging");
        }

        move.preventDefault();

        const box = entryJumpList.getBoundingClientRect();
        if (move.clientY < box.top + 22) entryJumpList.scrollTop -= 10;
        else if (move.clientY > box.bottom - 22) entryJumpList.scrollTop += 10;

        const after = dragAfterElement(entryJumpList, move.clientY);
        if (after === null) entryJumpList.append(item);
        else entryJumpList.insertBefore(item, after);
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        try {
          grip.releasePointerCapture(pointerId);
        } catch {
          // 已经释放
        }
        item.classList.remove("is-dragging");
        document.body.classList.remove("is-entry-dragging");
        if (!dragging) return;

        suppressClick = true;
        window.setTimeout(() => {
          suppressClick = false;
        }, 50);

        const order = [...entryJumpList.querySelectorAll<HTMLElement>("[data-entry-id]")]
          .map((element) => element.dataset.entryId ?? "")
          .filter((id) => id.length > 0);

        if (order.some((id, index) => id !== initialOrder[index])) {
          applyEntryOrder(jump.sectionId, order);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    });

    entryJumpList.append(item);
  }
}

function dragAfterElement(container: HTMLElement, y: number): Element | null {
  const items = [
    ...container.querySelectorAll<HTMLElement>("[data-entry-id]:not(.is-dragging)"),
  ];

  let closest: { offset: number; element: Element | null } = {
    offset: Number.NEGATIVE_INFINITY,
    element: null,
  };

  for (const item of items) {
    const box = item.getBoundingClientRect();
    const offset = y - box.top - box.height / 2;
    if (offset < 0 && offset > closest.offset) closest = { offset, element: item };
  }

  return closest.element;
}

function applyEntryOrder(sectionId: string, orderedIds: string[]): void {
  const doc = state.doc;
  if (!doc) return;

  const projected = projectSections(doc, state.cursor).find(
    (item) => item.section.id === sectionId,
  );
  const current = projected?.entries.map((entry) => entry.entryId) ?? [];
  if (
    orderedIds.length === current.length &&
    orderedIds.every((id, index) => id === current[index])
  ) {
    return;
  }

  state.doc = reorderSectionEntries(doc, sectionId, orderedIds);
  persist();
  renderArchive();
  showToast("已调整条目顺序");
}

function jumpToEntry(entryId: string): void {
  closeEntryJump();
  const target = document.getElementById(`entry-${entryId}`);
  if (!target) return;

  const sticky = document.querySelector<HTMLElement>(".section-card__sticky");
  target.style.scrollMarginTop = `${(sticky?.offsetHeight ?? 80) + 12}px`;
  target.scrollIntoView({ behavior: "smooth", block: "start" });
  target.classList.add("is-hit");
  window.setTimeout(() => target.classList.remove("is-hit"), 1200);
}

/* ---------- 条目的隐藏 / 找回 / 删除 ---------- */

function entryTitleAt(entry: Entry, at: Stamp): string {
  const revision = revisionAt(entry, at) ?? entry.revisions[0];
  return revision?.title.trim() || "（空标题）";
}

function dropDraftsForEntry(entryId: string, at: Stamp | null): void {
  state.drafts = state.drafts.filter(
    (draft) =>
      !(draft.entryId === entryId && (at === null || sameStamp(draft.stamp, at))),
  );
}

function openEntryMenu(entry: ProjectedEntry, trigger: HTMLElement): void {
  const doc = state.doc;
  if (!doc) return;
  const docEntry = findEntry(doc, entry.entryId);
  if (!docEntry) return;

  if (entryMenu.matches(":popover-open") && state.entryMenu?.entryId === entry.entryId) {
    closeEntryMenu();
    return;
  }

  state.entryMenu = {
    entryId: entry.entryId,
    sectionId: entry.sectionId,
    trigger,
  };

  const revision = docEntry.revisions.find((item) => sameStamp(item.stamp, state.cursor));
  const deleteRevision = entryMenu.querySelector<HTMLButtonElement>(
    '[data-entry-action="delete-revision"]',
  );
  if (deleteRevision) {
    deleteRevision.disabled = revision === undefined;
    deleteRevision.title = revision
      ? `删除 ${formatStamp(state.cursor, doc.meta.units, " ")} 的关键帧`
      : "当前时间点没有这条写入的关键帧";
  }

  if (entryMenu.matches(":popover-open")) {
    positionEntryMenu();
    return;
  }
  entryMenu.showPopover();
}

function closeEntryMenu(): void {
  if (entryMenu.matches(":popover-open")) entryMenu.hidePopover();
}

function positionEntryMenu(): void {
  const context = state.entryMenu;
  if (!context || !context.trigger.isConnected) {
    closeEntryMenu();
    return;
  }

  const trigger = context.trigger.getBoundingClientRect();
  const width = 206;
  const margin = 8;
  const height = entryMenu.getBoundingClientRect().height || 120;
  const left = Math.min(
    Math.max(margin, trigger.right - width),
    window.innerWidth - width - margin,
  );
  const below = window.innerHeight - trigger.bottom - margin;
  const top =
    below >= height + 6 || trigger.top < height + margin
      ? trigger.bottom + 6
      : trigger.top - height - 6;

  entryMenu.style.width = `${width}px`;
  entryMenu.style.left = `${Math.round(left)}px`;
  entryMenu.style.top = `${Math.round(top)}px`;
}

async function runEntryMenuAction(entryId: string, action: string): Promise<void> {
  const doc = state.doc;
  if (!doc) return;
  const entry = findEntry(doc, entryId);
  if (!entry) return;

  const title = entryTitleAt(entry, state.cursor);
  const draft = draftForEntryAt(entryId, state.cursor);

  if (action === "hide") {
    if (draft) {
      const ok = await askConfirm(
        `当前时间点还有未保存的修改，隐藏会丢弃它。继续隐藏《${title}》？`,
        "隐藏",
      );
      if (!ok) return;
    }

    state.doc = removeEntryAt(doc, entryId, state.cursor);
    dropDraftsForEntry(entryId, state.cursor);
    persist();
    renderArchive();
    refreshArchiveSaveButton();
    showToast(`已隐藏《${title}》；可用「＋ 条目 ▾」找回`);
    return;
  }

  if (action === "delete-revision") {
    const revision = entry.revisions.find((item) => sameStamp(item.stamp, state.cursor));
    if (!revision) return;

    const only = entry.revisions.length === 1;
    const ok = await askConfirm(
      `删除 ${formatStamp(state.cursor, doc.meta.units, " ")} 的关键帧？` +
        (only
          ? "\n这是该条目唯一的关键帧，删除后条目会从档案中消失。"
          : "\n删除后，这个时间点会改用前一个版本。") +
        (draft ? "\n当前时间点未保存的修改也会丢弃。" : ""),
      "删除关键帧",
    );
    if (!ok) return;

    state.doc = deleteRevisionAt(doc, entryId, state.cursor);
    dropDraftsForEntry(entryId, state.cursor);
    persist();
    renderArchive();
    refreshArchiveSaveButton();
    showToast("已删除关键帧");
    return;
  }

  if (action === "delete") {
    const ok = await askConfirm(
      `彻底删除条目《${title}》？\n它在整个时间线的所有版本都会被删除，无法找回。`,
      "彻底删除",
    );
    if (!ok) return;

    state.doc = deleteEntryForever(doc, entryId);
    dropDraftsForEntry(entryId, null);
    persist();
    renderArchive();
    refreshArchiveSaveButton();
    showToast("已彻底删除条目");
  }
}

function openEntryPicker(sectionId: string, trigger: HTMLElement): void {
  if (!state.doc) return;

  if (entryPicker.matches(":popover-open") && state.entryPicker?.sectionId === sectionId) {
    closeEntryPicker();
    return;
  }

  state.entryPicker = { sectionId, trigger };
  renderEntryPicker();

  if (entryPicker.matches(":popover-open")) {
    positionEntryPicker();
    return;
  }
  entryPicker.showPopover();
}

function closeEntryPicker(): void {
  if (entryPicker.matches(":popover-open")) entryPicker.hidePopover();
}

function positionEntryPicker(): void {
  const context = state.entryPicker;
  if (!context || !context.trigger.isConnected) {
    closeEntryPicker();
    return;
  }

  const trigger = context.trigger.getBoundingClientRect();
  const width = Math.min(286, window.innerWidth - 16);
  const margin = 8;
  const below = window.innerHeight - trigger.bottom - margin;
  const above = trigger.top - margin;
  const maxHeight = Math.min(380, Math.max(160, Math.max(below, above)));

  entryPicker.style.width = `${width}px`;
  entryPicker.style.maxHeight = `${maxHeight}px`;
  entryPicker.style.left = `${Math.round(
    Math.min(Math.max(margin, trigger.right - width), window.innerWidth - width - margin),
  )}px`;
  entryPicker.style.top = `${Math.round(trigger.bottom + 6)}px`;

  const height = entryPicker.getBoundingClientRect().height;
  if (height > below && above > below) {
    entryPicker.style.top = `${Math.round(trigger.top - height - 6)}px`;
  }
}

function renderEntryPicker(): void {
  const doc = state.doc;
  const context = state.entryPicker;
  if (!doc || !context) return;

  const recoverable = recoverableEntriesAt(doc, context.sectionId, state.cursor);
  entryPickerList.replaceChildren();

  if (recoverable.length === 0) {
    const empty = document.createElement("li");
    empty.className = "entry-picker__empty";
    empty.textContent = "当前时间点没有可找回的条目";
    entryPickerList.append(empty);
    return;
  }

  for (const item of recoverable) {
    const row = document.createElement("li");
    row.className = "entry-picker__item";

    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "entry-picker__restore";
    restore.textContent = item.title;
    restore.title = "在当前时间点找回这条";
    restore.addEventListener("click", () => {
      void restoreRecoverableEntry(item.entryId, item.title);
    });

    const meta = document.createElement("span");
    meta.className = "entry-picker__meta";
    meta.textContent =
      item.status === "hidden"
        ? `隐藏于 ${formatStamp(item.stamp, doc.meta.units, " ")}`
        : `尚未出现 · 最早 ${formatStamp(item.stamp, doc.meta.units, " ")}`;

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "entry-picker__delete";
    remove.textContent = "删除";
    remove.title = "彻底删除这条的所有版本";
    remove.addEventListener("click", () => {
      void deleteRecoverableEntry(item.entryId, item.title);
    });

    row.append(restore, meta, remove);
    entryPickerList.append(row);
  }
}

async function restoreRecoverableEntry(entryId: string, title: string): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const next = restoreEntryAt(doc, entryId, state.cursor);
  if (next === doc) {
    showToast("这条没有可找回的内容");
    return;
  }

  state.doc = next;
  dropDraftsForEntry(entryId, state.cursor);
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(`已找回《${title}》`);
}

async function deleteRecoverableEntry(entryId: string, title: string): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const ok = await askConfirm(
    `彻底删除条目《${title}》？\n它在整个时间线的所有版本都会被删除，无法找回。`,
    "彻底删除",
  );
  if (!ok) return;

  state.doc = deleteEntryForever(doc, entryId);
  dropDraftsForEntry(entryId, null);
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast("已彻底删除条目");
}

function refreshSectionTagChips(sectionId: string): void {
  const doc = state.doc;
  if (!doc) return;
  const section = doc.sections.find((item) => item.id === sectionId);
  const card = document.getElementById(`section-${sectionId}`);
  const container = card?.querySelector<HTMLElement>(".section-card__tags");
  if (section && container) renderSectionTagChips(container, section);
}

function openSectionTagPicker(sectionId: string, trigger: HTMLElement): void {
  const doc = state.doc;
  if (!doc || !doc.sections.some((item) => item.id === sectionId)) return;

  // 已经开着（比如又点了另一个板块的标签）：直接换目标，别先关再闪一下
  if (sectionTagPicker.matches(":popover-open")) {
    state.tagPicker = { sectionId, trigger };
    sectionTagSearchEl.value = "";
    renderSectionTagPicker();
    positionSectionTagPicker();
    sectionTagSearchEl.focus();
    return;
  }

  state.tagPicker = { sectionId, trigger };
  sectionTagPicker.showPopover();
}

function closeSectionTagPicker(): void {
  if (sectionTagPicker.matches(":popover-open")) sectionTagPicker.hidePopover();
}

/** 贴着触发标签的下沿展开；下方放不下就翻到上方。 */
function positionSectionTagPicker(): void {
  const picker = state.tagPicker;
  if (!picker || !picker.trigger.isConnected) {
    closeSectionTagPicker();
    return;
  }

  const trigger = picker.trigger.getBoundingClientRect();
  const margin = 8;
  const width = Math.min(260, window.innerWidth - margin * 2);
  const below = window.innerHeight - trigger.bottom - margin;
  const above = trigger.top - margin;
  const maxHeight = Math.min(380, Math.max(170, Math.max(below, above)));

  sectionTagPicker.style.width = `${width}px`;
  sectionTagPicker.style.maxHeight = `${maxHeight}px`;
  sectionTagPicker.style.left = `${Math.round(
    Math.min(Math.max(margin, trigger.left), window.innerWidth - width - margin),
  )}px`;
  sectionTagPicker.style.top = `${Math.round(trigger.bottom + 6)}px`;

  const height = sectionTagPicker.getBoundingClientRect().height;
  if (height > below && above > below) {
    sectionTagPicker.style.top = `${Math.round(trigger.top - height - 6)}px`;
  }
}

function renderSectionTagPicker(): void {
  const doc = state.doc;
  const picker = state.tagPicker;
  if (!doc || !picker) return;

  const section = doc.sections.find((item) => item.id === picker.sectionId);
  if (!section) {
    closeSectionTagPicker();
    return;
  }

  const all = knownTags(doc);
  const query = sectionTagSearchEl.value.trim();
  const visible = query
    ? filterTagsByQuery(
        all.map((tag) => ({ tag })),
        query,
      ).map((item) => item.tag)
    : [...all].sort((a, b) => tagCollator.compare(a, b));
  const exact = all.some((tag) => tag.toLocaleLowerCase() === query.toLocaleLowerCase());

  // 已经加进板块的标签置顶；其余保持搜索/拼音顺序
  const selected = new Set(section.tags);
  const ordered = [
    ...visible.filter((tag) => selected.has(tag)),
    ...visible.filter((tag) => !selected.has(tag)),
  ];

  sectionTagCountEl.textContent = `已选 ${section.tags.length} 个`;
  refreshSectionTagCleanButton(doc);
  const scrollTop = sectionTagListEl.scrollTop;
  sectionTagListEl.replaceChildren();

  // 输入框有内容又没有同名标签：给一条「创建」入口
  if (query && !exact) {
    const row = document.createElement("li");
    row.className = "tags-row";

    const create = document.createElement("button");
    create.type = "button";
    create.className = "tags-row__filter tags-row__create";
    create.textContent = `＋ 创建「${query}」`;
    create.title = "创建这个标签并加入板块";
    create.addEventListener("click", () => createSectionTag(picker.sectionId, query));

    const mark = document.createElement("span");
    mark.className = "tags-row__check";
    mark.setAttribute("aria-hidden", "true");

    row.append(create, mark);
    sectionTagListEl.append(row);
  }

  if (all.length === 0 && !query) {
    sectionTagListEl.append(emptyTagRow("还没有标签，输入名字就能建一个"));
  } else if (visible.length === 0) {
    if (!query || exact) sectionTagListEl.append(emptyTagRow(`没有匹配「${query}」的标签`));
  } else {
    for (const tag of ordered) {
      const isSelected = section.tags.includes(tag);
      const row = document.createElement("li");
      row.className = "tags-row";
      row.dataset.tag = tag;
      if (isSelected) row.classList.add("is-active");

      const pick = document.createElement("button");
      pick.type = "button";
      pick.className = "tags-row__filter";
      pick.textContent = tag;
      pick.title = isSelected ? `把「${tag}」移出板块` : `把「${tag}」加入板块`;
      pick.addEventListener("click", () => toggleSectionTag(picker.sectionId, tag));

      const mark = document.createElement("span");
      mark.className = "tags-row__check";
      mark.textContent = isSelected ? "✓" : "＋";
      mark.setAttribute("aria-hidden", "true");

      row.append(pick, mark);
      sectionTagListEl.append(row);
    }
  }

  sectionTagListEl.scrollTop = scrollTop;
}

/**
 * 只更新选中状态，不重排列表。
 * 移出一个标签后它还停在原地，使用者可以立刻再点一下加回来，不会被重排「跑掉」。
 */
function updateSectionTagPickerState(): void {
  const doc = state.doc;
  const picker = state.tagPicker;
  if (!doc || !picker) return;

  const section = doc.sections.find((item) => item.id === picker.sectionId);
  if (!section) {
    closeSectionTagPicker();
    return;
  }

  sectionTagCountEl.textContent = `已选 ${section.tags.length} 个`;
  refreshSectionTagCleanButton(doc);

  for (const row of sectionTagListEl.querySelectorAll<HTMLElement>(".tags-row[data-tag]")) {
    const tag = row.dataset.tag ?? "";
    const selected = section.tags.includes(tag);
    row.classList.toggle("is-active", selected);

    const pick = row.querySelector<HTMLButtonElement>(".tags-row__filter");
    if (pick) pick.title = selected ? `把「${tag}」移出板块` : `把「${tag}」加入板块`;

    const mark = row.querySelector<HTMLElement>(".tags-row__check");
    if (mark) mark.textContent = selected ? "✓" : "＋";
  }
}

/** 「清理闲置标签」只在真的存在闲置标签时可点。 */
function refreshSectionTagCleanButton(doc: ArchiveDoc): void {
  const idle = idleTags(doc).length;
  sectionTagCleanBtn.disabled = idle === 0;
  sectionTagCleanBtn.title =
    idle === 0 ? "没有闲置标签" : `清掉 ${idle} 个没有任何板块在用的标签`;
}

function toggleSectionTag(sectionId: string, tag: string): void {
  const doc = state.doc;
  if (!doc) return;
  const section = doc.sections.find((item) => item.id === sectionId);
  if (!section) return;

  const tags = section.tags.includes(tag)
    ? section.tags.filter((item) => item !== tag)
    : [...section.tags, tag];

  patchSection(sectionId, { tags });
  refreshSectionTagChips(sectionId);
  updateSectionTagPickerState();
  // 列表不重绘，只更新选中状态；焦点拉回搜索框，方便连续勾选和继续输入
  sectionTagSearchEl.focus();
}

/** 新建标签：已有同名（忽略大小写）就复用，避免出现只差大小写的两个标签。 */
function createSectionTag(sectionId: string, raw: string): void {
  const doc = state.doc;
  if (!doc) return;
  const name = raw.trim();
  if (!name) return;

  const section = doc.sections.find((item) => item.id === sectionId);
  if (!section) return;

  const existing = knownTags(doc).find(
    (tag) => tag.toLocaleLowerCase() === name.toLocaleLowerCase(),
  );
  const tag = existing ?? name;

  if (!section.tags.includes(tag)) {
    patchSection(sectionId, { tags: [...section.tags, tag] });
  }

  sectionTagSearchEl.value = "";
  sectionTagSearchEl.focus();
  refreshSectionTagChips(sectionId);
  renderSectionTagPicker();
  sectionTagListEl.scrollTop = 0;
}

async function cleanIdleTags(): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const idle = idleTags(doc);
  if (idle.length === 0) {
    showToast("没有闲置标签");
    return;
  }

  const ok = await askConfirm(
    `清理 ${idle.length} 个闲置标签（没有任何板块在用）？它们会被彻底删除，并取消置顶。`,
    "清理",
  );
  if (!ok) return;

  const idleSet = new Set(idle);
  state.doc = pruneIdleTags(doc);
  state.tagFilter = state.tagFilter.filter((tag) => !idleSet.has(tag));
  persist();
  renderArchive();
  showToast(`已清理 ${idle.length} 个闲置标签`);
}

function renderBoard(doc: ArchiveDoc, projected: ProjectedSection[]): void {
  boardEl.replaceChildren();

  if (projected.length === 0) {
    boardEl.append(
      boardEmpty("还没有板块。先新建一个板块，再往里填条目。", "＋ 新建板块", () =>
        createBlankSection(),
      ),
    );
    return;
  }

  if (!state.activeSectionId) {
    boardEl.append(boardEmpty("把左侧「板块列表」里的板块拖到这里打开。"));
    return;
  }

  const active = projected.find((item) => item.section.id === state.activeSectionId);
  if (!active) {
    state.activeSectionId = null;
    boardEl.append(boardEmpty("这个板块已经不存在了，请重新选择。"));
    return;
  }

  boardEl.append(sectionCard(doc, active));
}

function boardEmpty(
  text: string,
  actionLabel?: string,
  action?: () => void,
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "board__empty";

  const p = document.createElement("p");
  p.textContent = text;
  wrap.append(p);

  if (actionLabel && action) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn--primary";
    btn.textContent = actionLabel;
    btn.addEventListener("click", action);
    wrap.append(btn);
  }

  return wrap;
}

function sectionCard(doc: ArchiveDoc, projected: ProjectedSection): HTMLElement {
  const section = projected.section;
  const stampText = formatStamp(state.cursor, doc.meta.units, " ");

  const card = document.createElement("article");
  card.className = "section-card";
  card.id = `section-${section.id}`;

  const sticky = document.createElement("div");
  sticky.className = "section-card__sticky";

  const head = document.createElement("header");
  head.className = "section-card__head";

  const name = inlineInput("section-card__name", section.name, "板块名");
  name.maxLength = 40;
  name.setAttribute("aria-label", "板块名");
  name.addEventListener("input", () => {
    patchSection(section.id, { name: name.value });
    syncSidebarSectionName(section.id, name.value);
  });
  name.addEventListener("change", () => {
    const value = name.value.trim() || "未命名板块";
    name.value = value;
    patchSection(section.id, { name: value });
    syncSidebarSectionName(section.id, value);
  });
  head.append(name);

  const jump = document.createElement("button");
  jump.type = "button";
  jump.className = "icon-btn section-card__jump";
  jump.title = "板块内快速跳转 / 拖动排序";
  jump.setAttribute("aria-label", "板块内快速跳转");
  jump.textContent = "跳转";
  jump.addEventListener("click", (event) => {
    event.stopPropagation();
    openEntryJump(section.id, jump);
  });
  head.append(jump);

  const more = document.createElement("button");
  more.type = "button";
  more.className = "icon-btn section-card__more";
  more.title = "更多操作";
  more.textContent = "⋮";
  more.setAttribute("aria-haspopup", "menu");
  more.addEventListener("click", (event) => {
    event.stopPropagation();
    openSectionMenu(section.id, more);
  });
  head.append(more);

  sticky.append(head);

  const tagWrap = document.createElement("div");
  tagWrap.className = "section-card__tags";
  renderSectionTagChips(tagWrap, section);
  sticky.append(tagWrap);

  card.append(sticky);

  const body = document.createElement("div");
  body.className = "section-card__body";

  const note = createRichTextEditor({
    className: "section-card__note",
    value: { text: section.note, spans: section.noteSpans ?? [] },
    placeholder: "板块内容（不随时间线变化）",
    ariaLabel: "板块内容（不随时间线变化）",
    rows: 1,
    onChange: (value) => {
      patchSection(section.id, { note: value.text, noteSpans: value.spans });
    },
  });
  body.append(note.element);

  const list = document.createElement("ul");
  list.className = "entry-list";

  const fresh = newDraftsFor(section.id);
  if (projected.entries.length === 0 && fresh.length === 0) {
    const li = document.createElement("li");
    li.className = "entry-list__empty";
    li.textContent = "这个时间点还没有内容";
    list.append(li);
  }

  for (const entry of projected.entries) list.append(entryCard(entry));
  for (const draft of fresh) list.append(draftCard(draft));
  body.append(list);

  const foot = document.createElement("footer");
  foot.className = "section-card__foot";

  const addWrap = document.createElement("div");
  addWrap.className = "section-card__add";

  const add = document.createElement("button");
  add.type = "button";
  add.className = "btn btn--ghost";
  add.textContent = "＋ 条目";
  add.title = `新建一条，保存后写入 ${stampText}`;
  add.addEventListener("click", () => addDraftEntry(section.id));

  const moreEntries = document.createElement("button");
  moreEntries.type = "button";
  moreEntries.className = "btn btn--ghost section-card__add-more";
  moreEntries.title = "找回条目";
  moreEntries.textContent = "▾";
  moreEntries.setAttribute("aria-haspopup", "dialog");
  moreEntries.addEventListener("click", () => openEntryPicker(section.id, moreEntries));

  addWrap.append(add, moreEntries);
  foot.append(addWrap);

  body.append(foot);
  card.append(body);
  return card;
}

function entryCard(entry: ProjectedEntry): HTMLElement {
  const draft = draftForEntryAt(entry.entryId, state.cursor);
  const docEntry = state.doc ? findEntry(state.doc, entry.entryId) : undefined;

  const li = document.createElement("li");
  li.className = "entry-card";
  li.id = `entry-${entry.entryId}`;
  if (draft !== undefined && docEntry !== undefined && entryDraftDiffers(docEntry, draft)) {
    li.classList.add("is-dirty");
  }

  const head = document.createElement("div");
  head.className = "entry-card__head";

  const title = inlineInput("entry-card__title", draft?.title ?? entry.title, "标题");
  title.maxLength = 80;
  title.setAttribute("aria-label", "条目标题");
  title.addEventListener("input", () => {
    ensureDraftForEntry(entry).title = title.value;
    li.classList.add("is-dirty");
    refreshArchiveSaveButton();
  });
  title.addEventListener("change", () => pruneDraftIfUnchanged(entry, li));
  head.append(title);

  const stamp = document.createElement("span");
  stamp.className = "entry-card__stamp";
  stamp.textContent = formatStamp(entry.stamp, state.doc?.meta.units ?? defaultUnits(), " ");
  head.append(stamp);

  const more = document.createElement("button");
  more.type = "button";
  more.className = "icon-btn entry-card__more";
  more.title = "条目操作";
  more.textContent = "⋮";
  more.setAttribute("aria-haspopup", "menu");
  more.addEventListener("click", (event) => {
    event.stopPropagation();
    openEntryMenu(entry, more);
  });
  head.append(more);

  li.append(head);

  const body = createRichTextEditor({
    className: "entry-card__body",
    value: {
      text: draft?.body ?? entry.body,
      spans: draft?.spans ?? entry.spans,
    },
    placeholder: "正文",
    ariaLabel: "条目正文",
    rows: 2,
    tagCursor: [...state.cursor],
    onChange: (value) => {
      const target = ensureDraftForEntry(entry);
      target.body = value.text;
      target.spans = value.spans;
      li.classList.add("is-dirty");
      refreshArchiveSaveButton();
      refreshPendingJump();
    },
    onCommit: () => pruneDraftIfUnchanged(entry, li),
  });
  li.append(body.element);

  const foot = document.createElement("div");
  foot.className = "entry-card__foot";

  if (entry.revisionCount > 1) {
    const versions = document.createElement("button");
    versions.type = "button";
    versions.className = "chip";
    versions.textContent = `${entry.revisionCount} 个版本`;
    versions.title = "查看版本历史，可以把旧版本载入编辑区";
    versions.addEventListener("click", () => toggleEntryHistory(li, entry));
    foot.append(versions);
  }

  if (entry.hasNewer) {
    const newer = document.createElement("span");
    newer.className = "badge badge--warn";
    newer.textContent = "之后有更新";
    foot.append(newer);
  }

  li.append(foot);
  return li;
}

/** 新建但还没保存的条目：先摆在板块末尾，保存后才有版本。 */
function draftCard(draft: EntryDraft): HTMLElement {
  const li = document.createElement("li");
  li.className = "entry-card entry-card--draft";
  li.id = `entry-${draft.key}`;

  const head = document.createElement("div");
  head.className = "entry-card__head";

  const title = inlineInput("entry-card__title", draft.title, "标题");
  title.maxLength = 80;
  title.dataset.draftKey = draft.key;
  title.setAttribute("aria-label", "条目标题");
  title.addEventListener("input", () => {
    draft.title = title.value;
    refreshArchiveSaveButton();
  });
  head.append(title);

  const stamp = document.createElement("span");
  stamp.className = "entry-card__stamp entry-card__stamp--draft";
  stamp.textContent = `待写入 ${formatStamp(
    draft.stamp,
    state.doc?.meta.units ?? defaultUnits(),
    " ",
  )}`;
  head.append(stamp);

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "icon-btn";
  remove.title = "丢弃这条未保存的条目";
  remove.textContent = "✕";
  remove.addEventListener("click", () => {
    state.drafts = state.drafts.filter((item) => item !== draft);
    renderView();
  });
  head.append(remove);

  li.append(head);

  const body = createRichTextEditor({
    className: "entry-card__body",
    value: { text: draft.body, spans: draft.spans },
    placeholder: "正文",
    ariaLabel: "条目正文",
    rows: 2,
    tagCursor: [...state.cursor],
    onChange: (value) => {
      draft.body = value.text;
      draft.spans = value.spans;
      refreshArchiveSaveButton();
      refreshPendingJump();
    },
  });
  li.append(body.element);

  return li;
}

/** 展开/收起某个条目的版本历史；「载入」只填进编辑区，保存后才写入。 */
function toggleEntryHistory(card: HTMLElement, entry: ProjectedEntry): void {
  const existing = card.querySelector<HTMLElement>(".entry-card__history");
  if (existing) {
    existing.remove();
    return;
  }

  const doc = state.doc;
  const docEntry = doc ? findEntry(doc, entry.entryId) : undefined;
  if (!doc || !docEntry) return;

  const current = revisionAt(docEntry, state.cursor);
  const wrap = document.createElement("div");
  wrap.className = "entry-card__history";

  const list = document.createElement("ul");
  list.className = "history__list";

  for (const revision of entryHistory(docEntry)) {
    const row = document.createElement("li");
    row.className = "history__item";
    if (revision.id === current?.id) row.classList.add("is-current");

    const stamp = document.createElement("span");
    stamp.className = "history__stamp";
    stamp.textContent = formatStamp(revision.stamp, doc.meta.units, " ");

    const title = document.createElement("span");
    title.className = "history__title";
    title.textContent = revision.removed
      ? "（在此时间隐藏）"
      : revision.title.trim() || "（空标题）";

    const load = document.createElement("button");
    load.type = "button";
    load.className = "chip";
    load.textContent = "载入";
    load.title = "把这个版本填进编辑区，保存后写入当前时间点";
    load.disabled = revision.removed;
    load.addEventListener("click", () => {
      if (revision.removed) return;
      const draft = ensureDraftForEntry(entry);
      draft.title = revision.title;
      draft.body = revision.body;
      draft.spans = revision.spans ?? [];
      renderView();
    });

    row.append(stamp, title, load);
    list.append(row);
  }

  wrap.append(list);
  card.append(wrap);
}

/* ---------- 新建档案对话框 ---------- */

function openArchiveDialog(): void {
  archiveNameEl.value = "";
  state.unitDraft = defaultUnits();
  renderUnitRows();
  archiveDialog.showModal();
  archiveNameEl.focus();
}

function renderUnitRows(): void {
  unitRowsEl.replaceChildren();

  state.unitDraft.forEach((unit, index) => {
    const row = document.createElement("div");
    row.className = "unit-row";

    if (index > 0) {
      const sep = document.createElement("span");
      sep.className = "unit-row__sep";
      sep.textContent = "−";
      row.append(sep);
    }

    const bracketOpen = document.createElement("span");
    bracketOpen.className = "unit-row__br";
    bracketOpen.textContent = "[";
    row.append(bracketOpen);

    const max = document.createElement("input");
    max.className = "input input--max";
    max.type = "number";
    max.min = "1";
    max.placeholder = "∞";
    max.value = unit.max === null ? "" : String(unit.max);
    max.title = "这一级的上限，留空表示无上限";
    max.addEventListener("input", () => {
      const value = Number.parseInt(max.value, 10);
      state.unitDraft[index] = {
        ...state.unitDraft[index],
        max: Number.isFinite(value) && value > 0 ? value : null,
      };
      updateUnitPreview();
    });
    row.append(max);

    const bracketMid = document.createElement("span");
    bracketMid.className = "unit-row__br";
    bracketMid.textContent = "](";
    row.append(bracketMid);

    const label = document.createElement("input");
    label.className = "input input--label";
    label.type = "text";
    label.maxLength = 6;
    label.value = unit.label;
    label.placeholder = "单位";
    label.addEventListener("input", () => {
      state.unitDraft[index] = { ...state.unitDraft[index], label: label.value };
      updateUnitPreview();
    });
    row.append(label);

    const bracketClose = document.createElement("span");
    bracketClose.className = "unit-row__br";
    bracketClose.textContent = ")";
    row.append(bracketClose);

    if (state.unitDraft.length > 1) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "icon-btn";
      remove.title = "删掉这一级";
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        state.unitDraft.splice(index, 1);
        renderUnitRows();
      });
      row.append(remove);
    }

    unitRowsEl.append(row);
  });

  unitPresetsEl.replaceChildren();
  for (const preset of UNIT_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chip";
    btn.textContent = preset.label;
    btn.addEventListener("click", () => {
      state.unitDraft = preset.units.map((unit) => ({ ...unit }));
      renderUnitRows();
    });
    unitPresetsEl.append(btn);
  }

  updateUnitPreview();
}

function updateUnitPreview(): void {
  const usable = state.unitDraft.filter((unit) => unit.label.trim().length > 0);
  const text = usable.map((unit) => `[${unit.max ?? "∞"}](${unit.label.trim()})`).join("−");
  const sample = usable.map((unit) => `1${unit.label.trim()}`).join(" ");
  unitPreviewEl.textContent = usable.length > 0 ? `${text}　例如 ${sample}` : "至少需要一级时间单位";
}

async function submitArchiveForm(): Promise<void> {
  const name = archiveNameEl.value.trim();
  if (!name) {
    archiveNameEl.focus();
    return;
  }

  const units = state.unitDraft
    .map((unit) => ({ label: unit.label.trim(), max: unit.max }))
    .filter((unit) => unit.label.length > 0);

  if (units.length === 0) {
    unitPreviewEl.textContent = "至少需要一级时间单位";
    return;
  }

  if (hasUnsavedDrafts()) {
    const ok = await askConfirm(
      "当前档案还有没保存到时间点的条目改动，新建档案会丢弃它们。继续？",
      "丢弃并新建",
    );
    if (!ok) return;
  }

  const doc = newArchive(name, units);
  await writeArchiveDoc(doc);
  archiveDialog.close();
  await refreshPicker();
  await openDocument(doc, null);
}

/* ---------- 板块 ---------- */

/** 板块不参与时间旅行：名称、标签、备注改了就写进文档。 */
function patchSection(
  sectionId: string,
  patch: Partial<Pick<Section, "name" | "tags" | "note" | "noteSpans">>,
): void {
  const doc = state.doc;
  if (!doc) return;
  state.doc = updateSection(doc, sectionId, patch);
  persist();
}

function syncSidebarSectionName(sectionId: string, name: string): void {
  const label = sectionListEl.querySelector<HTMLElement>(
    `[data-section-id="${sectionId}"] .section-link__name`,
  );
  if (label) label.textContent = name;
}

/**
 * 新建板块不弹窗：直接落一个空白板块（默认名、无标签、默认备注），
 * 建好后把光标放进板块名，想改直接改。
 */
function createBlankSection(): Section | null {
  const doc = state.doc;
  if (!doc) return null;

  state.tagFilter = [];
  state.doc = addSection(doc, { name: NEW_SECTION_NAME, tags: [] });

  const created = state.doc.sections[state.doc.sections.length - 1];
  state.activeSectionId = created.id;
  persist();
  renderArchive();
  boardEl.scrollTop = 0;

  const card = document.getElementById(`section-${created.id}`);
  const name = card?.querySelector<HTMLInputElement>(".section-card__name");
  name?.focus();
  name?.select();
  showToast("已新建空板块");
  return created;
}

/* ---------- 条目的编辑缓冲 ---------- */

function draftIndexAt(entryId: string, stamp: Stamp): number {
  return state.drafts.findIndex(
    (draft) => draft.entryId === entryId && sameStamp(draft.stamp, stamp),
  );
}

function draftForEntryAt(entryId: string, stamp: Stamp): EntryDraft | undefined {
  return state.drafts[draftIndexAt(entryId, stamp)];
}

/** 只显示「属于当前时间点」的新条目草稿；别的时刻的草稿留在缓冲里等保存。 */
function newDraftsFor(sectionId: string): EntryDraft[] {
  return state.drafts.filter(
    (draft) =>
      draft.entryId === null &&
      draft.sectionId === sectionId &&
      sameStamp(draft.stamp, state.cursor),
  );
}

/** 第一次改动某个条目时，从它在当前时间点的版本起一份草稿，并记住这个时间点。 */
function ensureDraftForEntry(entry: ProjectedEntry): EntryDraft {
  let draft = draftForEntryAt(entry.entryId, state.cursor);
  if (!draft) {
    draft = {
      entryId: entry.entryId,
      key: entry.entryId,
      sectionId: entry.sectionId,
      stamp: [...state.cursor],
      title: entry.title,
      body: entry.body,
      spans: [...entry.spans],
    };
    state.drafts.push(draft);
  }
  return draft;
}

/** 草稿和「它绑定的那个时间点显示的版本」相比是否真的有变化。 */
function entryDraftDiffers(entry: Entry, draft: EntryDraft, at: Stamp = draft.stamp): boolean {
  const revision = revisionAt(entry, at);
  return (
    draft.title !== (revision?.title ?? "") ||
    draft.body !== (revision?.body ?? "") ||
    !spansEqual(draft.spans, revision?.spans ?? [])
  );
}

/** 全档案的待保存条数（草稿可能来自多个时间点）。 */
function totalChangeCount(): number {
  const doc = state.doc;
  if (!doc) return 0;

  let count = 0;
  for (const draft of state.drafts) {
    if (draft.entryId === null) {
      count += 1;
      continue;
    }
    const entry = findEntry(doc, draft.entryId);
    if (!entry || entryDraftDiffers(entry, draft)) count += 1;
  }
  return count;
}

function hasUnsavedDrafts(): boolean {
  return totalChangeCount() > 0;
}

function refreshArchiveSaveButton(): void {
  const count = totalChangeCount();
  btnSaveArchive.textContent = count > 0 ? `保存 (${count})` : "保存";
  btnSaveArchive.title = count > 0 ? `保存 ${count} 条改动到各自的时间点并落盘` : "立即落盘";
}

/** 改了又改回原样：把当前时间点这份草稿清掉，省得「保存」一直亮着。 */
function pruneDraftIfUnchanged(entry: ProjectedEntry, card: HTMLElement): void {
  const doc = state.doc;
  if (!doc) return;

  const index = draftIndexAt(entry.entryId, state.cursor);
  if (index >= 0) {
    const docEntry = findEntry(doc, entry.entryId);
    if (docEntry && !entryDraftDiffers(docEntry, state.drafts[index])) {
      state.drafts.splice(index, 1);
      card.classList.remove("is-dirty");
    }
  }
  refreshArchiveSaveButton();
}

/* ---------- 保存整个档案库 ---------- */

/** 把所有草稿写回它们各自绑定的时间点；返回写入条数。 */
function commitAllDrafts(): number {
  const doc = state.doc;
  if (!doc) return 0;

  let next = doc;
  let written = 0;

  for (const draft of state.drafts) {
    if (draft.entryId === null) {
      next = addEntry(next, draft.sectionId, draft.stamp, {
        title: draft.title,
        body: draft.body,
        spans: draft.spans,
      }).doc;
      written += 1;
      continue;
    }

    const entry = findEntry(next, draft.entryId);
    if (!entry || !entryDraftDiffers(entry, draft)) continue;

    next = saveRevision(next, entry.id, draft.stamp, {
      title: draft.title,
      body: draft.body,
      spans: draft.spans,
    });
    written += 1;
  }

  state.doc = next;
  state.drafts = [];
  return written;
}

/** 全局保存（顶栏按钮 / Ctrl+S / 文件 → 立即保存）。 */
async function saveEverything(): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const written = commitAllDrafts();
  if (written > 0) {
    persist();
    renderArchive();
  }
  refreshArchiveSaveButton();

  if (written > 0) showToast(`已保存 ${written} 条改动`);
  else showToast("已保存");

  await flush();
}

async function deleteSection(section: Section): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const ok = await askConfirm(
    `删除板块《${section.name}》？板块里的所有条目和它们的版本历史都会一起删掉。`,
    "删除",
  );
  if (!ok) return;

  state.doc = removeSection(doc, section.id);
  state.drafts = state.drafts.filter((draft) => draft.sectionId !== section.id);
  if (state.activeSectionId === section.id) state.activeSectionId = null;
  persist();
  renderArchive();
  refreshArchiveSaveButton();
}

/** 一次性删除该板块所有条目在当前时间点的关键帧。 */
async function clearSectionKeyframes(section: Section): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const stamp = state.cursor;
  const affected = doc.entries.filter(
    (entry) =>
      entry.sectionId === section.id &&
      entry.revisions.some((revision) => sameStamp(revision.stamp, stamp)),
  );

  if (affected.length === 0) {
    showToast("当前时间点没有该板块的关键帧");
    return;
  }

  const only = affected.filter((entry) => entry.revisions.length === 1).length;
  const affectedIds = new Set(affected.map((entry) => entry.id));
  const draftCount = state.drafts.filter(
    (draft) =>
      draft.entryId !== null &&
      affectedIds.has(draft.entryId) &&
      sameStamp(draft.stamp, stamp),
  ).length;
  const stampText = formatStamp(stamp, doc.meta.units, " ");
  const ok = await askConfirm(
    `清除《${section.name}》在 ${stampText} 的 ${affected.length} 个关键帧？` +
      (only > 0
        ? `\n其中 ${only} 个条目只有这一个版本，清除后条目会从档案中消失。`
        : "") +
      (draftCount > 0
        ? `\n当前时间点还有 ${draftCount} 条未保存草稿，会一起丢弃。`
        : "") +
      "\n此操作无法一键撤销。",
    "清除关键帧",
  );
  if (!ok) return;

  let next = doc;
  for (const entry of affected) next = deleteRevisionAt(next, entry.id, stamp);

  // 这些条目在当前时间点的草稿会覆盖掉刚刚删除的关键帧，一并丢弃；
  // 条目本身被删空的，连其它时间点的草稿也没有意义了。
  state.drafts = state.drafts.filter((draft) => {
    if (draft.entryId === null || !affectedIds.has(draft.entryId)) return true;
    if (!findEntry(next, draft.entryId)) return false;
    return !sameStamp(draft.stamp, stamp);
  });

  state.doc = next;
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(`已清除 ${affected.length} 个关键帧`);
}

/* ---------- Word 导入导出 ---------- */

async function pickDocxFile(): Promise<string | null> {
  if (!isTauri) {
    await askConfirm("浏览器预览模式读不了本地 Word 文件，请用桌面版。", "知道了");
    return null;
  }

  const picked = await openFileDialog({
    multiple: false,
    filters: [{ name: "Word 文档", extensions: ["docx"] }],
  });
  if (typeof picked !== "string") return null;
  if (!picked.toLowerCase().endsWith(".docx")) {
    await askConfirm("只支持 .docx。旧版 .doc 请先在 Word 里另存为 .docx。", "知道了");
    return null;
  }
  return picked;
}

async function readDocxForImport(path: string): Promise<DocxContent | null> {
  try {
    return await importDocxFile(path);
  } catch (err) {
    console.error("读取 Word 失败", err);
    await askConfirm(`读取 Word 失败：${String(err)}`, "知道了");
    return null;
  }
}

function docxNotice(content: DocxContent): string {
  const notices: string[] = [];
  if (!content.hasHeading) {
    notices.push("没有找到 Heading 1，整篇会作为板块的「不随时间线变化的内容」。");
  }
  if (content.hasTables || content.hasImages) {
    notices.push("表格/图片暂不支持，导入时会忽略这部分内容。");
  }
  return notices.length > 0 ? `\n\n${notices.join("\n")}` : "";
}

function docxFileName(path: string): string {
  const file = path.split(/[\\/]/).pop() ?? "";
  return file.replace(/\.docx$/i, "").trim() || "导入板块";
}

/** 覆盖前把当前档案备份成旁边的 .bak 文件；备份失败就取消导入。 */
async function backupBeforeOverwrite(doc: ArchiveDoc): Promise<void> {
  await flush();
  if (!isTauri) return;

  try {
    const dir = await archiveStorageDir();
    const separator = dir.includes("\\") ? "\\" : "/";
    const source =
      state.externalPath ??
      `${dir.replace(/[\\/]+$/, "")}${separator}${doc.meta.id}.json`;
    await writeArchiveFile(`${source}.bak`, doc);
  } catch (err) {
    console.error("导入前备份失败", err);
    throw new Error("导入前备份失败，已取消导入。");
  }
}

/** 把 Word 的条目写进板块；overwrite 时先移除当前时间点可见的旧条目。 */
function applyDocxEntries(
  sectionId: string,
  content: DocxContent,
  overwrite: boolean,
): void {
  const doc = state.doc;
  if (!doc) return;

  let next = doc;
  const section = next.sections.find((item) => item.id === sectionId);
  if (!section) return;

  if (overwrite) {
    const projected = projectSections(next, state.cursor).find(
      (item) => item.section.id === sectionId,
    );
    const removed = new Set((projected?.entries ?? []).map((entry) => entry.entryId));
    if (removed.size > 0) {
      for (const entryId of removed) next = removeEntryAt(next, entryId, state.cursor);
      // 本板块在当前时间点的草稿全部丢弃：被替换条目的改动，以及还没保存的新条目
      // （后者不属于 removed，但留着会在导入内容之后再写一遍）。
      state.drafts = state.drafts.filter(
        (draft) => !(draft.sectionId === sectionId && sameStamp(draft.stamp, state.cursor)),
      );
    }
  }

  const preface = content.preface.replace(/\s+$/, "");
  if (preface) next = updateSection(next, sectionId, { note: preface });

  for (const entry of content.entries) {
    next = addEntry(next, sectionId, state.cursor, {
      title: entry.title,
      body: entry.body,
    }).doc;
  }

  state.doc = next;
  persist();
  renderArchive();
  refreshArchiveSaveButton();
}

async function importIntoSection(section: Section): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const path = await pickDocxFile();
  if (!path) return;

  const content = await readDocxForImport(path);
  if (!content) return;

  const projected = projectSections(doc, state.cursor).find(
    (item) => item.section.id === section.id,
  );
  const existing = projected?.entries.length ?? 0;
  if (content.entries.length === 0 && !content.preface.trim()) {
    await askConfirm("这个 Word 文档里没有可导入的文字。", "知道了");
    return;
  }

  const stampText = formatStamp(state.cursor, doc.meta.units, " ");
  const draftNotice = state.drafts.some(
    (draft) => draft.sectionId === section.id && sameStamp(draft.stamp, state.cursor),
  )
    ? "\n\n当前板块在这个时间点有未保存的草稿，覆盖导入会丢弃它们。"
    : "";
  const ok = await askConfirm(
    `仅覆盖当前时间节点：把《${section.name}》在 ${stampText} 的 ${existing} 条内容替换为 ${content.entries.length} 条导入内容。\n\n` +
      `板块名称、标签不变；历史版本保留，但之后的时间点仍按各自版本显示。该操作无法一键撤销，覆盖前会自动备份档案。` +
      (content.preface.trim() ? "\n板块的「不随时间线变化的内容」会被首个标题前的文字替换。" : "") +
      draftNotice +
      docxNotice(content),
    "覆盖导入",
  );
  if (!ok) return;

  try {
    await backupBeforeOverwrite(doc);
  } catch (err) {
    await askConfirm(String(err), "知道了");
    return;
  }

  applyDocxEntries(section.id, content, true);
  showToast(`已导入 ${content.entries.length} 条`);
}

async function importNewSection(): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const path = await pickDocxFile();
  if (!path) return;

  const content = await readDocxForImport(path);
  if (!content) return;

  if (content.entries.length === 0 && !content.preface.trim()) {
    await askConfirm("这个 Word 文档里没有可导入的文字。", "知道了");
    return;
  }

  if (content.hasTables || content.hasImages || !content.hasHeading) {
    const notices: string[] = [];
    if (!content.hasHeading) {
      notices.push("没有找到 Heading 1，整篇会作为板块的「不随时间线变化的内容」，不会生成条目。");
    }
    if (content.hasTables || content.hasImages) {
      notices.push("表格/图片暂不支持，导入时会忽略这部分内容。");
    }
    const ok = await askConfirm(`${notices.join("\n")}\n继续导入？`, "继续导入");
    if (!ok) return;
  }

  const name = docxFileName(path);
  const preface = content.preface.replace(/\s+$/, "");
  state.tagFilter = [];
  state.doc = addSection(doc, {
    name,
    tags: [],
    note: preface || undefined,
  });

  const created = state.doc.sections[state.doc.sections.length - 1];
  state.activeSectionId = created.id;
  for (const entry of content.entries) {
    state.doc = addEntry(state.doc, created.id, state.cursor, {
      title: entry.title,
      body: entry.body,
    }).doc;
  }

  persist();
  renderArchive();
  refreshArchiveSaveButton();
  boardEl.scrollTop = 0;

  showToast(
    content.entries.length > 0
      ? `已导入为新板块：${content.entries.length} 条`
      : "已导入为新板块（整篇写入板块内容）",
  );
}

function exportablePreface(note: string): string {
  const trimmed = note.trim();
  if (!trimmed || trimmed === NEW_SECTION_NOTE) return "";
  // 保留行首的 tab 缩进，只去掉末尾空白
  return note.replace(/\s+$/, "");
}

function safeFileName(name: string): string {
  const base = name.replace(/[\\/:*?"<>|]/g, "_").trim();
  return base || "板块";
}

async function exportSection(section: Section): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  if (!isTauri) {
    await askConfirm("浏览器预览模式不能导出本地 Word 文件，请用桌面版。", "知道了");
    return;
  }

  const projected = projectSections(doc, state.cursor).find(
    (item) => item.section.id === section.id,
  );
  const entries = projected?.entries ?? [];
  const preface = exportablePreface(section.note);
  if (entries.length === 0 && !preface) {
    await askConfirm("当前时间点没有可导出的内容。", "知道了");
    return;
  }

  if (hasUnsavedDrafts()) {
    const ok = await askConfirm(
      "当前档案还有未保存的改动，导出的是上次保存的版本。继续导出？",
      "继续导出",
    );
    if (!ok) return;
  }

  const target = await saveFileDialog({
    defaultPath: `${safeFileName(section.name)}.docx`,
    filters: [{ name: "Word 文档", extensions: ["docx"] }],
  });
  if (typeof target !== "string") return;

  const path = target.toLowerCase().endsWith(".docx") ? target : `${target}.docx`;
  const content: DocxExportContent = {
    preface,
    prefaceRuns: textRuns(preface, section.noteSpans),
    entries: entries.map((entry) => ({
      title: entry.title,
      body: entry.body,
      runs: textRuns(entry.body, entry.spans),
    })),
  };

  try {
    await exportDocxFile(path, content);
    showToast("已导出 Word");
  } catch (err) {
    console.error("导出 Word 失败", err);
    await askConfirm(`导出 Word 失败：${String(err)}`, "知道了");
  }
}

/* ---------- 条目 ---------- */

/** 新建条目也不弹窗：先放一条「新条目 / 条目内容」的草稿，保存时才落盘。 */
function addDraftEntry(sectionId: string): void {
  if (!state.doc) return;

  const draft: EntryDraft = {
    entryId: null,
    key: newId("drf"),
    sectionId,
    stamp: [...state.cursor],
    title: "新条目",
    body: "条目内容",
    spans: [],
  };
  state.drafts.push(draft);
  renderView();
  refreshArchiveSaveButton();

  const field = boardEl.querySelector<HTMLInputElement>(`[data-draft-key="${draft.key}"]`);
  field?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  field?.focus();
  field?.select();
}

/* ---------- 菜单 ---------- */

const ARCHIVE_ONLY_ACTIONS = new Set([
  "export",
  "save",
  "new-section",
  "new-entry",
  "zoom-in",
  "zoom-out",
  "fit",
  "latest",
  "back",
]);

function updateMenuState(): void {
  const hasArchive = state.doc !== null && !screenArchive.hidden;
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".menu__list [data-action]")) {
    const action = btn.dataset.action ?? "";
    btn.disabled = ARCHIVE_ONLY_ACTIONS.has(action) && !hasArchive;
  }
  btnLatest.disabled = !hasArchive || btnLatest.disabled;
}

function setupMenus(): void {
  const menus = [...document.querySelectorAll<HTMLElement>(".menu")];

  const closeAll = (except?: HTMLElement): void => {
    for (const menu of menus) {
      if (menu === except) continue;
      const list = menu.querySelector<HTMLElement>(".menu__list");
      if (list) list.hidden = true;
    }
  };

  for (const menu of menus) {
    const title = menu.querySelector<HTMLButtonElement>(".menu__title");
    const list = menu.querySelector<HTMLElement>(".menu__list");
    if (!title || !list) continue;

    title.addEventListener("click", (event) => {
      event.stopPropagation();
      const willOpen = list.hidden;
      closeAll(menu);
      list.hidden = !willOpen;
    });

    list.addEventListener("click", (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-action]");
      if (!btn || btn.disabled) return;
      list.hidden = true;
      void runAction(btn.dataset.action ?? "");
    });
  }

  document.addEventListener("click", () => closeAll());
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeAll();
  });
}

async function runAction(action: string): Promise<void> {
  switch (action) {
    case "new-archive":
      openArchiveDialog();
      break;
    case "open-archive":
      await openArchiveFromFile();
      break;
    case "export":
      await exportArchive();
      break;
    case "save":
      await saveEverything();
      break;
    case "back":
      await backToPicker();
      break;
    case "quit":
      await requestClose();
      break;
    case "new-section":
      createBlankSection();
      break;
    case "new-entry":
      quickNewEntry();
      break;
    case "zoom-in":
      timeline.zoom(1);
      break;
    case "zoom-out":
      timeline.zoom(-1);
      break;
    case "fit":
      timeline.fit();
      break;
    case "latest":
      goLatest();
      break;
    case "about":
      aboutDialog.showModal();
      break;
    case "open-folder":
      try {
        await openArchiveFolder();
      } catch (err) {
        console.error(err);
        showToast("打不开存档目录");
      }
      break;
    default:
      break;
  }
}

async function backToPicker(): Promise<void> {
  if (hasUnsavedDrafts()) {
    const ok = await askConfirm(
      "当前档案还有没保存到时间点的条目改动，返回档案库会丢弃它们。继续？",
      "丢弃并返回",
    );
    if (!ok) return;
  }

  await flush();
  state.doc = null;
  state.externalPath = null;
  state.activeSectionId = null;
  state.drafts = [];
  state.entryJump = null;
  state.entryMenu = null;
  state.entryPicker = null;
  state.newSectionMenu = null;
  state.linkPicker = null;
  state.linkPickerTags = [];
  state.linkPreview = null;
  state.textMenu = null;
  closeLinkDialog(false);
  closeTextContextMenu();
  closeTagPicker();
  closeLinkPreview();
  hidePendingJump();
  hideFormatToolbar();
  setScreen("picker");
  await refreshPicker();
}

function goLatest(): void {
  const doc = state.doc;
  if (!doc) return;
  const keyframes = keyframeStamps(doc);
  const latest = keyframes[keyframes.length - 1];
  if (!latest) return;
  state.cursor = [...latest];
  timeline.goTo(state.cursor);
  renderView();
}

function quickNewEntry(): void {
  const doc = state.doc;
  if (!doc) return;

  state.tagFilter = [];
  if (doc.sections.length === 0) {
    const created = createBlankSection();
    if (created) addDraftEntry(created.id);
    return;
  }

  addDraftEntry(doc.sections[0].id);
}

/* ---------- 外部存档 ---------- */

async function openArchiveFromFile(): Promise<void> {
  if (!isTauri) {
    await askConfirm("浏览器预览模式读不了本地文件，请用桌面版打开存档。", "知道了");
    return;
  }

  if (hasUnsavedDrafts()) {
    const ok = await askConfirm(
      "当前档案还有没保存到时间点的条目改动，打开别的存档会丢弃它们。继续？",
      "丢弃并打开",
    );
    if (!ok) return;
  }

  const picked = await openFileDialog({
    multiple: false,
    filters: [{ name: "星空档案馆存档", extensions: ["stararchive", "json"] }],
  });
  if (typeof picked !== "string") return;

  const doc = await readArchiveFile(picked);
  if (!doc) {
    await askConfirm("这个文件不是有效的星空档案馆存档。", "知道了");
    return;
  }
  await openDocument(doc, picked);
  showToast("已打开外部存档");
}

async function exportArchive(): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  if (!isTauri) {
    await askConfirm("浏览器预览模式不能导出到本地文件，请用桌面版。", "知道了");
    return;
  }

  if (hasUnsavedDrafts()) {
    const ok = await askConfirm(
      "当前档案还有未保存的改动，导出的是上次保存的版本。继续导出？",
      "继续导出",
    );
    if (!ok) return;
  }

  const target = await saveFileDialog({
    defaultPath: `${doc.meta.name}.stararchive`,
    filters: [{ name: "星空档案馆存档", extensions: ["stararchive"] }],
  });
  if (typeof target !== "string") return;

  try {
    await writeArchiveFile(target, doc);
    showToast("已导出存档");
  } catch (err) {
    console.error(err);
    await askConfirm("导出失败，请检查目标位置是否可写。", "知道了");
  }
}

/** 双击关联文件 / 命令行带参数启动时，直接打开那份存档。 */
async function openStartupFile(): Promise<void> {
  if (!isTauri) return;
  const path = await startupArchivePath();
  if (!path) return;

  const doc = await readArchiveFile(path);
  if (doc) {
    await openDocument(doc, path);
    showToast("已打开启动参数里的存档");
  }
}

/* ---------- 事件 ---------- */

/** 拖进来的是文件？只拦文件拖入，别影响正文里拖文字/侧栏拖板块。 */
function isFileDrag(event: DragEvent): boolean {
  return event.dataTransfer !== null && Array.from(event.dataTransfer.types).includes("Files");
}

function bindEvents(): void {
  btnNewArchive.addEventListener("click", openArchiveDialog);
  archiveCancel.addEventListener("click", () => archiveDialog.close());
  archiveForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitArchiveForm();
  });
  btnAddUnit.addEventListener("click", () => {
    state.unitDraft.push({ label: "级", max: null });
    renderUnitRows();
  });

  btnBack.addEventListener("click", () => {
    void backToPicker();
  });

  sectionSearchEl.addEventListener("input", () => {
    state.sectionQuery = sectionSearchEl.value;
    renderSidebarOnly();
  });

  // tauri.conf.json 关掉了 WebView2 原生拖放处理器，HTML5 拖拽才能用；
  // 对文件拖入做兜底，避免 WebView 直接导航到文件。
  document.addEventListener("dragover", (event) => {
    if (isFileDrag(event)) event.preventDefault();
  });
  document.addEventListener("drop", (event) => {
    if (isFileDrag(event)) event.preventDefault();
  });

  // 把侧栏里的板块拖进版面：松开即打开。
  boardEl.addEventListener("dragenter", (event) => {
    if (!draggingSectionId) return;
    event.preventDefault();
    boardEl.classList.add("is-section-drop-target");
  });
  boardEl.addEventListener("dragover", (event) => {
    if (!draggingSectionId) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    boardEl.classList.add("is-section-drop-target");
  });
  boardEl.addEventListener("dragleave", (event) => {
    if (!draggingSectionId) return;
    if (event.relatedTarget instanceof Node && boardEl.contains(event.relatedTarget)) return;
    boardEl.classList.remove("is-section-drop-target");
  });
  boardEl.addEventListener("drop", (event) => {
    if (!draggingSectionId) return;
    event.preventDefault();
    event.stopPropagation();
    const sectionId = draggingSectionId;
    finishSectionDrag();
    selectSection(sectionId);
  });

  btnAddSection.addEventListener("click", (event) => {
    event.stopPropagation();
    openNewSectionMenu(btnAddSection);
  });
  btnSaveArchive.addEventListener("click", () => void saveEverything());

  btnZoomIn.addEventListener("click", () => timeline.zoom(1));
  btnZoomOut.addEventListener("click", () => timeline.zoom(-1));
  btnFit.addEventListener("click", () => timeline.fit());
  btnLatest.addEventListener("click", goLatest);

  aboutClose.addEventListener("click", () => aboutDialog.close());

  tagsSearchEl.addEventListener("input", renderTagsPopover);
  tagsCloseBtn.addEventListener("click", closeTagsPopover);

  tagsPopover.addEventListener("beforetoggle", (event) => {
    if (event.newState !== "open") return;
    tagsSearchEl.value = "";
    renderTagsPopover();
    positionTagsPopover();
  });

  tagsPopover.addEventListener("toggle", (event) => {
    if (event.newState !== "open") return;
    positionTagsPopover();
    tagsSearchEl.focus();
  });

  sidebarEl.addEventListener(
    "scroll",
    () => {
      if (!tagsPopover.matches(":popover-open")) return;
      const trigger = btnAllTags.getBoundingClientRect();
      if (trigger.bottom < 0 || trigger.top > window.innerHeight) {
        closeTagsPopover();
        return;
      }
      positionTagsPopover();
    },
    { passive: true },
  );

  window.addEventListener("resize", () => {
    if (!tagsPopover.matches(":popover-open")) return;
    if (sidebarEl.offsetParent === null) {
      closeTagsPopover();
      return;
    }
    positionTagsPopover();
  });

  sectionTagSearchEl.addEventListener("input", () => {
    renderSectionTagPicker();
    sectionTagListEl.scrollTop = 0;
  });
  sectionTagSearchEl.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;

    const picker = state.tagPicker;
    const doc = state.doc;
    if (!picker || !doc) return;

    const query = sectionTagSearchEl.value.trim();
    if (!query) return;
    event.preventDefault();

    const section = doc.sections.find((item) => item.id === picker.sectionId);
    if (!section) return;

    const existing = knownTags(doc).find(
      (tag) => tag.toLocaleLowerCase() === query.toLocaleLowerCase(),
    );
    if (existing) {
      if (!section.tags.includes(existing)) toggleSectionTag(picker.sectionId, existing);
    } else {
      createSectionTag(picker.sectionId, query);
    }
  });

  sectionTagCleanBtn.addEventListener("click", () => void cleanIdleTags());
  sectionTagCloseBtn.addEventListener("click", closeSectionTagPicker);

  sectionTagPicker.addEventListener("beforetoggle", (event) => {
    if (event.newState !== "open") return;
    sectionTagSearchEl.value = "";
    renderSectionTagPicker();
    sectionTagListEl.scrollTop = 0;
  });

  sectionTagPicker.addEventListener("toggle", (event) => {
    if (event.newState === "open") {
      positionSectionTagPicker();
      sectionTagSearchEl.focus();
      return;
    }
    // toggle 事件是异步排队的：如果是「关掉旧的、马上又打开新的」，
    // 这条关闭事件可能在重新打开之后才到，别把新状态清掉。
    if (!sectionTagPicker.matches(":popover-open")) state.tagPicker = null;
  });

  boardEl.addEventListener(
    "scroll",
    () => {
      if (sectionTagPicker.matches(":popover-open")) closeSectionTagPicker();
    },
    { passive: true },
  );

  window.addEventListener("resize", () => {
    if (sectionTagPicker.matches(":popover-open")) closeSectionTagPicker();
  });

  sectionMenu.addEventListener("toggle", (event) => {
    if (event.newState === "open") {
      positionSectionMenu();
      return;
    }
    if (!sectionMenu.matches(":popover-open")) state.sectionMenu = null;
  });

  newSectionMenu.addEventListener("toggle", (event) => {
    if (event.newState === "open") {
      positionNewSectionMenu();
      return;
    }
    if (!newSectionMenu.matches(":popover-open")) state.newSectionMenu = null;
  });

  newSectionMenu.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      "[data-new-section-action]",
    );
    if (!button) return;

    const action = button.dataset.newSectionAction;
    closeNewSectionMenu();
    if (action === "blank") createBlankSection();
    else if (action === "import") void importNewSection();
  });

  entryJump.addEventListener("toggle", (event) => {
    if (event.newState === "open") {
      positionEntryJump();
      return;
    }
    if (!entryJump.matches(":popover-open")) state.entryJump = null;
  });

  entryMenu.addEventListener("toggle", (event) => {
    if (event.newState === "open") {
      positionEntryMenu();
      return;
    }
    if (!entryMenu.matches(":popover-open")) state.entryMenu = null;
  });

  entryMenu.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      "[data-entry-action]",
    );
    if (!button || button.disabled) return;

    const entryId = state.entryMenu?.entryId;
    const action = button.dataset.entryAction;
    closeEntryMenu();
    if (!entryId || !action) return;
    void runEntryMenuAction(entryId, action);
  });

  entryPicker.addEventListener("toggle", (event) => {
    if (event.newState === "open") {
      positionEntryPicker();
      return;
    }
    if (!entryPicker.matches(":popover-open")) state.entryPicker = null;
  });

  sectionMenu.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      "[data-section-action]",
    );
    if (!button) return;

    const sectionId = state.sectionMenu?.sectionId;
    const doc = state.doc;
    if (!sectionId || !doc) return;

    const section = doc.sections.find((item) => item.id === sectionId);
    closeSectionMenu();
    if (!section) return;

    switch (button.dataset.sectionAction) {
      case "import":
        void importIntoSection(section);
        break;
      case "export":
        void exportSection(section);
        break;
      case "clear-keyframes":
        void clearSectionKeyframes(section);
        break;
      case "delete":
        void deleteSection(section);
        break;
      default:
        break;
    }
  });

  boardEl.addEventListener(
    "scroll",
    () => {
      if (sectionMenu.matches(":popover-open")) closeSectionMenu();
      if (newSectionMenu.matches(":popover-open")) closeNewSectionMenu();
      if (entryJump.matches(":popover-open")) closeEntryJump();
      if (entryMenu.matches(":popover-open")) closeEntryMenu();
      if (entryPicker.matches(":popover-open")) closeEntryPicker();
      if (state.textMenu) closeTextContextMenu();
      if (state.inlineTagPicker) closeTagPicker();
      if (state.linkPreview && !state.linkPreview.pinned) closeLinkPreview();
      refreshPendingJump();
    },
    { passive: true },
  );

  window.addEventListener("resize", () => {
    if (sectionMenu.matches(":popover-open")) closeSectionMenu();
    if (newSectionMenu.matches(":popover-open")) closeNewSectionMenu();
    if (entryJump.matches(":popover-open")) closeEntryJump();
    if (entryMenu.matches(":popover-open")) closeEntryMenu();
    if (entryPicker.matches(":popover-open")) closeEntryPicker();
    closeTextContextMenu();
    closeTagPicker();
    closeLinkPreview();
    refreshPendingJump();
  });

  linkSearchEl.addEventListener("input", renderLinkPicker);
  linkSearchEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      const first = linkListEl.querySelector<HTMLButtonElement>(".link-row");
      if (first) {
        event.preventDefault();
        first.click();
      }
      return;
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const rows = [...linkListEl.querySelectorAll<HTMLButtonElement>(".link-row")];
      if (rows.length === 0) return;
      event.preventDefault();
      (event.key === "ArrowDown" ? rows[0] : rows[rows.length - 1]).focus();
    }
  });

  linkCancelBtn.addEventListener("click", () => closeLinkDialog());
  linkDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeLinkDialog();
  });

  linkPinBtn.addEventListener("click", () => {
    const preview = state.linkPreview;
    if (!preview) return;

    preview.pinned = !preview.pinned;
    linkPreview.classList.toggle("is-pinned", preview.pinned);
    linkPinBtn.classList.toggle("is-pinned", preview.pinned);
    linkPinBtn.setAttribute("aria-pressed", String(preview.pinned));
    linkPinBtn.title = preview.pinned ? "取消固定" : "固定浮窗";
    linkPreviewTitle.title = preview.pinned ? "拖动标题栏移动浮窗" : "";
  });
  linkPreview.addEventListener("pointerdown", (event) => {
    const preview = state.linkPreview;
    if (!preview?.pinned) return;

    const target = event.target as Element | null;
    if (!target?.closest(".link-preview__head")) return;
    if (target.closest("button")) return;

    const rect = linkPreview.getBoundingClientRect();
    stopLinkPreviewDrag();
    linkPreviewDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
    };
    linkPreview.classList.add("is-dragging");
    event.preventDefault();
    window.addEventListener("pointermove", moveLinkPreviewDrag);
    window.addEventListener("pointerup", endLinkPreviewDrag);
    window.addEventListener("pointercancel", endLinkPreviewDrag);
  });
  window.addEventListener("blur", stopLinkPreviewDrag);
  linkCloseBtn.addEventListener("click", closeLinkPreview);
  linkOpenBtn.addEventListener("click", () => {
    const preview = state.linkPreview;
    if (preview) jumpToSection(preview.sectionId);
  });
  linkPreview.addEventListener("mouseenter", clearLinkPreviewTimer);
  linkPreview.addEventListener("mouseleave", scheduleLinkPreviewClose);

  pendingJumpBtn.addEventListener("click", () => {
    const target = pendingJumpTarget;
    if (!target || !target.isConnected) {
      refreshPendingJump();
      return;
    }

    target.scrollIntoView({ block: "center", behavior: "smooth" });
    target.classList.add("inline-tag--flash");
    window.setTimeout(() => target.classList.remove("inline-tag--flash"), 1200);
    refreshPendingJump();
  });

  inlineTagPickerEl.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-tag]");
    if (!button) return;
    const kind = button.dataset.tag;
    if (kind) chooseTag(kind);
  });

  contextMenu.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      "[data-context-action]",
    );
    if (!button || button.disabled) return;
    const action = button.dataset.contextAction;
    if (!action) return;
    void runTextContextAction(action);
  });

  boardEl.addEventListener("contextmenu", (event) => {
    const target = event.target as Element | null;
    const editorRoot = target?.closest<HTMLElement>(".rich-editor");
    if (!editorRoot) return;

    const editor = editorFromNode(editorRoot);
    if (!editor) return;

    event.preventDefault();
    closeLinkPreview();

    const selection = editor.getSelection();
    const length = editor.getValue().text.length;
    const link = target?.closest<HTMLElement>(".ref") ?? null;
    const tag = target?.closest<HTMLElement>(".inline-tag") ?? null;

    openTextContextMenu(event.clientX, event.clientY, {
      editor,
      start: selection?.start ?? length,
      end: selection?.end ?? length,
      link: link && editor.element.contains(link) ? link : null,
      tag: tag && editor.element.contains(tag) ? tag : null,
    });
  });

  boardEl.addEventListener("mouseover", (event) => {
    if (!contextMenu.hidden || linkDialog.open) return;

    const target = event.target as Element | null;
    const link = target?.closest<HTMLElement>(".ref");
    if (!link || !boardEl.contains(link)) return;

    const sectionId = link.dataset.sectionId;
    if (!sectionId) return;

    clearLinkPreviewTimer();
    if (state.linkPreview?.pinned) return;

    if (state.linkPreview?.sectionId === sectionId) {
      state.linkPreview.anchor = link;
      positionLinkPreview(link);
      return;
    }

    linkPreviewTimer = window.setTimeout(() => {
      linkPreviewTimer = undefined;
      showLinkPreview(sectionId, link);
    }, 250);
  });

  boardEl.addEventListener("mouseout", (event) => {
    const target = event.target as Element | null;
    const link = target?.closest<HTMLElement>(".ref");
    if (!link) return;

    const related = event.relatedTarget as Node | null;
    if (related && (link.contains(related) || linkPreview.contains(related))) return;
    scheduleLinkPreviewClose();
  });

  boardEl.addEventListener("mousedown", (event) => {
    const target = event.target as Element | null;
    const link = target?.closest<HTMLElement>(".ref");
    if (!link) return;

    clearLinkPreviewTimer();
    if (!state.linkPreview?.pinned) closeLinkPreview();
  });

  boardEl.addEventListener("input", () => {
    if (state.linkPreview) closeLinkPreview();
    refreshPendingJump();
  });

  boardEl.addEventListener("click", (event) => {
    if (!event.ctrlKey && !event.metaKey) return;

    const target = event.target as Element | null;
    const link = target?.closest<HTMLElement>(".ref");
    if (!link) return;

    const sectionId = link.dataset.sectionId;
    if (!sectionId) return;

    event.preventDefault();
    event.stopPropagation();
    jumpToSection(sectionId);
  });

  boardEl.addEventListener("dblclick", (event) => {
    const target = event.target as Element | null;
    const link = target?.closest<HTMLElement>(".ref");
    if (!link) return;

    const editor = editorFromNode(link);
    if (!editor) return;

    event.preventDefault();
    event.stopPropagation();
    clearLinkPreviewTimer();
    closeLinkPreview();
    editor.selectLink(link);
  });

  document.addEventListener("mousedown", (event) => {
    const target = event.target as Node | null;
    if (!target) return;

    if (!contextMenu.hidden && !contextMenu.contains(target)) closeTextContextMenu();
    if (!inlineTagPickerEl.hidden && !inlineTagPickerEl.contains(target)) closeTagPicker();

    if (state.linkPreview && !linkPreview.contains(target)) {
      const link = target instanceof Element ? target.closest<HTMLElement>(".ref") : null;
      if (!link || link.dataset.sectionId !== state.linkPreview.sectionId) {
        closeLinkPreview();
      }
    }
  });

  window.addEventListener("keydown", (event) => {
    if (screenArchive.hidden || !state.doc) return;
    if (event.isComposing) return;

    if (event.key === "Escape") {
      closeTextContextMenu();
      closeTagPicker();
      closeLinkPreview();
      return;
    }

    const target = event.target as HTMLElement | null;
    const typing =
      target !== null &&
      (target.isContentEditable ||
        target.closest("#format-toolbar") !== null ||
        /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

    if (event.ctrlKey && (event.key === "o" || event.key === "O")) {
      event.preventDefault();
      void openArchiveFromFile();
      return;
    }
    if (event.ctrlKey && (event.key === "s" || event.key === "S")) {
      event.preventDefault();
      void saveEverything();
      return;
    }
    if (event.ctrlKey && event.key === "=") {
      event.preventDefault();
      timeline.zoom(1);
      return;
    }
    if (event.ctrlKey && event.key === "-") {
      event.preventDefault();
      timeline.zoom(-1);
      return;
    }
    if (typing) return;

    if (event.key === "End") {
      event.preventDefault();
      goLatest();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      timeline.step(event.key === "ArrowRight" ? 1 : -1);
    } else if (event.ctrlKey && (event.key === "n" || event.key === "N")) {
      event.preventDefault();
      quickNewEntry();
    }
  });
}

/** 关窗统一入口：先走 close（会经过 onCloseRequested 的草稿确认），失败再硬关。 */
async function requestClose(): Promise<void> {
  try {
    await getCurrentWindow().close();
  } catch (err) {
    console.error("close() 失败，改为 destroy()", err);
    await getCurrentWindow().destroy().catch(() => undefined);
  }
}

/** 已经确认过关闭、正在退出：别让 onCloseRequested 再问一遍。 */
let closing = false;

/* ---------- 启动 ---------- */

async function boot(): Promise<void> {
  bindEvents();
  setupMenus();

  storagePathEl.textContent = `存档：${await archiveStorageDir()}`;
  await refreshPicker();
  setScreen("picker");

  if (isTauri) {
    void listen<string>("open-file", async (event) => {
      if (hasUnsavedDrafts()) {
        const ok = await askConfirm(
          "当前档案还有没保存到时间点的条目改动，打开别的存档会丢弃它们。继续？",
          "丢弃并打开",
        );
        if (!ok) return;
      }
      const doc = await readArchiveFile(event.payload);
      if (doc) {
        await openDocument(doc, event.payload);
        showToast("已打开外部存档");
      }
    });

    void getCurrentWindow().onCloseRequested(async (event) => {
      // 已经在退出流程里：放行（正常走不到，退出用的是 destroy）
      if (closing) return;

      // 统一先拦住：退出前把防抖中的改动写完，避免「刚打完字就关」丢掉最后一笔
      event.preventDefault();

      if (hasUnsavedDrafts()) {
        const choice = await askChoice(
          "当前档案还有未保存的条目改动，关闭前要保存吗？",
          {
            ok: "保存并关闭",
            alt: "不保存关闭",
            cancel: "取消",
            okTone: "primary",
            altTone: "danger",
          },
        );
        if (choice === "cancel") return;
        if (choice === "ok") {
          await saveEverything();
        } else {
          state.drafts = [];
        }
      }

      closing = true;

      try {
        // 落盘最多等 1.5 秒：即使写文件卡住，也不能让窗口关不掉
        await Promise.race([
          flush(),
          new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
        ]);
      } catch (err) {
        console.error("退出前保存失败", err);
      }

      // 用 destroy 而不是 close：不再触发一次关闭请求，避免又弹一遍确认框
      try {
        await getCurrentWindow().destroy();
      } catch (err) {
        console.error("destroy() 失败，改回 close()", err);
        await getCurrentWindow().close().catch(() => undefined);
      }
    });

    void openStartupFile();
  }

  aboutVersions.textContent = "0.2.0 · 存档格式 v3 · Tauri 2 · Vite 8 · TypeScript";
}

void boot();
