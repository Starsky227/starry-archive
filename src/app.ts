/**
 * 应用主控：档案库 ↔ 档案主页，时间轴游标驱动整个版面。
 *
 * 数据流：任何改动 → 不可变的 ArchiveDoc → 立刻投影出「当前时间点的版面」→ 渲染；
 * 落盘是防抖的，界面不等 IO。
 *
 * 存档只有一种形态：用户自己选位置的 `.stararchive` 文件。
 *  - 新建档案先在内存里编辑，第一次保存时才让用户选位置（和 Word / Excel 一致）
 *  - 打开存档 / 双击关联文件 / 另存为都写回文件本身；应用数据目录只记最近路径
 */

import { open as openFileDialog, save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { check as checkUpdater, type Update } from "@tauri-apps/plugin-updater";

import {
  NEW_MAP_SECTION_NAME,
  NEW_SECTION_NAME,
  NEW_SECTION_NOTE,
  addEntry,
  addSection,
  applyMatchedImport,
  deleteMapBackgroundAt,
  deleteEntryForever,
  deleteRevisionAt,
  deleteRevisionsAtStamps,
  duplicateSection,
  findEntry,
  newArchive,
  newId,
  pruneIdleTags,
  removeEntryAt,
  removeSection,
  reorderSectionEntries,
  restoreEntryAt,
  saveMapBackground,
  saveRevision,
  togglePinnedTag,
  updateSection,
  type SectionPatch,
} from "./domain/mutations.ts";
import {
  collectTags,
  entryHasPendingTag,
  entryHistory,
  idleTags,
  keyframeStamps,
  knownTags,
  mapBackgroundAt,
  projectSections,
  recoverableEntriesAt,
  revisionAt,
  sectionKeyframeStamps,
  sectionMatchesTags,
  type ProjectedEntry,
  type ProjectedSection,
} from "./domain/project.ts";
import { newMarkerId, normalizeSpans, spansEqual } from "./domain/marks.ts";
import {
  evaluateMarkers,
  fallbackMarkerDisplay,
  markerEntriesAt,
  markerReferencesInFormula,
  markerReference,
  normalizeFormulaFunctionCase,
  validateMarkerFormat,
  type MarkerDisplay,
  type MarkerSnapshotEntry,
} from "./domain/formula.ts";
import { autoMatchTitles } from "./domain/match.ts";
import { serializeArchive } from "./domain/serialize.ts";
import { compareVersions } from "./domain/version.ts";
import {
  clampRadixStamp,
  clampStamp,
  compareStamps,
  createAxis,
  daysInMonth,
  defaultUnits,
  formatStamp,
  isCalendarUnits,
  isHiddenSemanticIndex,
  linearIndex,
  parseStampInput,
  sameStamp,
  stampFromDisplayIndex,
  stampKey,
  stampFromIndex,
} from "./domain/time.ts";
import {
  customDepthOf,
  customEndTop,
  customFormatStamp,
  customStampIsValid,
  customStartTop,
  customUnits,
  cyclePhaseForYear,
  validateCustomCalendar,
  yearOrdinal,
} from "./domain/custom.ts";
import type {
  ArchiveDoc,
  ArchiveTimeConfig,
  CalcMarker,
  CalendarLevelSpec,
  CalendarSpecialSpec,
  CustomCalendarSpec,
  DataMarker,
  Entry,
  ImageAsset,
  InlineMarker,
  MapPosition,
  MarkerScope,
  Section,
  SectionAvatar,
  Stamp,
  TextSpan,
  TimeUnit,
  TimeValueSpec,
} from "./domain/types.ts";
import {
  createRichTextEditor,
  editorFromNode,
  hideFormatToolbar,
  refreshRichEditors,
  RICH_TEXT_CLIPBOARD_TYPE,
  type RichTextEditor,
  type RichTextValue,
} from "./editor/rich-text.ts";
import {
  exportDocxFile,
  importDocxFile,
  textRuns,
  type DocxContent,
  type DocxExportContent,
  type DocxImageData,
} from "./docx.ts";
import { Timeline, type TimelineDocument } from "./ui/timeline.ts";
import {
  INLINE_MAX_SIZE,
  MAP_MAX_SIZE,
  downloadBlob,
  imageAssetFromDataUrl,
  imageAssetFromFile,
  imagePngDataUrl,
  loadImageElement,
  pickImageAsset,
} from "./media/image.ts";
import {
  clearMissingRecentArchives,
  isTauri,
  listRecentArchives,
  openExternalUrl,
  readArchiveFile,
  removeRecentArchive,
  revealFile,
  startupArchivePath,
  touchRecentArchive,
  writeArchiveFile,
  writeBinaryFile,
  type RecentArchive,
} from "./storage.ts";
import { APP_VERSION, RELEASES_PAGE, fetchLatestRelease, releaseTagUrl } from "./update.ts";
import {
  captureSectionTemplate,
  instantiateTemplate,
  loadTemplates,
  saveTemplates,
  templateEntryPreview,
  type SectionTemplate,
} from "./templates.ts";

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
const btnCheckUpdate = must<HTMLButtonElement>("#btn-check-update");
const btnClearMissing = must<HTMLButtonElement>("#btn-clear-missing");
const btnOpenArchive = must<HTMLButtonElement>("#btn-open-archive");
const btnNewArchive = must<HTMLButtonElement>("#btn-new-archive");

const btnBack = must<HTMLButtonElement>("#btn-back");
const archiveTitleEl = must<HTMLElement>("#archive-title");
const archiveUnitsEl = must<HTMLButtonElement>("#archive-units");
const btnAddSection = must<HTMLButtonElement>("#btn-add-section");
const btnSaveArchive = must<HTMLButtonElement>("#btn-save-archive");

const timelineSectionEl = must<HTMLElement>("#timeline");
const timelineContextMenu = must<HTMLElement>("#timeline-context-menu");
const timelineContextHiddenBtn = must<HTMLButtonElement>("#timeline-context-hidden");
const timelineCursorEl = must<HTMLElement>("#timeline-cursor");
const timelineModeEl = must<HTMLElement>("#timeline-mode");
const btnNavFirst = must<HTMLButtonElement>("#btn-nav-first");
const btnNavPrev = must<HTMLButtonElement>("#btn-nav-prev");
const btnNavNext = must<HTMLButtonElement>("#btn-nav-next");
const btnNavLast = must<HTMLButtonElement>("#btn-nav-last");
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
const archiveCalendarSlot = must<HTMLElement>("#archive-calendar-slot");

const calendarDialog = must<HTMLDialogElement>("#calendar-dialog");
const calendarForm = must<HTMLFormElement>("#calendar-form");
const calendarTabBasicEl = must<HTMLButtonElement>("#calendar-tab-basic");
const calendarTabAdvancedEl = must<HTMLButtonElement>("#calendar-tab-advanced");
const calendarTabTemplateEl = must<HTMLButtonElement>("#calendar-tab-template");
const calendarPanelBasicEl = must<HTMLElement>("#calendar-panel-basic");
const calendarPanelAdvancedEl = must<HTMLElement>("#calendar-panel-advanced");
const calendarPanelTemplateEl = must<HTMLElement>("#calendar-panel-template");
const calendarBasicUnitRowsEl = must<HTMLElement>("#calendar-basic-unit-rows");
const calendarBasicAddUnitEl = must<HTMLButtonElement>("#calendar-basic-add-unit");
const calendarBasicUnitPreviewEl = must<HTMLElement>("#calendar-basic-unit-preview");
const calendarEditorBody = must<HTMLElement>("#calendar-editor-body");
const calendarBasicHintEl = must<HTMLElement>("#calendar-basic-hint");
const calendarAdvancedHintEl = must<HTMLElement>("#calendar-advanced-hint");
const calendarTemplateListEl = must<HTMLElement>("#calendar-template-list");
const calendarTemplateHintEl = must<HTMLElement>("#calendar-template-hint");
const calendarBceEl = must<HTMLInputElement>("#calendar-bce");
const calendarStartEl = must<HTMLInputElement>("#calendar-start");
const calendarStartLabelEl = must<HTMLElement>("#calendar-start-label");
const calendarEndEnabledEl = must<HTMLInputElement>("#calendar-end-enabled");
const calendarEndEl = must<HTMLInputElement>("#calendar-end");
const calendarEndLabelEl = must<HTMLElement>("#calendar-end-label");
const calendarRangeTitleEl = must<HTMLElement>("#calendar-range-title");
const calendarRangeSectionEl = must<HTMLElement>("#calendar-range-section");
const calendarRangeHintEl = must<HTMLElement>("#calendar-range-hint");
const calendarStartHintEl = must<HTMLElement>("#calendar-start-hint");
const calendarRulesEl = must<HTMLElement>("#calendar-rules");
const calendarHiddenListEl = must<HTMLElement>("#calendar-hidden-list");
const calendarAddHiddenEl = must<HTMLButtonElement>("#calendar-add-hidden");
const calendarErrorsEl = must<HTMLElement>("#calendar-errors");
const calendarCancelBtn = must<HTMLButtonElement>("#calendar-cancel");
const hiddenDialog = must<HTMLDialogElement>("#hidden-dialog");
const hiddenForm = must<HTMLFormElement>("#hidden-form");
const hiddenErrorsEl = must<HTMLElement>("#hidden-errors");
const hiddenCancelBtn = must<HTMLButtonElement>("#hidden-cancel");
const calendarDeleteDialog = must<HTMLDialogElement>("#calendar-delete-dialog");
const calendarDeleteForm = must<HTMLFormElement>("#calendar-delete-form");
const calendarDeleteListEl = must<HTMLElement>("#calendar-delete-list");
const calendarDeleteTextEl = must<HTMLElement>("#calendar-delete-text");
const calendarDeleteSummaryEl = must<HTMLElement>("#calendar-delete-summary");
const calendarDeleteCancelBtn = must<HTMLButtonElement>("#calendar-delete-cancel");
const calendarResumeEl = must<HTMLElement>("#calendar-resume");
const calendarResumeTextEl = must<HTMLElement>("#calendar-resume-text");
const calendarResumePrevBtn = must<HTMLButtonElement>("#calendar-resume-prev");
const calendarResumeNextBtn = must<HTMLButtonElement>("#calendar-resume-next");
const calendarResumeReturnBtn = must<HTMLButtonElement>("#calendar-resume-return");
const calendarResumeDiscardBtn = must<HTMLButtonElement>("#calendar-resume-discard");

const jumpDialog = must<HTMLDialogElement>("#jump-dialog");
const jumpForm = must<HTMLFormElement>("#jump-form");
const jumpWheelsEl = must<HTMLElement>("#jump-wheels");
const jumpHintEl = must<HTMLElement>("#jump-hint");
const jumpErrorEl = must<HTMLElement>("#jump-error");
const jumpCancelBtn = must<HTMLButtonElement>("#jump-cancel");

const confirmDialog = must<HTMLDialogElement>("#confirm-dialog");
const confirmTextEl = must<HTMLElement>("#confirm-text");
const confirmOk = must<HTMLButtonElement>("#confirm-ok");
const confirmAlt = must<HTMLButtonElement>("#confirm-alt");
const confirmCancel = must<HTMLButtonElement>("#confirm-cancel");

const aboutDialog = must<HTMLDialogElement>("#about-dialog");
const aboutVersions = must<HTMLElement>("#about-versions");
const aboutClose = must<HTMLButtonElement>("#about-close");
const formulaDialog = must<HTMLDialogElement>("#formula-dialog");
const formulaHelpSearch = must<HTMLInputElement>("#formula-help-search");
const formulaHelpList = must<HTMLElement>("#formula-help-list");
const formulaHelpClose = must<HTMLButtonElement>("#formula-help-close");
const templateDialog = must<HTMLDialogElement>("#template-dialog");
const templateListEl = must<HTMLElement>("#template-list");
const templateDetailEl = must<HTMLElement>("#template-detail");
const templateNewBtn = must<HTMLButtonElement>("#template-new");
const templateCloseBtn = must<HTMLButtonElement>("#template-close");
const templateStatusEl = must<HTMLElement>("#template-status");

const mapEntryDialog = must<HTMLDialogElement>("#map-entry-dialog");
const mapEntryTitleEl = must<HTMLInputElement>("#map-entry-title");
const mapEntryPreviewEl = must<HTMLElement>("#map-entry-preview");
const mapEntryPositionEl = must<HTMLElement>("#map-entry-position");
const mapEntryReplaceBtn = must<HTMLButtonElement>("#map-entry-replace");
const mapEntryRemoveBtn = must<HTMLButtonElement>("#map-entry-remove");
const mapEntryDeleteBtn = must<HTMLButtonElement>("#map-entry-delete");
const mapEntryCancelBtn = must<HTMLButtonElement>("#map-entry-cancel");
const mapEntrySaveBtn = must<HTMLButtonElement>("#map-entry-save");
const mapContextMenu = must<HTMLElement>("#map-context-menu");
const mapContextPlaceBtn = must<HTMLButtonElement>("#map-context-place");
const mapMarkerMenu = must<HTMLElement>("#map-marker-menu");
const mapMarkerMenuTitle = must<HTMLElement>("#map-marker-menu-title");
const mapMarkerSelectSubmenu = must<HTMLElement>("#map-marker-select-submenu");
const mapMarkerLayerSubmenu = must<HTMLElement>("#map-marker-layer-submenu");
const mapMarkerToggleLabelBtn = must<HTMLButtonElement>("#map-marker-toggle-label");
const mapMarkerDeleteKeyframeBtn = must<HTMLButtonElement>("#map-marker-delete-keyframe");
const sectionAvatarDialog = must<HTMLDialogElement>("#section-avatar-dialog");
const sectionAvatarTitle = must<HTMLElement>("#section-avatar-title");
const avatarSourceList = must<HTMLElement>("#avatar-source-list");
const avatarCropViewport = must<HTMLElement>("#avatar-crop-viewport");
const avatarCropImg = must<HTMLImageElement>("#avatar-crop-img");
const avatarCropHint = must<HTMLElement>("#avatar-crop-hint");
const avatarClearBtn = must<HTMLButtonElement>("#avatar-clear");
const avatarDialogCancel = must<HTMLButtonElement>("#avatar-dialog-cancel");
const avatarDialogSave = must<HTMLButtonElement>("#avatar-dialog-save");

const imagePreviewDialog = must<HTMLDialogElement>("#image-preview-dialog");
const imagePreviewViewport = must<HTMLElement>("#image-preview-viewport");
const imagePreviewImg = must<HTMLImageElement>("#image-preview-img");
const imagePreviewCaption = must<HTMLElement>("#image-preview-caption");
const imagePreviewClose = must<HTMLButtonElement>("#image-preview-close");

const frozenTimePopover = must<HTMLElement>("#frozen-time-popover");
const frozenTimeTimelineEl = must<HTMLElement>("#frozen-time-timeline");
const frozenTimeZoomOut = must<HTMLButtonElement>("#frozen-time-zoom-out");
const frozenTimeZoomIn = must<HTMLButtonElement>("#frozen-time-zoom-in");
const frozenTimeCloseBtn = must<HTMLButtonElement>("#frozen-time-close");

const tagsPopover = must<HTMLElement>("#tags-popover");
const tagsSearchEl = must<HTMLInputElement>("#tags-search");
const tagsListEl = must<HTMLUListElement>("#tags-list");
const tagsCountEl = must<HTMLElement>("#tags-count");
const tagsCloseBtn = must<HTMLButtonElement>("#tags-close");
const sidebarEl = must<HTMLElement>(".sidebar");

const sectionTagPicker = must<HTMLElement>("#section-tag-picker");
const sectionTagSearchEl = must<HTMLInputElement>("#section-tag-search");
const sectionTagPickerHint = must<HTMLElement>("#section-tag-picker-hint");
const sectionTagListEl = must<HTMLUListElement>("#section-tag-list");
const sectionTagCountEl = must<HTMLElement>("#section-tag-count");
const sectionTagCleanBtn = must<HTMLButtonElement>("#section-tag-clean");
const sectionTagCloseBtn = must<HTMLButtonElement>("#section-tag-close");

const sectionMenu = must<HTMLElement>("#section-menu");
const newSectionMenu = must<HTMLElement>("#new-section-menu");
const newSectionTemplatesEl = must<HTMLElement>("#new-section-templates");
const editUndoListEl = must<HTMLElement>("#edit-undo-list");
const entryJump = must<HTMLElement>("#entry-jump");
const entryJumpList = must<HTMLUListElement>("#entry-jump-list");
const entryMenu = must<HTMLElement>("#entry-menu");
const entryPicker = must<HTMLElement>("#entry-picker");
const entryPickerList = must<HTMLUListElement>("#entry-picker-list");

const contextMenu = must<HTMLElement>("#context-menu");
const sectionContextMenu = must<HTMLElement>("#section-context-menu");
const inlineTagPickerEl = must<HTMLElement>("#tag-picker");
const markerEditorEl = must<HTMLElement>("#marker-editor");
const markerEditorTitle = must<HTMLElement>("#marker-editor-title");
const markerEditorId = must<HTMLElement>("#marker-editor-id");
const markerEditorClose = must<HTMLButtonElement>("#marker-editor-close");
const markerDataNameInput = must<HTMLInputElement>("#marker-data-name");
const markerDataSuggestions = must<HTMLElement>("#marker-data-suggestions");
const markerContentInput = must<HTMLInputElement>("#marker-content");
const markerFormulaControls = must<HTMLElement>("#marker-formula-controls");
const markerScopeBtn = must<HTMLButtonElement>("#marker-scope-btn");
const markerScopePanel = must<HTMLElement>("#marker-scope-panel");
const markerEditorStatus = must<HTMLElement>("#marker-editor-status");
const markerEditorReferenceError = must<HTMLElement>("#marker-editor-reference-error");
const markerEditorDone = must<HTMLButtonElement>("#marker-editor-done");
const pendingJumpBtn = must<HTMLButtonElement>("#pending-jump");
const paneSplitPreviewEl = must<HTMLElement>("#pane-split-preview");
const linkDialog = must<HTMLDialogElement>("#link-dialog");
const linkDialogTitle = must<HTMLElement>("#link-dialog-title");
const linkSearchEl = must<HTMLInputElement>("#link-search");
const linkTagFilterEl = must<HTMLElement>("#link-tag-filter");
const linkListEl = must<HTMLUListElement>("#link-list");
const linkCountEl = must<HTMLElement>("#link-count");
const linkCancelBtn = must<HTMLButtonElement>("#link-cancel");

const matchDialog = must<HTMLDialogElement>("#match-dialog");
const matchDialogTitle = must<HTMLElement>("#match-dialog-title");
const matchHintEl = must<HTMLElement>("#match-hint");
const matchLeftList = must<HTMLUListElement>("#match-left-list");
const matchRightList = must<HTMLUListElement>("#match-right-list");
const matchLeftCount = must<HTMLElement>("#match-left-count");
const matchRightCount = must<HTMLElement>("#match-right-count");
const matchLeftAdd = must<HTMLButtonElement>("#match-left-add");
const matchRightAdd = must<HTMLButtonElement>("#match-right-add");
const matchSummaryEl = must<HTMLElement>("#match-summary");
const matchAutoBtn = must<HTMLButtonElement>("#match-auto");
const matchClearBtn = must<HTMLButtonElement>("#match-clear");
const matchCancelBtn = must<HTMLButtonElement>("#match-cancel");
const matchImportBtn = must<HTMLButtonElement>("#match-import");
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
  /** 标题里的行内标记/引用。 */
  titleSpans: TextSpan[];
  body: string;
  /** 正文的行内格式（粗体/斜体等），与 body 一起保存。 */
  spans: TextSpan[];
  /** 条目图片；普通板块按 spans[].imageId 内联在正文里。 */
  images: ImageAsset[];
}

/** 地图图片条目的编辑弹窗状态。 */
interface MapEntryEditState {
  sectionId: string;
  entryId: string;
  at: Stamp;
  paneId: string;
  title: string;
  body: string;
  spans: TextSpan[];
  image: ImageAsset;
  mapPos: MapPosition;
}

/** 地图上的「板块物件」选中状态（只活在本次界面，不写存档）。 */
interface MapSelection {
  paneId: string;
  sectionId: string;
  entryId: string;
}

/** 地图标记的显示宽度 = 底图宽度的 8%，导出 PNG 也用同一比例。 */
const MAP_MARKER_RATIO = 0.08;
/** 复位（fit）时四周留 4% 边距；这也是地图允许的最小缩放。 */
const MAP_FIT_MARGIN = 0.96;

/** 右键菜单里保存的文本选区；选完板块后要恢复它。 */
interface LinkSelection {
  editor: RichTextEditor;
  start: number;
  end: number;
  /** 右键落在已有链接上时，指向那个 .ref。 */
  link: HTMLElement | null;
  /** 右键落在行内标签上时，指向那个 .inline-tag。 */
  tag: HTMLElement | null;
  /** 右键落在数据/计算标记上时，指向那个 .inline-marker。 */
  marker?: HTMLElement | null;
  /** 右键时的 DOM 选区（插图时精确恢复到光标/选区）。 */
  range?: Range | null;
}

interface LinkPickerState extends LinkSelection {
  mode: "insert" | "change";
  currentSectionId: string | null;
}

/** 从地图右键「放置板块物件」复用的板块选择弹窗。 */
interface MapPlacePickerState {
  mode: "map-place";
  ownerSectionId: string;
  at: Stamp;
  x: number;
  y: number;
}

type AnyLinkPickerState = LinkPickerState | MapPlacePickerState;

interface LinkPreviewState {
  sectionId: string;
  pinned: boolean;
  anchor: HTMLElement;
}

interface TagPickerState {
  editor: RichTextEditor;
  start: number;
  end: number;
  /** 右键时的 DOM 选区；相邻引用/标记在同一文字偏移时用它保留前后顺序。 */
  range: Range | null;
}

/** 正在编辑（或准备插入）的行内数据/计算标记。 */
interface MarkerEditorState {
  editor: RichTextEditor;
  markerId: string;
  kind: "data" | "calc";
  isNew: boolean;
  /** 编辑器所在分屏的显示时间点。 */
  at: Stamp;
  sectionId: string;
  /** 新标记插入时的选区；已有标记为原位置。 */
  start: number;
  end: number;
  /** 新标记的原始 DOM 选区；相邻标记在同一文字偏移时用它保留前后顺序。 */
  range: Range | null;
  /** 浮窗定位的锚点（视口坐标）。 */
  anchor: { left: number; top: number; width: number; height: number };
  /** 用户拖动过浮窗后，范围面板刷新时不再把它挪回标记旁边。 */
  manualPositioned: boolean;
}

/** 匹配窗口左侧：当前时间点已有条目，或用户新加的空白槽位（导入时新建条目）。 */
interface MatchLeftItem {
  key: string;
  kind: "existing" | "new";
  entryId: string | null;
  title: string;
  body: string;
}

/** 匹配窗口右侧：Word 里的条目，或用户新加的空白槽位（导入时表示「保持不变」）。 */
interface MatchRightItem {
  key: string;
  kind: "word" | "empty";
  title: string;
  body: string;
  /** 指向 `content.entries` 的下标；空白槽位为 null。 */
  wordIndex: number | null;
}

interface MatchState {
  sectionId: string;
  /** 这次匹配导入写入的时间点（可能是冻结分屏的时间）。 */
  at: Stamp;
  content: DocxContent;
  left: MatchLeftItem[];
  right: MatchRightItem[];
  /** leftKey → rightKey，一对一。 */
  links: Map<string, string>;
  selected: { side: "left" | "right"; key: string } | null;
  nextSlot: number;
  autoExact: number;
  autoSimilar: number;
}

/** 一个分屏：自己的板块、冻结时间点和滚动位置。 */
interface PaneState {
  id: string;
  sectionId: string | null;
  frozen: boolean;
  /** 冻结时锁定的时间点；未冻结为 null。 */
  frozenCursor: Stamp | null;
  scrollTop: number;
  /** 下一次渲染跳过「恢复旧滚动位置」，用于刚打开新板块时分屏回到顶部。 */
  scrollReset: boolean;
}

type PaneLayout =
  | { kind: "leaf"; paneId: string }
  | {
      kind: "split";
      direction: "row" | "column";
      /** 第一个子节点占的比例（0~1）。 */
      ratio: number;
      first: PaneLayout;
      second: PaneLayout;
    };

type SplitLayout = Extract<PaneLayout, { kind: "split" }>;

type PaneSplitIntent =
  | { kind: "split"; direction: "row" | "column"; boundary: number }
  | { kind: "merge" };

interface PaneSplitDrag {
  paneId: string;
  paneEl: HTMLElement;
  handle: HTMLButtonElement;
  pointerId: number;
  startX: number;
  startY: number;
  rect: DOMRect;
  intent: PaneSplitIntent | null;
  clientX: number;
  clientY: number;
}

interface State {
  recent: RecentArchive[];
  doc: ArchiveDoc | null;
  /** 当前文件路径；null 表示新建后还没选保存位置（未命名）。 */
  docPath: string | null;
  /** 上次保存/打开时的序列化快照，用来判断未命名档案有没有改动过。 */
  savedSnapshot: string;
  cursor: Stamp;
  /** 分屏：每个 pane 有自己的板块和冻结时间点。 */
  panes: PaneState[];
  paneLayout: PaneLayout;
  activePaneId: string;
  /** 侧栏里选中的板块；和右侧各分屏展示的板块无关。 */
  selectedSectionId: string | null;
  /** 选中的标签（可多选）；板块必须同时具备全部选中标签才算命中。 */
  tagFilter: string[];
  /** 板块搜索框内容。 */
  sectionQuery: string;
  drafts: EntryDraft[];
  /** 正在给哪个板块挑标签；trigger 用于给浮层定位。 */
  tagPicker: {
    sectionId: string;
    trigger: HTMLElement;
    mode: "manage" | "replace";
    replaceTag: string | null;
  } | null;
  /** 顶栏「＋ 板块」的菜单。 */
  newSectionMenu: { trigger: HTMLElement } | null;
  /** 正在打开哪个板块的三点菜单；trigger 用于定位。 */
  sectionMenu: {
    sectionId: string;
    trigger: HTMLElement;
    at: Stamp;
    readOnly?: boolean;
  } | null;
  /** 板块内快速跳转/排序浮层。 */
  entryJump: {
    sectionId: string;
    at: Stamp;
    paneId: string;
    readOnly: boolean;
    trigger: HTMLElement;
  } | null;
  /** 条目的三点菜单。 */
  entryMenu: {
    entryId: string;
    sectionId: string;
    trigger: HTMLElement;
    at: Stamp;
  } | null;
  /** (+条目 ▾) 的找回条目浮层。 */
  entryPicker: { sectionId: string; trigger: HTMLElement; at: Stamp } | null;
  /** 冻结时间小浮窗。 */
  frozenTime: { paneId: string; trigger: HTMLElement } | null;
  /** 地图图片条目的编辑弹窗。 */
  mapEntry: MapEntryEditState | null;
  /** 正在等待选择板块的引用操作。 */
  linkPicker: AnyLinkPickerState | null;
  /** 引用板块弹窗里的标签筛选（局部状态，不改侧栏筛选）。 */
  linkPickerTags: string[];
  /** 当前悬停/固定的板块浮窗。 */
  linkPreview: LinkPreviewState | null;
  /** 当前打开的文本右键菜单对应的选区。 */
  textMenu: LinkSelection | null;
  /** 当前打开的「插入标签」浮窗。 */
  inlineTagPicker: TagPickerState | null;
  /** 当前打开的行内标记编辑浮窗。 */
  markerEditor: MarkerEditorState | null;
  /** Word 匹配导入对话框；null 表示没打开。 */
  match: MatchState | null;
  /** 地图板块有暂存的改动（不自动写盘，等用户明确保存）。 */
  mapDirty: boolean;
}

const INITIAL_PANE_ID = "pane-main";

const state: State = {
  recent: [],
  doc: null,
  docPath: null,
  savedSnapshot: "",
  cursor: [1, 1, 1],
  panes: [
    {
      id: INITIAL_PANE_ID,
      sectionId: null,
      frozen: false,
      frozenCursor: null,
      scrollTop: 0,
      scrollReset: false,
    },
  ],
  paneLayout: { kind: "leaf", paneId: INITIAL_PANE_ID },
  activePaneId: INITIAL_PANE_ID,
  selectedSectionId: null,
  tagFilter: [],
  sectionQuery: "",
  drafts: [],
  tagPicker: null,
  sectionMenu: null,
  newSectionMenu: null,
  entryJump: null,
  entryMenu: null,
  entryPicker: null,
  frozenTime: null,
  mapEntry: null,
  linkPicker: null,
  linkPickerTags: [],
  linkPreview: null,
  textMenu: null,
  inlineTagPicker: null,
  markerEditor: null,
  match: null,
  mapDirty: false,
};

/** 正在拖拽的板块 id（HTML5 DnD 的 dragover 阶段读不到 dataTransfer）。 */
let draggingSectionId: string | null = null;
/** 正在从「链接预览 → 打开板块」按钮拖出板块。 */
let linkSectionDrag = false;
/** 拖拽结束时间：紧跟着的 click 不要误当成「选择」。 */
let lastSectionDragAt = 0;
/** 最近一次鼠标位置，供 I 快捷键判断「鼠标所在位置」的组件。 */
const lastPointerPosition = { x: -1, y: -1 };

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

/* ---------- 分屏 ---------- */

function paneById(paneId: string): PaneState | undefined {
  return state.panes.find((pane) => pane.id === paneId);
}

function activePane(): PaneState {
  return state.panes.find((pane) => pane.id === state.activePaneId) ?? state.panes[0]!;
}

/** 分屏此刻实际显示的时间点：冻结的用快照时间，没冻结的跟全局游标。 */
function paneDisplayCursor(pane: PaneState): Stamp {
  return pane.frozen && pane.frozenCursor ? pane.frozenCursor : state.cursor;
}

function openSectionIds(): Set<string> {
  const ids = new Set<string>();
  for (const pane of state.panes) {
    if (pane.sectionId) ids.add(pane.sectionId);
  }
  return ids;
}

function resetPanes(sectionId: string | null = null): void {
  const id = newId("pane");
  state.panes = [
    {
      id,
      sectionId,
      frozen: false,
      frozenCursor: null,
      scrollTop: 0,
      scrollReset: false,
    },
  ];
  state.paneLayout = { kind: "leaf", paneId: id };
  state.activePaneId = id;
}

function paneScrollElement(paneId: string): HTMLElement | null {
  return boardEl.querySelector<HTMLElement>(
    `.pane[data-pane-id="${paneId}"] .pane__scroll`,
  );
}

/** 找到某个 DOM 元素所在的分屏，用于「在来源分屏里打开引用目标」。 */
function paneIdForElement(element: Element | null): string | undefined {
  return element?.closest<HTMLElement>(".pane")?.dataset.paneId;
}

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

/** 档案级时间显示：自定义历法用文字值，公历/混合进制沿用 units，并支持公元前。 */
function formatDocStamp(doc: ArchiveDoc, stamp: Stamp, separator = ""): string {
  const time = doc.meta.time;
  if (time?.mode === "custom" && time.custom) {
    return customFormatStamp(stamp, time.custom, time, separator);
  }
  return formatStamp(stamp, doc.meta.units, separator, Boolean(time?.bce));
}

function formatLooseStamp(doc: ArchiveDoc | null | undefined, stamp: Stamp, separator = ""): string {
  if (!doc) return formatStamp(stamp, defaultUnits(), separator, false);
  return formatDocStamp(doc, stamp, separator);
}

function timeBadgeLabel(doc: ArchiveDoc): string {
  const time = doc.meta.time;
  if (time?.mode === "custom" && time.custom) {
    const labels = customUnits(time.custom)
      .map((unit) => unit.label || "?")
      .slice(0, 4);
    const suffix = customUnits(time.custom).length > 4 ? "/…" : "";
    return `历法 · ${labels.join("/")}${suffix}`;
  }
  const base = unitsLabel(doc.meta.units);
  return time?.bce ? `${base} · 公元前` : base;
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

async function copyTextToClipboard(text: string, successMessage?: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error("clipboard unavailable");
    }
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.append(area);
    area.select();
    try {
      document.execCommand("copy");
    } finally {
      area.remove();
    }
  }
  if (successMessage) showToast(successMessage);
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
/** 写盘串行化：后一次保存会等前一次结束，避免旧内容覆盖新内容。 */
let saveChain: Promise<boolean> = Promise.resolve(true);

function persist(): void {
  // 未命名档案还没有目标文件：改动只留在内存里，等第一次保存时再选位置。
  if (!state.doc || !state.docPath) return;
  // 地图板块的操作先留在内存里，必须由用户点保存/Ctrl+S 才落盘。
  if (state.mapDirty) return;
  if (saveTimer !== undefined) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    void flush();
  }, 250);
}

/** 把当前文档写到 docPath；返回是否成功。未命名文件直接返回 false（不提示）。 */
function flush(): Promise<boolean> {
  const doc = state.doc;
  if (!doc) return Promise.resolve(true);

  const path = state.docPath;
  if (!path) return Promise.resolve(false);

  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer);
    saveTimer = undefined;
  }

  const run = saveChain.then(async () => {
    try {
      await writeArchiveFile(path, doc);
      // 写盘期间文档可能已经被改/被替换：只有仍是同一份文档才更新「已保存」快照，
      // 否则会把新改动误标成已保存。
      if (state.doc === doc && state.docPath === path) {
        state.savedSnapshot = serializeArchive(doc);
        state.mapDirty = false;
      }
      return true;
    } catch (err) {
      console.error("保存档案失败", err);
      await askConfirm("档案保存失败，可能是目标文件或目录没有写权限。", "知道了");
      return false;
    }
  });
  saveChain = run;
  return run;
}

/* ---------- 档案库（最近打开） ---------- */

async function refreshPicker(): Promise<void> {
  state.recent = await listRecentArchives();
  renderPicker();
}

function makeCardAction(label: string, title: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "archive-card__action";
  btn.title = title;
  btn.textContent = label;
  return btn;
}

function renderPicker(): void {
  archiveGrid.replaceChildren();
  const missingCount = state.recent.filter((item) => !item.exists).length;
  btnClearMissing.disabled = missingCount === 0;
  btnClearMissing.textContent =
    missingCount > 0 ? `清理已删除 (${missingCount})` : "清理已删除";
  pickerEmpty.hidden = state.recent.length > 0;

  for (const item of state.recent) {
    const card = document.createElement("article");
    card.className = item.exists ? "archive-card" : "archive-card archive-card--missing";
    card.tabIndex = 0;
    card.title = item.path;

    const name = document.createElement("h2");
    name.className = "archive-card__name";
    name.textContent = item.name;

    const path = document.createElement("p");
    path.className = "archive-card__path";
    path.textContent = item.path;

    const meta = document.createElement("p");
    meta.className = "archive-card__meta";
    meta.textContent = item.exists
      ? `最后修改 ${formatWallTime(item.updatedAt)}`
      : "文件已移动或删除 · 7 天后自动移除";

    const actions = document.createElement("div");
    actions.className = "archive-card__actions";

    const reveal = makeCardAction("📂", "在文件夹中显示");
    reveal.addEventListener("click", (event) => {
      event.stopPropagation();
      void revealRecent(item);
    });
    actions.append(reveal);

    if (!item.exists) {
      const locate = makeCardAction("定位", "文件被移动或改名了？重新选择它的位置");
      locate.addEventListener("click", (event) => {
        event.stopPropagation();
        void relocateRecent(item);
      });
      actions.append(locate);
    }

    const remove = makeCardAction("✕", "从最近列表移除（不会删除文件）");
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      void forgetRecent(item);
    });
    actions.append(remove);

    card.append(name, path, meta, actions);
    card.addEventListener("click", () => {
      void openRecentArchive(item);
    });
    card.addEventListener("keydown", (event) => {
      // 焦点在卡片里的操作按钮上时，别把 Enter/空格同时当成「打开」。
      if (event.target !== card) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void openRecentArchive(item);
      }
    });

    archiveGrid.append(card);
  }
}

async function cleanMissingRecent(): Promise<void> {
  if (state.recent.every((item) => item.exists)) return;
  const removed = await clearMissingRecentArchives();
  await refreshPicker();
  if (removed === null) {
    showToast("清理失效记录失败，请稍后重试");
    return;
  }
  showToast(
    removed > 0 ? `已清理 ${removed} 个失效记录` : "没有可清理的失效记录",
  );
}

async function forgetRecent(item: RecentArchive): Promise<void> {
  const ok = await askConfirm(
    `从最近列表移除《${item.name}》？\n只移除这条记录，不会删除文件：\n${item.path}`,
    "从列表移除",
  );
  if (!ok) return;

  await removeRecentArchive(item.path);
  await refreshPicker();
}

async function revealRecent(item: RecentArchive): Promise<void> {
  try {
    await revealFile(item.path);
  } catch (err) {
    console.error("打开文件所在目录失败", err);
    showToast("打不开文件所在目录");
  }
}

/** 文件被移动/改名后重新指定位置；只更新最近记录，不改文件内容。 */
async function relocateRecent(item: RecentArchive): Promise<void> {
  const picked = await pickArchiveFile();
  if (!picked) return;

  const doc = await readArchiveFile(picked);
  if (!doc) {
    await askConfirm("这个文件不是有效的星空档案馆存档。", "知道了");
    return;
  }

  await removeRecentArchive(item.path);
  await touchRecentArchive(picked, doc);
  await refreshPicker();
  showToast("已更新最近记录");
}

/** 打开最近列表里的文件；文件不在了就引导重新定位。 */
async function openRecentArchive(item: RecentArchive): Promise<void> {
  if (!item.exists) {
    const choice = await askChoice(
      `《${item.name}》的文件不在了：\n${item.path}\n\n可以重新选择它的位置，或只从最近列表移除。`,
      {
        ok: "重新定位…",
        alt: "从列表移除",
        cancel: "取消",
        okTone: "primary",
        altTone: "danger",
      },
    );
    if (choice === "ok") await relocateRecent(item);
    else if (choice === "alt") {
      await removeRecentArchive(item.path);
      await refreshPicker();
    }
    return;
  }

  if (!(await confirmDiscardCurrent("打开别的档案"))) return;

  const doc = await readArchiveFile(item.path);
  if (!doc) {
    const remove = await askConfirm(
      `无法读取《${item.name}》：文件不是有效的星空档案馆存档。\n要从最近列表移除这条记录吗？（不会删除文件）`,
      "从列表移除",
    );
    if (remove) {
      await removeRecentArchive(item.path);
      await refreshPicker();
    }
    return;
  }

  await openDocument(doc, item.path);
  await touchRecentArchive(item.path, doc);
  await refreshPicker();
  showToast("已打开存档");
}

async function pickArchiveFile(): Promise<string | null> {
  if (!isTauri) {
    await askConfirm("浏览器预览模式读不了本地文件，请用桌面版。", "知道了");
    return null;
  }

  const picked = await openFileDialog({
    multiple: false,
    filters: [{ name: "星空档案馆存档", extensions: ["stararchive", "json"] }],
  });
  return typeof picked === "string" && picked.trim() ? picked : null;
}

/* ---------- 检查更新 ---------- */

let checkingUpdate = false;

async function openReleasePage(url: string): Promise<void> {
  try {
    await openExternalUrl(url);
  } catch (err) {
    console.error("打开发布页失败", err);
    showToast("打不开系统浏览器");
  }
}

/** 读 GitHub 最新 release 和当前版本比较；只打开发布页，作为自动更新不可用时的兜底。 */
async function checkForUpdatesManual(): Promise<void> {
  try {
    const release = await fetchLatestRelease();
    if (!release) {
      const open = await askConfirm(
        "检查更新失败：没能获取最新版本信息（可能被网络或 GitHub 限流拦住了）。\n要打开发布页手动查看吗？",
        "打开发布页",
      );
      if (open) await openReleasePage(RELEASES_PAGE);
      return;
    }

    const cmp = compareVersions(release.tag, APP_VERSION);
    if (cmp > 0) {
      const detail = release.name && release.name !== release.tag ? `${release.name}\n\n` : "";
      const open = await askConfirm(
        `发现新版本 ${release.tag}（当前 ${APP_VERSION}）。\n\n${detail}自动更新服务暂时不可用，可以前往发布页手动下载。\n\n要打开发布页吗？`,
        "打开发布页",
      );
      if (open) await openReleasePage(release.url);
    } else if (cmp === 0) {
      await askConfirm(`已是最新版本（${APP_VERSION}）。`, "知道了");
    } else {
      await askConfirm(
        `当前版本 ${APP_VERSION} 比线上最新发布 ${release.tag} 更新。`,
        "知道了",
      );
    }
  } catch (err) {
    console.error("检查更新失败", err);
    const open = await askConfirm(
      "检查更新失败，请检查网络连接后重试。\n要打开发布页手动查看吗？",
      "打开发布页",
    );
    if (open) await openReleasePage(RELEASES_PAGE);
  }
}

function updateNotesText(notes: string | undefined, limit = 700): string {
  const text = (notes ?? "").trim();
  if (!text) return "";
  return text.length > limit ? `${text.slice(0, limit).trimEnd()}\n…` : text;
}

/** 自动更新：下载签名更新包并安装；Windows NSIS 默认安装完后重启应用。 */
async function installUpdate(update: Update): Promise<void> {
  if (hasUnsavedChanges()) {
    const proceed = await askConfirm(
      "当前档案还有未保存的改动。自动更新会重启软件，未保存的改动会丢失。\n继续更新？",
      "继续更新",
    );
    if (!proceed) {
      await update.close();
      return;
    }
  }

  btnCheckUpdate.disabled = true;
  btnCheckUpdate.textContent = "正在下载更新…";
  try {
    let total = 0;
    let downloaded = 0;
    await update.downloadAndInstall(
      (event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
          downloaded = 0;
          btnCheckUpdate.textContent = "正在下载更新…";
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          if (total > 0) {
            const percent = Math.min(100, Math.round((downloaded / total) * 100));
            btnCheckUpdate.textContent = `正在下载更新 ${percent}%`;
          }
        } else {
          btnCheckUpdate.textContent = "正在安装更新…";
        }
      },
      { restartAfterInstall: true },
    );
    btnCheckUpdate.textContent = "正在重启…";
  } catch (err) {
    console.error("自动更新失败", err);
    await update.close().catch(() => undefined);
    const open = await askConfirm(
      `自动更新失败：${String(err)}\n\n可以前往发布页手动下载更新。`,
      "打开发布页",
    );
    if (open) await openReleasePage(releaseTagUrl(update.version));
  }
}

/** 读更新清单，展示「立刻更新 / 手动去发布页」两个入口。 */
async function checkForUpdates(): Promise<void> {
  if (checkingUpdate) return;

  checkingUpdate = true;
  btnCheckUpdate.disabled = true;
  btnCheckUpdate.textContent = "检查中…";

  try {
    if (isTauri) {
      let update: Update | null = null;
      let updaterWorked = false;
      try {
        update = await checkUpdater({ timeout: 15000 });
        updaterWorked = true;
      } catch (err) {
        console.error("自动更新检查失败", err);
      }

      if (updaterWorked) {
        if (!update) {
          await askConfirm(`已是最新版本（${APP_VERSION}）。`, "知道了");
          return;
        }

        const releaseUrl = releaseTagUrl(update.version);
        const notes = updateNotesText(update.body);
        const choice = await askChoice(
          `发现新版本 ${update.version}（当前 ${update.currentVersion}）。\n\n` +
            (notes ? `${notes}\n\n` : "") +
            `发布页：${releaseUrl}\n\n` +
            "可以直接下载并安装，也可以前往发布页手动下载。",
          {
            ok: "立刻更新软件",
            okTone: "primary",
            alt: "前往发布页手动下载",
            altTone: "normal",
            cancel: "稍后",
          },
        );

        if (choice === "ok") {
          await installUpdate(update);
          return;
        }
        await update.close();
        if (choice === "alt") await openReleasePage(releaseUrl);
        return;
      }
    }

    await checkForUpdatesManual();
  } finally {
    checkingUpdate = false;
    btnCheckUpdate.disabled = false;
    btnCheckUpdate.textContent = "检查更新";
  }
}

/** 打开一份文档；docPath 为 null 表示新建后还没选保存位置。 */
async function openDocument(doc: ArchiveDoc, docPath: string | null): Promise<void> {
  clearSuspendedCalendarEdit();
  state.doc = doc;
  state.docPath = docPath;
  state.savedSnapshot = serializeArchive(doc);
  state.mapDirty = false;
  state.selectedSectionId = null;
  resetPanes();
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

  clearMapSelection();
  clearMapUndoHistory();
  clearMapAnimationState();
  closeMapContextMenu();
  closeMapMarkerMenu();
  closeTimelineContextMenu();
  draggingSectionId = null;
  document.body.classList.remove("is-section-dragging");
  boardEl.classList.remove("is-section-drop-target");

  closeLinkDialog(false);
  closeTextContextMenu();
  closeTagPicker();
  closeMarkerEditor();
  closeLinkPreview();
  closeMatchDialog();
  hidePendingJump();
  hideFormatToolbar();
  setScreen("archive");
  timeline.reset(timelineDocument(doc), state.cursor);
  renderView();
  updatePathLabel();
}

/** 打开档案时的默认游标：有内容就停在最新关键帧。 */
function initialCursor(doc: ArchiveDoc): Stamp {
  const keyframes = activeTimelineKeyframes(doc);
  if (keyframes.length > 0) return [...keyframes[keyframes.length - 1]];

  const axis = createAxis(doc.meta.units, [], { time: doc.meta.time });
  if (doc.meta.time?.mode === "custom" || doc.meta.time?.start !== undefined && doc.meta.time?.start !== null) {
    return stampFromIndex(axis.minIndex, axis);
  }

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

  const text = state.docPath
    ? state.docPath
    : `未命名 · ${doc.meta.name}（尚未保存）`;
  menubarPathEl.textContent = text;
  menubarPathEl.title = state.docPath ?? "第一次保存时选择存放位置";
  updateMenuState();
}

/* ---------- 档案主页渲染 ---------- */

function timelineKeyframesFor(doc: ArchiveDoc, sectionId: string | null): Stamp[] {
  return sectionId ? sectionKeyframeStamps(doc, sectionId) : keyframeStamps(doc);
}

function activeTimelineKeyframes(doc: ArchiveDoc): Stamp[] {
  return timelineKeyframesFor(doc, activePane().sectionId);
}

function timelineDocument(
  doc: ArchiveDoc,
  keyframes: readonly Stamp[] = activeTimelineKeyframes(doc),
): TimelineDocument {
  return {
    axis: createAxis(doc.meta.units, keyframes, { time: doc.meta.time }),
    units: doc.meta.units,
    keyframes: [...keyframes],
  };
}

let lastTimelineScopeKey = "";

/** 时间轴只显示当前活动分屏板块（或全局）的关键帧；只切分屏时不用重画整个版面。 */
function syncTimelineScope(doc: ArchiveDoc, force = false): void {
  const keyframes = activeTimelineKeyframes(doc);
  const sectionId = activePane().sectionId ?? "*";
  const key = `${sectionId}|${keyframes.map(stampKey).join(";")}`;
  if (!force && key === lastTimelineScopeKey) return;
  lastTimelineScopeKey = key;
  timeline.setDocument(timelineDocument(doc, keyframes));
}

/** 文档结构变了：重排时间轴刻度，再重画版面。 */
function renderArchive(): void {
  const doc = state.doc;
  if (!doc) return;
  syncTimelineScope(doc, true);
  renderView();
}

/** 只有游标或内容变了：不动时间轴视野。 */
function renderView(): void {
  const doc = state.doc;
  if (!doc) return;
  syncTimelineScope(doc);

  if (state.frozenTime) {
    const pane = paneById(state.frozenTime.paneId);
    if (!pane || !pane.frozen) closeFrozenTimePopover();
  }

  hideFormatToolbar();
  closeTextContextMenu();
  closeTagPicker();
  closeMarkerEditor();
  closeLinkPreview();
  closeLinkDialog(false);
  closeSectionTagPicker();
  closeSectionMenu();
  closeNewSectionMenu();
  closeMapContextMenu();
  closeMapMarkerMenu();
  closeTimelineContextMenu();
  closeEntryJump();
  closeEntryMenu();
  closeEntryPicker();

  // 分屏各自保存滚动位置；重建后按 pane.scrollTop 还原。
  const projected = projectSections(doc, state.cursor);
  renderHeader(doc);
  renderSidebar(doc, projected);
  const mapAnimationSnapshot = beginMapRenderAnimation();
  renderBoard(doc);
  markBrokenLinks();
  refreshArchiveSaveButton();

  // 富文本编辑器会按内容再长一次高度，等它跑完才恢复滚动位置
  refreshRichEditors(boardEl);
  refreshPendingJump();

  restorePaneScrolls();
  applyMapSelection();
  startMapMarkerTimeAnimations(mapAnimationSnapshot);
}

function renderHeader(doc: ArchiveDoc): void {
  archiveTitleEl.textContent = doc.meta.name;
  const timeLabel = timeBadgeLabel(doc);
  archiveUnitsEl.textContent = "设置";
  archiveUnitsEl.title = `打开历法设置（当前：${timeLabel}）`;

  const keyframes = activeTimelineKeyframes(doc);
  const latest = keyframes[keyframes.length - 1];
  const historical = latest !== undefined && compareStamps(state.cursor, latest) < 0;

  timelineCursorEl.textContent = formatDocStamp(doc, state.cursor, " ");
  timelineModeEl.hidden = !historical;
  updateTimelineNavigation(keyframes);
}

function updateTimelineNavigation(keyframes: readonly Stamp[]): void {
  const first = keyframes[0];
  const last = keyframes[keyframes.length - 1];
  btnNavFirst.disabled = !first || compareStamps(state.cursor, first) === 0;
  btnNavPrev.disabled = !keyframes.some((stamp) => compareStamps(stamp, state.cursor) < 0);
  btnNavNext.disabled = !keyframes.some((stamp) => compareStamps(stamp, state.cursor) > 0);
  btnNavLast.disabled = !last || compareStamps(state.cursor, last) === 0;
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
  closeSectionContextMenu();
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

  const keyframeSections = new Set<string>();
  const doc = state.doc;
  if (doc) {
    for (const entry of doc.entries) {
      if (entry.revisions.some((revision) => sameStamp(revision.stamp, state.cursor))) {
        keyframeSections.add(entry.sectionId);
      }
    }
    for (const section of doc.sections) {
      if (
        section.map?.backgroundRevisions?.some((revision) =>
          sameStamp(revision.stamp, state.cursor),
        )
      ) {
        keyframeSections.add(section.id);
      }
    }
  }

  for (const item of listed) {
    sectionListEl.append(
      sectionRow(
        item,
        filterActive && matchesFilter(item.section),
        keyframeSections.has(item.section.id),
      ),
    );
  }
}

function sectionRow(
  item: ProjectedSection,
  highlighted: boolean,
  hasKeyframeAtCursor: boolean,
): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "section-link";
  li.dataset.sectionId = item.section.id;
  li.draggable = true;
  li.tabIndex = 0;
  li.setAttribute("role", "button");
  li.setAttribute("aria-pressed", String(state.selectedSectionId === item.section.id));
  li.title = "单击选择；拖到分屏打开；Enter 打开";
  const openIds = openSectionIds();
  const activeSectionId = activePane().sectionId;
  if (openIds.has(item.section.id)) li.classList.add("is-active");
  if (activeSectionId === item.section.id) li.classList.add("is-active-pane");
  if (state.selectedSectionId === item.section.id) li.classList.add("is-selected");
  if (highlighted) li.classList.add("is-matched");

  const name = document.createElement("span");
  name.className = "section-link__name";
  if (!hasKeyframeAtCursor) name.classList.add("is-dim");
  name.textContent = item.section.name;

  const count = document.createElement("span");
  count.className = "section-link__count";
  count.textContent = String(item.entries.length);

  const hasPending = item.entries.some((entry) => entryHasPendingTag(entry, state.cursor));
  const label = document.createElement("span");
  label.className = "section-link__label";
  if (item.section.kind === "map") {
    const kind = document.createElement("span");
    kind.className = "section-link__kind";
    kind.textContent = "地图";
    label.append(kind);
  }
  label.append(name);
  if (hasPending) label.append(pendingDot());

  li.append(label, count);
  // 单击只选择（和右侧展示解耦）；拖到版面或 Enter 才打开。
  li.addEventListener("click", () => {
    if (Date.now() - lastSectionDragAt < 250) return;
    toggleSectionSelection(item.section.id);
  });
  li.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      selectSection(item.section.id);
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      toggleSectionSelection(item.section.id);
    }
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

/** 切换侧栏选中项；不会打开/切换右侧板块。 */
function toggleSectionSelection(sectionId: string): void {
  state.selectedSectionId = state.selectedSectionId === sectionId ? null : sectionId;
  syncSectionSelectionStyles();
}

/** 只更新行的选中样式，避免整张列表重绘导致滚动位置跳动。 */
function syncSectionSelectionStyles(): void {
  for (const row of sectionListEl.querySelectorAll<HTMLElement>(".section-link")) {
    const selected = row.dataset.sectionId === state.selectedSectionId;
    row.classList.toggle("is-selected", selected);
    row.setAttribute("aria-pressed", String(selected));
  }
}

/** 侧栏里标出「在任一分屏中打开」和「当前活动分屏」的板块。 */
function syncSidebarPaneMarkers(): void {
  const open = openSectionIds();
  const activeSectionId = activePane().sectionId;
  for (const row of sectionListEl.querySelectorAll<HTMLElement>(".section-link")) {
    const sectionId = row.dataset.sectionId ?? "";
    row.classList.toggle("is-active", open.has(sectionId));
    row.classList.toggle("is-active-pane", activeSectionId === sectionId);
  }
}

/** 切换活动分屏：只更新高亮，不重建版面，避免打断输入/滚动。 */
function setActivePane(paneId: string): void {
  if (state.activePaneId === paneId) return;
  if (!paneById(paneId)) return;
  state.activePaneId = paneId;
  for (const paneEl of boardEl.querySelectorAll<HTMLElement>(".pane")) {
    paneEl.classList.toggle("is-active", paneEl.dataset.paneId === paneId);
  }
  syncSidebarPaneMarkers();
  refreshPendingJump();
  if (state.doc) {
    renderHeader(state.doc);
    syncTimelineScope(state.doc);
  }
}

function finishSectionDrag(): void {
  draggingSectionId = null;
  linkSectionDrag = false;
  lastSectionDragAt = Date.now();
  document.body.classList.remove("is-section-dragging");
  boardEl.classList.remove("is-section-drop-target");
  for (const el of boardEl.querySelectorAll(".pane.is-section-drop-target")) {
    el.classList.remove("is-section-drop-target");
  }
  for (const el of sectionListEl.querySelectorAll(".is-dragging")) {
    el.classList.remove("is-dragging");
  }
}

/** 把板块打开到指定分屏；不改动其他分屏。 */
function openSectionInPane(paneId: string, sectionId: string): void {
  const pane = paneById(paneId);
  if (!pane) return;
  pane.sectionId = sectionId;
  pane.scrollTop = 0;
  pane.scrollReset = true;
  state.activePaneId = pane.id;
  renderView();
}

function selectSection(sectionId: string): void {
  if (!state.doc) return;
  openSectionInPane(activePane().id, sectionId);
}

/* ---------- 板块右键菜单 ---------- */

let sectionContextId: string | null = null;

function closeSectionContextMenu(): void {
  sectionContextMenu.hidden = true;
  sectionContextMenu.replaceChildren();
  sectionContextId = null;
}

function openSectionContextMenu(sectionId: string, x: number, y: number): void {
  sectionContextId = sectionId;
  sectionContextMenu.replaceChildren();

  const open = document.createElement("button");
  open.type = "button";
  open.dataset.sectionContextAction = "open";
  open.textContent = "打开板块";

  const copy = document.createElement("button");
  copy.type = "button";
  copy.dataset.sectionContextAction = "duplicate";
  copy.textContent = "复制板块";

  const separator = document.createElement("div");
  separator.className = "context-menu__sep";

  const remove = document.createElement("button");
  remove.type = "button";
  remove.dataset.sectionContextAction = "delete";
  remove.className = "is-danger";
  remove.textContent = "删除板块";

  sectionContextMenu.append(open, copy, separator, remove);
  sectionContextMenu.hidden = false;

  const width = sectionContextMenu.offsetWidth;
  const height = sectionContextMenu.offsetHeight;
  const margin = 8;
  let left = x;
  let top = y;
  if (left + width > window.innerWidth - margin) left = window.innerWidth - width - margin;
  if (top + height > window.innerHeight - margin) top = y - height;
  left = Math.max(margin, left);
  top = Math.max(margin, top);

  sectionContextMenu.style.left = `${Math.round(left)}px`;
  sectionContextMenu.style.top = `${Math.round(top)}px`;
}

/* ---------- 时间轴右键菜单 ---------- */

function closeTimelineContextMenu(): void {
  timelineContextMenu.hidden = true;
}

function openTimelineContextMenu(x: number, y: number): void {
  closeTextContextMenu();
  closeSectionContextMenu();
  closeMapContextMenu();
  closeMapMarkerMenu();
  closeSectionMenu();
  closeNewSectionMenu();
  timelineContextMenu.hidden = false;

  const width = timelineContextMenu.offsetWidth;
  const height = timelineContextMenu.offsetHeight;
  const margin = 8;
  let left = x;
  let top = y;
  if (left + width > window.innerWidth - margin) left = window.innerWidth - width - margin;
  if (top + height > window.innerHeight - margin) top = y - height;
  left = Math.max(margin, left);
  top = Math.max(margin, top);
  timelineContextMenu.style.left = `${Math.round(left)}px`;
  timelineContextMenu.style.top = `${Math.round(top)}px`;
}

interface MapContextTarget {
  sectionId: string;
  at: Stamp;
  x: number;
  y: number;
}

let mapContextTarget: MapContextTarget | null = null;

interface MapMarkerMenuTarget {
  paneId: string;
  sectionId: string;
  entryId: string;
  at: Stamp;
  x: number;
  y: number;
  targetName: string;
}

let mapMarkerMenuTarget: MapMarkerMenuTarget | null = null;

function closeMapContextMenu(): void {
  mapContextMenu.hidden = true;
  mapContextTarget = null;
}

function openMapContextMenu(
  target: MapContextTarget,
  x: number,
  y: number,
): void {
  closeMapMarkerMenu();
  mapContextTarget = target;
  mapContextMenu.hidden = false;

  const width = mapContextMenu.offsetWidth;
  const height = mapContextMenu.offsetHeight;
  const margin = 8;
  let left = x;
  let top = y;
  if (left + width > window.innerWidth - margin) left = window.innerWidth - width - margin;
  if (top + height > window.innerHeight - margin) top = y - height;
  left = Math.max(margin, left);
  top = Math.max(margin, top);
  mapContextMenu.style.left = `${Math.round(left)}px`;
  mapContextMenu.style.top = `${Math.round(top)}px`;
}

function closeMapMarkerMenu(): void {
  mapMarkerMenu.hidden = true;
  mapMarkerMenuTarget = null;
  mapMarkerMenu.classList.remove("map-marker-menu--submenu-left");
  for (const item of mapMarkerMenu.querySelectorAll<HTMLElement>(
    ".map-marker-menu__item.is-open",
  )) {
    item.classList.remove("is-open");
  }
}

function orderedMapObjectEntries(sectionId: string, at: Stamp): ProjectedEntry[] {
  const doc = state.doc;
  if (!doc) return [];
  const projected = projectSections(doc, at).find(
    (item) => item.section.id === sectionId,
  );
  if (!projected) return [];
  return projected.entries
    .map((entry, index) => ({ entry, index }))
    .filter((item) => item.entry.mapTargetSectionId)
    .sort(
      (a, b) =>
        (a.entry.mapLayer ?? 0) - (b.entry.mapLayer ?? 0) || a.index - b.index,
    )
    .map((item) => item.entry);
}

function renderMapMarkerSelectSubmenu(target: MapMarkerMenuTarget): void {
  mapMarkerSelectSubmenu.replaceChildren();
  const card = document.getElementById(
    `section-${target.paneId}-${target.sectionId}`,
  );
  if (!card) {
    const empty = document.createElement("div");
    empty.className = "map-marker-menu__empty";
    empty.textContent = "附近没有其它板块物件";
    mapMarkerSelectSubmenu.append(empty);
    return;
  }

  const markers = [...card.querySelectorAll<HTMLElement>(".map-marker--section")];
  const targetMarker = markers.find((marker) => marker.dataset.entryId === target.entryId);
  const targetRect = targetMarker
    ?.querySelector<HTMLElement>(".map-marker__object")
    ?.getBoundingClientRect();
  const radius = Math.max(120, (targetRect?.width ?? 60) * 0.85);

  const candidates = markers
    .filter((marker) => marker.dataset.entryId !== target.entryId)
    .map((marker) => {
      const rect = marker
        .querySelector<HTMLElement>(".map-marker__object")
        ?.getBoundingClientRect();
      const centerX = (rect?.left ?? 0) + (rect?.width ?? 0) / 2;
      const centerY = (rect?.top ?? 0) + (rect?.height ?? 0) / 2;
      return {
        marker,
        distance: Math.hypot(centerX - target.x, centerY - target.y),
        threshold: Math.max(radius, (rect?.width ?? 60) * 0.8),
      };
    })
    .filter((item) => item.distance <= item.threshold)
    .sort((a, b) => a.distance - b.distance);

  if (candidates.length === 0) {
    const empty = document.createElement("div");
    empty.className = "map-marker-menu__empty";
    empty.textContent = "附近没有其它板块物件";
    mapMarkerSelectSubmenu.append(empty);
    return;
  }

  for (const { marker } of candidates) {
    const entryId = marker.dataset.entryId;
    if (!entryId) continue;
    const targetSection = state.doc?.sections.find(
      (section) => section.id === marker.dataset.targetSectionId,
    );
    const name =
      targetSection?.name.trim() ||
      marker.querySelector<HTMLElement>(".map-marker__label")?.textContent ||
      "板块物件";

    const button = document.createElement("button");
    button.type = "button";
    button.className = "map-marker-menu__candidate";
    button.role = "menuitem";
    button.title = `选择《${name}》`;

    const avatar = document.createElement("span");
    avatar.className = "map-marker-menu__candidate-avatar";
    if (targetSection?.avatar) {
      const image = document.createElement("img");
      image.src = targetSection.avatar.data;
      image.alt = "";
      image.draggable = false;
      avatar.append(image);
    } else {
      avatar.textContent = targetSection ? sectionAvatarInitial(targetSection.name) : "?";
    }

    const label = document.createElement("span");
    label.className = "map-marker-menu__candidate-name";
    label.textContent = name;
    button.append(avatar, label);
    button.addEventListener("click", () => {
      setMapSelection(target.paneId, target.sectionId, entryId);
      closeMapMarkerMenu();
      document
        .getElementById(`section-${target.paneId}-${target.sectionId}`)
        ?.querySelector<HTMLElement>(".map-viewport")
        ?.focus({ preventScroll: true });
    });
    mapMarkerSelectSubmenu.append(button);
  }
}

function setMapMarkerLayerMenuState(target: MapMarkerMenuTarget): void {
  const ordered = orderedMapObjectEntries(target.sectionId, target.at);
  const index = ordered.findIndex((entry) => entry.entryId === target.entryId);
  const canUp = index >= 0 && index < ordered.length - 1;
  const canDown = index > 0;

  for (const button of mapMarkerLayerSubmenu.querySelectorAll<HTMLButtonElement>(
    "[data-marker-layer]",
  )) {
    const action = button.dataset.markerLayer;
    button.disabled = action === "up" || action === "top" ? !canUp : !canDown;
  }
}

function openMapMarkerMenu(target: MapMarkerMenuTarget): void {
  closeTextContextMenu();
  closeSectionContextMenu();
  closeSectionMenu();
  closeNewSectionMenu();
  closeMapContextMenu();
  closeLinkPreview();
  closeMapMarkerMenu();

  mapMarkerMenuTarget = target;
  mapMarkerMenuTitle.textContent = target.targetName || "板块物件";
  renderMapMarkerSelectSubmenu(target);
  setMapMarkerLayerMenuState(target);

  const visibleEntry = orderedMapObjectEntries(target.sectionId, target.at).find(
    (entry) => entry.entryId === target.entryId,
  );
  const showLabel = visibleEntry?.mapShowLabel !== false;
  mapMarkerToggleLabelBtn.disabled = !visibleEntry;
  mapMarkerToggleLabelBtn.textContent = showLabel ? "关闭标题显示" : "开启标题显示";
  mapMarkerToggleLabelBtn.title = visibleEntry
    ? showLabel
      ? "隐藏物件下方的标题"
      : "显示物件下方的标题"
    : "当前物件不可见";

  const doc = state.doc;
  const entry = doc?.entries.find((item) => item.id === target.entryId);
  const hasRevision = entry?.revisions.some((revision) =>
    sameStamp(revision.stamp, target.at),
  );
  mapMarkerDeleteKeyframeBtn.disabled = !hasRevision;
  mapMarkerDeleteKeyframeBtn.title = hasRevision
    ? `删除 ${formatLooseStamp(doc, target.at, " ")} 的关键帧`
    : "当前时间点没有这条写入的关键帧";

  mapMarkerMenu.hidden = false;
  const width = mapMarkerMenu.offsetWidth;
  const height = mapMarkerMenu.offsetHeight;
  const margin = 8;
  let left = target.x;
  let top = target.y;
  if (left + width > window.innerWidth - margin) left = window.innerWidth - width - margin;
  if (top + height > window.innerHeight - margin) top = target.y - height;
  left = Math.max(margin, left);
  top = Math.max(margin, top);
  mapMarkerMenu.classList.toggle(
    "map-marker-menu--submenu-left",
    left + width + 190 > window.innerWidth - margin,
  );
  mapMarkerMenu.style.left = `${Math.round(left)}px`;
  mapMarkerMenu.style.top = `${Math.round(top)}px`;
}

function adjustMapObjectLayer(
  target: MapMarkerMenuTarget,
  action: string,
): void {
  const doc = state.doc;
  if (!doc) return;
  const ordered = orderedMapObjectEntries(target.sectionId, target.at);
  const index = ordered.findIndex((entry) => entry.entryId === target.entryId);
  if (index < 0) return;

  let newIndex = index;
  if (action === "up") newIndex = Math.min(ordered.length - 1, index + 1);
  else if (action === "down") newIndex = Math.max(0, index - 1);
  else if (action === "top") newIndex = ordered.length - 1;
  else if (action === "bottom") newIndex = 0;
  if (newIndex === index) return;

  const nextOrder = [...ordered];
  const [moved] = nextOrder.splice(index, 1);
  if (!moved) return;
  nextOrder.splice(newIndex, 0, moved);

  let nextDoc = doc;
  nextOrder.forEach((entry, layer) => {
    if ((entry.mapLayer ?? 0) === layer) return;
    nextDoc = saveRevision(
      nextDoc,
      entry.entryId,
      target.at,
      mapObjectRevisionInput(entry, { mapLayer: layer }),
    );
  });
  state.doc = nextDoc;
  recordMapUndo(newId("undo"), "调整板块物件图层", doc, state.doc);
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast("图层已调整");
}

function toggleMapObjectLabel(target: MapMarkerMenuTarget): void {
  const doc = state.doc;
  if (!doc) return;
  const entry = orderedMapObjectEntries(target.sectionId, target.at).find(
    (item) => item.entryId === target.entryId,
  );
  if (!entry) return;
  const showLabel = entry.mapShowLabel !== false;
  state.doc = saveRevision(
    doc,
    entry.entryId,
    target.at,
    mapObjectRevisionInput(entry, { mapShowLabel: !showLabel }),
  );
  recordMapUndo(newId("undo"), "切换板块物件标题显示", doc, state.doc);
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(showLabel ? "已关闭标题显示" : "已开启标题显示");
}

async function deleteMapObjectKeyframe(target: MapMarkerMenuTarget): Promise<void> {  const doc = state.doc;
  if (!doc) return;
  const entry = doc.entries.find((item) => item.id === target.entryId);
  const revision = entry?.revisions.find((item) => sameStamp(item.stamp, target.at));
  if (!entry || !revision) return;
  const only = entry.revisions.length === 1;
  const ok = await askConfirm(
    `删除 ${formatDocStamp(doc, target.at, " ")} 的关键帧？` +
      (only
        ? "\n这是这个板块物件唯一的关键帧，删除后它会从地图上消失。"
        : "\n删除后，这个时间点会改用前一个版本。"),
    "删除关键帧",
  );
  if (!ok) return;

  state.doc = deleteRevisionAt(doc, target.entryId, target.at);
  recordMapUndo(newId("undo"), "删除板块物件关键帧", doc, state.doc);
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast("已删除关键帧");
}

async function deleteMapObjectEntry(target: MapMarkerMenuTarget): Promise<void> {
  const doc = state.doc;
  if (!doc) return;
  const ok = await askConfirm(
    `彻底删除板块物件《${target.targetName}》？\n它在整个时间线上的所有版本都会被删除，无法找回。`,
    "彻底删除",
  );
  if (!ok) return;

  closeMapMarkerMenu();
  if (mapSelection?.entryId === target.entryId) clearMapSelection();
  state.doc = deleteEntryForever(doc, target.entryId);
  recordMapUndo(newId("undo"), "删除板块物件", doc, state.doc);
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast("板块物件已彻底删除");
}

async function deleteSelectedMapObject(): Promise<void> {
  const selection = mapSelection;
  const doc = state.doc;
  if (!selection || !doc) return;
  const marker = findMapSelectionMarker(selection)?.marker;
  const targetName =
    marker?.querySelector<HTMLElement>(".map-marker__label")?.textContent?.trim() ||
    "板块物件";
  closeMapMarkerMenu();
  await deleteMapObjectEntry({
    paneId: selection.paneId,
    sectionId: selection.sectionId,
    entryId: selection.entryId,
    at: [...paneDisplayCursor(paneById(selection.paneId) ?? activePane())],
    x: 0,
    y: 0,
    targetName,
  });
}

/** 复制板块：保留全部版本，选中副本但不切换右侧版面。 */
function copySection(sectionId: string): void {
  const doc = state.doc;
  if (!doc) return;

  const result = duplicateSection(doc, sectionId);
  if (!result.sectionId) return;

  state.doc = result.doc;
  state.selectedSectionId = result.sectionId;
  persist();
  renderArchive();
  refreshArchiveSaveButton();

  const copy = result.doc.sections.find((section) => section.id === result.sectionId);
  sectionListEl
    .querySelector<HTMLElement>(`[data-section-id="${result.sectionId}"]`)
    ?.scrollIntoView({ block: "nearest" });
  showToast(`已复制板块《${copy?.name ?? "副本"}》`);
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
    chip.title = `点击替换标签「${tag}」；Ctrl+点击在左侧筛选这个标签`;
    chip.addEventListener("click", (event) => {
      if (event.ctrlKey) {
        toggleTagFilter(tag);
        renderView();
        renderTagsPopover();
        return;
      }
      openSectionTagPicker(section.id, chip, "replace", tag);
    });
    container.append(chip);
  }

  const add = document.createElement("button");
  add.type = "button";
  add.className = "chip chip--edit";
  add.textContent = "修改";
  add.title = "修改板块标签";
  add.addEventListener("click", () => openSectionTagPicker(section.id, add, "manage", null));
  container.append(add);
}

/** 冻结快照里的标签只展示，不响应点击。 */
function renderStaticTagChips(container: HTMLElement, section: Section): void {
  container.replaceChildren();
  for (const tag of section.tags) {
    const chip = document.createElement("span");
    chip.className = "chip chip--tag chip--static";
    chip.textContent = tag;
    container.append(chip);
  }
}

/* ---------- 新建板块菜单 ---------- */

function openNewSectionMenu(trigger: HTMLElement): void {
  if (!state.doc) return;

  if (newSectionMenu.matches(":popover-open")) {
    closeNewSectionMenu();
    return;
  }

  renderNewSectionTemplates();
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
  if (state.linkPreview?.pinned || linkSectionDrag) return;
  linkPreviewTimer = window.setTimeout(() => {
    linkPreviewTimer = undefined;
    if (!state.linkPreview?.pinned && !linkSectionDrag) closeLinkPreview();
  }, 180);
}

function jumpToSection(sectionId: string, paneId?: string): void {
  const doc = state.doc;
  if (!doc) return;

  const section = doc.sections.find((item) => item.id === sectionId);
  if (!section) {
    showToast("目标板块已不存在");
    closeLinkPreview();
    return;
  }

  const pane = (paneId ? paneById(paneId) : undefined) ?? activePane();
  state.tagFilter = [];
  pane.sectionId = section.id;
  pane.scrollTop = 0;
  pane.scrollReset = true;
  state.activePaneId = pane.id;
  closeTagsPopover();
  closeLinkPreview();
  closeTextContextMenu();
  closeTagPicker();
  renderView();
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
  const pane = activePane();
  if (!state.doc || !pane.sectionId) {
    hidePendingJump();
    return;
  }

  const paneEl = boardEl.querySelector<HTMLElement>(`.pane[data-pane-id="${pane.id}"]`);
  const scroll = paneEl?.querySelector<HTMLElement>(".pane__scroll");
  if (!paneEl || !scroll) {
    hidePendingJump();
    return;
  }

  const tags = [...scroll.querySelectorAll<HTMLElement>(".inline-tag--pending")];
  if (tags.length === 0) {
    hidePendingJump();
    return;
  }

  const boardRect = scroll.getBoundingClientRect();
  const sticky = paneEl.querySelector<HTMLElement>(".section-card__sticky");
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

  const previewAt = paneDisplayCursor(activePane());
  const projected = projectSections(doc, previewAt).find(
    (item) => item.section.id === section.id,
  );
  const entries = projected?.entries ?? [];
  const markers = markerDisplayMapAt(doc, previewAt);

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
    title.textContent = markerTitleText(entry.title, entry.titleSpans, markers);
    block.append(title);

    const displayBody = textWithMarkerValues(entry.body, entry.spans, markers);
    if (displayBody.trim()) {
      const body = document.createElement("p");
      body.className = "link-preview__entry-body";
      body.textContent = displayBody.replace(/\s+$/, "");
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

/** 行内引用和地图板块物件共用悬停预览；地图物件以头像圆形作为锚点。 */
function linkPreviewHit(
  element: Element | null,
): { sectionId: string; root: HTMLElement; anchor: HTMLElement } | null {
  if (element?.closest(".map-selection")) return null;

  const ref = element?.closest<HTMLElement>(".ref") ?? null;
  if (ref) {
    const sectionId = ref.dataset.sectionId;
    return sectionId ? { sectionId, root: ref, anchor: ref } : null;
  }

  const marker = element?.closest<HTMLElement>(".map-marker[data-target-section-id]") ?? null;
  if (marker) {
    const sectionId = marker.dataset.targetSectionId;
    if (!sectionId) return null;
    const anchor = marker.querySelector<HTMLElement>(".map-marker__object") ?? marker;
    return { sectionId, root: marker, anchor };
  }
  return null;
}

function showLinkPreview(sectionId: string, anchor: HTMLElement): void {  if (!state.doc) return;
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
    range: selection.range ?? null,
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
  if (
    picker.range &&
    picker.range.startContainer.isConnected &&
    picker.editor.element.contains(picker.range.startContainer) &&
    picker.editor.element.contains(picker.range.endContainer)
  ) {
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(picker.range.cloneRange());
    }
  } else {
    picker.editor.setSelection(picker.start, picker.end);
  }
  if (!picker.editor.insertTag(kind)) {
    showToast("无法在这里插入状态标记：请换一个正文位置。");
  }
}

/* ---------- 行内数据 / 计算标记 ---------- */

/** 当前分屏快照里真正可见的条目：存档投影 + 绑定在该时间点的草稿。 */
function markerSnapshotEntries(doc: ArchiveDoc, at: Stamp): MarkerSnapshotEntry[] {
  const drafts = new Map<string, EntryDraft>();
  for (const draft of state.drafts) {
    if (draft.entryId && sameStamp(draft.stamp, at)) drafts.set(draft.entryId, draft);
  }

  const result: MarkerSnapshotEntry[] = [];
  for (const projected of projectSections(doc, at)) {
    for (const entry of projected.entries) {
      const draft = drafts.get(entry.entryId);
      result.push({
        entryId: entry.entryId,
        sectionId: projected.section.id,
        spans: draft?.spans ?? entry.spans,
        titleSpans: draft?.titleSpans ?? entry.titleSpans,
      });
    }
    for (const draft of state.drafts) {
      if (
        draft.entryId === null &&
        draft.sectionId === projected.section.id &&
        sameStamp(draft.stamp, at)
      ) {
        result.push({
          entryId: null,
          sectionId: projected.section.id,
          spans: draft.spans,
          titleSpans: draft.titleSpans,
        });
      }
    }
  }
  return result;
}

/** 当前分屏时间点上全部行内标记的显示值。 */
function markerDisplayMapAt(doc: ArchiveDoc, at: Stamp): Map<string, MarkerDisplay> {
  return evaluateMarkers(doc, {
    at,
    entries: markerSnapshotEntries(doc, at),
  });
}

/** 编辑区里标记内容发生变化后，就地重算并刷新所有分屏里的标记 chip，不重建卡片。 */
function refreshMarkerChipDisplays(): void {
  const doc = state.doc;
  if (!doc) return;
  for (const paneEl of boardEl.querySelectorAll<HTMLElement>(".pane")) {
    const pane = paneById(paneEl.dataset.paneId ?? "");
    if (!pane) continue;
    const displays = markerDisplayMapAt(doc, paneDisplayCursor(pane));
    for (const root of paneEl.querySelectorAll<HTMLElement>(".rich-editor")) {
      editorFromNode(root)?.refreshMarkers(displays);
    }
  }
}

/** 只比较标记对象本身；普通文字/格式变化不触发全分屏重算。 */
function markerSignatureOf(spans: readonly TextSpan[]): string {
  return spans
    .filter((span) => span.marker !== undefined)
    .map((span) => JSON.stringify(span.marker))
    .join("|");
}

/** 把正文里的标记换成当前显示文字；状态标签/图片本身不占正文，维持原样跳过。 */
function markerTitleText(
  title: string,
  spans: readonly TextSpan[] | undefined,
  markers: ReadonlyMap<string, MarkerDisplay>,
): string {
  return textWithMarkerValues(title, spans ?? [], markers).trim() || "（空标题）";
}

function textWithMarkerValues(
  body: string,
  spans: readonly TextSpan[],
  markers: ReadonlyMap<string, MarkerDisplay>,
): string {
  const markerSpans = spans
    .filter((span) => span.marker !== undefined)
    .sort((a, b) => a.start - b.start);
  if (markerSpans.length === 0) return body;

  let result = "";
  let cursor = 0;
  for (const span of markerSpans) {
    const at = Math.max(0, Math.min(body.length, span.start));
    result += body.slice(cursor, at);
    result += markers.get(span.marker!.id)?.text ?? fallbackMarkerDisplay(span.marker!).text;
    cursor = at;
  }
  result += body.slice(cursor);
  return result;
}

/** previous() 的时间跨度范围取决于当前历法的层级数量。 */
function markerLevelCount(doc: ArchiveDoc): number {
  return createAxis(doc.meta.units, keyframeStamps(doc), { time: doc.meta.time }).units.length;
}

/** 当前板块里已经出现过的数据名（含草稿），按出现次数排序。 */
function dataNamesInSection(doc: ArchiveDoc, at: Stamp, sectionId: string): string[] {
  const counts = new Map<string, number>();
  for (const entry of markerSnapshotEntries(doc, at)) {
    if (entry.sectionId !== sectionId) continue;
    for (const span of [...entry.spans, ...(entry.titleSpans ?? [])]) {
      if (span.marker?.kind !== "data") continue;
      const name = span.marker.name.trim();
      if (!name) continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || tagCollator.compare(a[0], b[0]))
    .map(([name]) => name);
}

/* ---------- 标记编辑浮窗 ---------- */

let markerEditorFinalizing = false;

interface MarkerEditorDrag {
  pointerId: number;
  offsetX: number;
  offsetY: number;
}

let markerEditorDrag: MarkerEditorDrag | null = null;

function beginMarkerEditorDrag(event: PointerEvent): void {
  const active = state.markerEditor;
  if (!active || event.button !== 0) return;
  const target = event.target as Element | null;
  if (target?.closest("input, button, textarea, select")) return;
  const rect = markerEditorEl.getBoundingClientRect();
  markerEditorDrag = {
    pointerId: event.pointerId,
    offsetX: event.clientX - rect.left,
    offsetY: event.clientY - rect.top,
  };
  active.manualPositioned = true;
  markerEditorEl.classList.add("is-dragging");
  markerDataSuggestions.hidden = true;
  window.addEventListener("pointermove", moveMarkerEditorDrag);
  window.addEventListener("pointerup", endMarkerEditorDrag);
  window.addEventListener("pointercancel", endMarkerEditorDrag);
  event.preventDefault();
}

function moveMarkerEditorDrag(event: PointerEvent): void {
  const drag = markerEditorDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  const margin = 8;
  const width = markerEditorEl.offsetWidth;
  const height = markerEditorEl.offsetHeight;
  const left = Math.min(
    window.innerWidth - width - margin,
    Math.max(margin, event.clientX - drag.offsetX),
  );
  const top = Math.min(
    window.innerHeight - height - margin,
    Math.max(margin, event.clientY - drag.offsetY),
  );
  markerEditorEl.style.left = `${Math.round(left)}px`;
  markerEditorEl.style.top = `${Math.round(top)}px`;
}

function endMarkerEditorDrag(event?: PointerEvent): void {
  if (event && markerEditorDrag && event.pointerId !== markerEditorDrag.pointerId) return;
  markerEditorDrag = null;
  markerEditorEl.classList.remove("is-dragging");
  window.removeEventListener("pointermove", moveMarkerEditorDrag);
  window.removeEventListener("pointerup", endMarkerEditorDrag);
  window.removeEventListener("pointercancel", endMarkerEditorDrag);
}

function markerEditorContextFor(editor: RichTextEditor): { at: Stamp; sectionId: string } | null {
  const paneEl = editor.element.closest<HTMLElement>(".pane");
  const pane = paneEl?.dataset.paneId ? paneById(paneEl.dataset.paneId) : undefined;
  const sectionId = editor.element.closest<HTMLElement>(".section-card")?.dataset.sectionId;
  if (!pane || !sectionId) return null;
  return { at: paneDisplayCursor(pane), sectionId };
}

function focusMarkerEditorField(kind: "data" | "calc"): void {
  if (kind === "calc" || markerDataNameInput.value.trim()) {
    markerContentInput.focus();
    markerContentInput.select();
  } else {
    markerDataNameInput.focus();
    markerDataNameInput.select();
  }
}

function markerContentIsFormula(): boolean {
  return markerContentInput.value.trimStart().startsWith("=");
}

function syncMarkerEditorMode(kind: "data" | "calc"): void {
  const active = state.markerEditor;
  if (active) active.kind = kind;
  markerFormulaControls.hidden = kind !== "calc";
  markerEditorReferenceError.hidden = true;
  markerEditorReferenceError.textContent = "";
  markerContentInput.classList.remove("has-missing-reference");
  if (kind === "calc" && active) {
    if (markerScopePanel.childElementCount === 0) {
      renderMarkerScopePanel(undefined, active.sectionId, active.at);
    }
    updateMarkerEditorReferenceError();
  } else {
    markerScopePanel.hidden = true;
    markerDataSuggestions.hidden = true;
  }
}

function positionMarkerEditor(anchor: MarkerEditorState["anchor"]): void {
  if (state.markerEditor?.manualPositioned) return;
  const margin = 8;
  const gap = 6;
  const width = markerEditorEl.offsetWidth;
  const height = markerEditorEl.offsetHeight;
  let left = anchor.left;
  let top = anchor.top + anchor.height + gap;
  if (top + height > window.innerHeight - margin) {
    top = anchor.top - height - gap;
  }
  left = Math.max(margin, Math.min(window.innerWidth - width - margin, left));
  top = Math.max(margin, Math.min(window.innerHeight - height - margin, top));
  markerEditorEl.style.left = `${Math.round(left)}px`;
  markerEditorEl.style.top = `${Math.round(top)}px`;
}

function markerScopeFromPanel(): MarkerScope {
  const entries: string[] = [];
  const sections: string[] = [];
  for (const input of markerScopePanel.querySelectorAll<HTMLInputElement>("[data-scope-entry]")) {
    if (input.checked) entries.push(input.value);
  }
  for (const input of markerScopePanel.querySelectorAll<HTMLInputElement>("[data-scope-section]")) {
    if (input.checked) sections.push(input.value);
  }
  return { entries, sections };
}

function updateMarkerScopeSummary(): void {
  const scope = markerScopeFromPanel();
  const parts: string[] = [];
  if (scope.entries.length > 0) parts.push(`${scope.entries.length} 个条目`);
  if (scope.sections.length > 0) parts.push(`${scope.sections.length} 个板块`);
  markerScopeBtn.textContent = parts.length > 0 ? `范围：${parts.join(" + ")}` : "范围：本板块";
}

function appendScopeCheckbox(
  parent: HTMLElement,
  labelText: string,
  value: string,
  kind: "entry" | "section",
  checked: boolean,
): void {
  const label = document.createElement("label");
  label.className = "marker-scope__option";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.value = value;
  input.checked = checked;
  input.dataset[kind === "entry" ? "scopeEntry" : "scopeSection"] = "1";
  input.dataset.scopeLabel = labelText;
  const text = document.createElement("span");
  text.textContent = labelText;
  label.append(input, text);
  parent.append(label);
}

function renderMarkerScopePanel(scope: MarkerScope | undefined, sectionId: string, at: Stamp): void {
  const doc = state.doc;
  markerScopePanel.replaceChildren();
  markerScopePanel.hidden = true;
  if (!doc) return;

  const hint = document.createElement("p");
  hint.className = "marker-scope__hint";
  hint.textContent = "不勾选 = 当前板块的全部可见数据；勾选后只使用所选项。";
  markerScopePanel.append(hint);

  const search = document.createElement("input");
  search.type = "search";
  search.className = "marker-scope__search";
  search.placeholder = "模糊搜索条目或板块…";
  search.setAttribute("aria-label", "搜索范围");
  search.autocomplete = "off";
  markerScopePanel.append(search);

  const projected = projectSections(doc, at).find((item) => item.section.id === sectionId);
  const markers = markerDisplayMapAt(doc, at);
  const entryItems: { id: string; title: string }[] = [];
  const seenEntries = new Set<string>();
  for (const entry of projected?.entries ?? []) {
    const hasData = [...entry.titleSpans, ...entry.spans].some(
      (span) => Boolean(span.marker?.name.trim()),
    );
    if (!hasData && !(scope?.entries.includes(entry.entryId) ?? false)) continue;
    entryItems.push({
      id: entry.entryId,
      title: markerTitleText(entry.title, entry.titleSpans, markers),
    });
    seenEntries.add(entry.entryId);
  }
  // 已选但当前时间点不可见的条目也保留，避免打开一次编辑器就把范围删掉。
  for (const entryId of scope?.entries ?? []) {
    if (seenEntries.has(entryId)) continue;
    const entry = findEntry(doc, entryId);
    const revision = entry ? revisionAt(entry, at) ?? entry.revisions[entry.revisions.length - 1] : undefined;
    entryItems.push({
      id: entryId,
      title: revision?.title.trim() || (entry ? "（当前不可见的条目）" : "（已不存在的条目）"),
    });
    seenEntries.add(entryId);
  }

  const groups: HTMLElement[] = [];
  if (entryItems.length > 0) {
    const group = document.createElement("div");
    group.className = "marker-scope__group";
    group.dataset.scopeKind = "entry";
    const title = document.createElement("div");
    title.className = "marker-scope__group-title";
    title.textContent = "条目";
    group.append(title);
    for (const entry of entryItems) {
      appendScopeCheckbox(
        group,
        entry.title,
        entry.id,
        "entry",
        scope?.entries.includes(entry.id) ?? false,
      );
    }
    markerScopePanel.append(group);
    groups.push(group);
  }

  const sectionItems: { id: string; name: string }[] = [];
  const seenSections = new Set<string>();
  for (const section of doc.sections) {
    sectionItems.push({ id: section.id, name: section.name });
    seenSections.add(section.id);
  }
  for (const sectionIdItem of scope?.sections ?? []) {
    if (seenSections.has(sectionIdItem)) continue;
    sectionItems.push({ id: sectionIdItem, name: "（已不存在的板块）" });
    seenSections.add(sectionIdItem);
  }

  if (sectionItems.length > 0) {
    const group = document.createElement("div");
    group.className = "marker-scope__group";
    group.dataset.scopeKind = "section";
    const title = document.createElement("div");
    title.className = "marker-scope__group-title";
    title.textContent = "整个板块";
    group.append(title);
    for (const section of sectionItems) {
      appendScopeCheckbox(
        group,
        section.id === sectionId ? `本板块：${section.name}` : section.name,
        section.id,
        "section",
        scope?.sections.includes(section.id) ?? false,
      );
    }
    markerScopePanel.append(group);
    groups.push(group);
  }

  if (entryItems.length === 0 && sectionItems.length === 0) {
    const empty = document.createElement("p");
    empty.className = "marker-scope__hint";
    empty.textContent = "当前没有可选的条目或板块。";
    markerScopePanel.append(empty);
  }

  const noMatch = document.createElement("p");
  noMatch.className = "marker-scope__hint marker-scope__no-match";
  noMatch.textContent = "没有匹配的条目或板块。";
  noMatch.hidden = true;
  markerScopePanel.append(noMatch);

  const applySearch = (): void => {
    const tokens = search.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    let found = false;
    for (const group of groups) {
      let visible = false;
      for (const option of group.querySelectorAll<HTMLElement>(".marker-scope__option")) {
        const label = (option.querySelector<HTMLInputElement>("input")?.dataset.scopeLabel ?? "")
          .toLocaleLowerCase();
        const matched =
          tokens.length === 0 ||
          tokens.every((token) => fuzzyScore(label, token) !== null);
        option.hidden = !matched;
        if (matched) visible = true;
      }
      group.hidden = !visible;
      if (visible) found = true;
    }
    noMatch.hidden = found || tokens.length === 0;
  };
  search.addEventListener("input", applySearch);
  applySearch();

  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "marker-scope__clear";
  clear.textContent = "清空，使用整个当前板块";
  clear.addEventListener("click", () => {
    for (const input of markerScopePanel.querySelectorAll<HTMLInputElement>("input")) {
      if (input.type === "checkbox") input.checked = false;
    }
    updateMarkerScopeSummary();
  });
  markerScopePanel.append(clear);

  for (const input of markerScopePanel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    input.addEventListener("change", updateMarkerScopeSummary);
  }
  updateMarkerScopeSummary();
}

function showMarkerDataSuggestions(): void {
  const active = state.markerEditor;
  if (!active || !state.doc) {
    markerDataSuggestions.hidden = true;
    return;
  }
  if (document.activeElement !== markerDataNameInput) {
    markerDataSuggestions.hidden = true;
    return;
  }

  const query = markerDataNameInput.value;
  const names = dataNamesInSection(state.doc, active.at, active.sectionId);
  const matched = filterTagsByQuery(
    names.map((tag) => ({ tag })),
    query,
  ).slice(0, 8);

  markerDataSuggestions.replaceChildren();
  if (matched.length === 0) {
    if (names.length === 0) {
      markerDataSuggestions.hidden = true;
      return;
    }
    const empty = document.createElement("div");
    empty.className = "marker-suggestions__empty";
    empty.textContent = "没有匹配的数据名，可以直接输入新名称";
    markerDataSuggestions.append(empty);
    markerDataSuggestions.hidden = false;
    return;
  }

  for (const item of matched) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "marker-suggestions__item";
    button.textContent = item.tag;
    button.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      markerDataNameInput.value = item.tag;
      markerDataSuggestions.hidden = true;
      focusMarkerEditorField(active.kind);
      markerEditorStatus.hidden = true;
    });
    markerDataSuggestions.append(button);
  }

  const newHint = document.createElement("button");
  newHint.type = "button";
  newHint.className = "marker-suggestions__button";
  newHint.textContent = "当前输入可直接作为新名称";
  newHint.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    markerDataSuggestions.hidden = true;
    markerDataNameInput.focus();
  });
  markerDataSuggestions.append(newHint);
  markerDataSuggestions.hidden = false;
}

function openMarkerEditorPane(options: {
  editor: RichTextEditor;
  kind: "data" | "calc";
  marker: InlineMarker;
  isNew: boolean;
  at: Stamp;
  sectionId: string;
  start: number;
  end: number;
  range?: Range | null;
  anchor: MarkerEditorState["anchor"];
}): void {
  closeTextContextMenu();
  closeTagPicker();
  closeLinkPreview();
  markerEditorFinalizing = false;

  state.markerEditor = {
    editor: options.editor,
    markerId: options.marker.id,
    kind: options.kind,
    isNew: options.isNew,
    at: [...options.at],
    sectionId: options.sectionId,
    start: options.start,
    end: options.end,
    range: options.range ?? null,
    anchor: { ...options.anchor },
    manualPositioned: false,
  };

  markerEditorTitle.textContent = "行内标记";
  markerEditorId.hidden = false;
  markerEditorId.textContent = markerReference(options.marker.id);
  markerEditorId.title = `引用 ID：${options.marker.id}`;
  markerEditorStatus.hidden = true;
  markerEditorStatus.textContent = "";
  markerDataSuggestions.hidden = true;
  markerScopePanel.hidden = true;
  markerScopePanel.replaceChildren();

  markerDataNameInput.value = options.marker.name;
  markerContentInput.value =
    options.marker.kind === "calc"
      ? `=${normalizeFormulaFunctionCase(options.marker.formula.replace(/^=/, ""))}`
      : options.marker.value;
  if (options.marker.kind === "calc") {
    renderMarkerScopePanel(options.marker.scope, options.sectionId, options.at);
  }

  markerEditorEl.hidden = false;
  positionMarkerEditor(state.markerEditor.anchor);
  syncMarkerEditorMode(options.kind);
  if (options.kind === "calc") {
    focusMarkerEditorField("calc");
    updateMarkerEditorReferenceError();
  } else {
    focusMarkerEditorField("data");
  }
  showMarkerDataSuggestions();
}

function openMarkerEditorForChip(chip: HTMLElement): void {
  const editor = editorFromNode(chip);
  if (!editor) return;
  const markerId = chip.dataset.markerId;
  if (!markerId) return;
  const marker = editor.getMarker(markerId);
  if (!marker) return;
  if (state.markerEditor) return;

  const context = markerEditorContextFor(editor);
  if (!context) return;
  const rect = chip.getBoundingClientRect();
  openMarkerEditorPane({
    editor,
    kind: marker.kind,
    marker,
    isNew: false,
    at: context.at,
    sectionId: context.sectionId,
    start: 0,
    end: 0,
    anchor: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
  });
}

function openNewMarkerEditor(kind: "data" | "calc", selection: LinkSelection, x: number, y: number): void {
  const context = markerEditorContextFor(selection.editor);
  if (!context) return;
  if (state.markerEditor) return;
  const marker: InlineMarker =
    kind === "data"
      ? { id: newMarkerId(), kind: "data", name: "", value: "" }
      : { id: newMarkerId(), kind: "calc", name: "", formula: "" };
  openMarkerEditorPane({
    editor: selection.editor,
    kind,
    marker,
    isNew: true,
    at: context.at,
    sectionId: context.sectionId,
    start: selection.start,
    end: selection.end,
    range: selection.range ?? null,
    anchor: { left: x, top: y, width: 0, height: 0 },
  });
}

function buildMarkerFromEditor(active: MarkerEditorState): InlineMarker {
  const content = markerContentInput.value.trim();
  if (!content.startsWith("=")) {
    const marker: DataMarker = {
      id: active.markerId,
      kind: "data",
      name: markerDataNameInput.value.trim(),
      value: content,
    };
    return marker;
  }

  const formula = normalizeFormulaFunctionCase(content.slice(1).trim());
  const scope = markerScopeFromPanel();
  const marker: CalcMarker = {
    id: active.markerId,
    kind: "calc",
    name: markerDataNameInput.value.trim(),
    formula,
  };
  if (scope.entries.length > 0 || scope.sections.length > 0) marker.scope = scope;
  return marker;
}

/** 当前标记输入框里引用了哪些已经不存在的标记 ID；会实时显示为红色提示。 */
function updateMarkerEditorReferenceError(): string[] {
  const active = state.markerEditor;
  if (!active || !markerContentIsFormula()) {
    markerEditorReferenceError.hidden = true;
    markerEditorReferenceError.textContent = "";
    markerContentInput.classList.remove("has-missing-reference");
    return [];
  }
  const doc = state.doc;
  if (!doc) return [];
  const marker = buildMarkerFromEditor(active);
  if (marker.kind !== "calc") return [];

  const known = new Set<string>([active.markerId]);
  for (const entry of markerSnapshotEntries(doc, active.at)) {
    for (const span of [...entry.spans, ...(entry.titleSpans ?? [])]) {
      if (span.marker) known.add(span.marker.id);
    }
  }
  const missing = [...new Set(
    markerReferencesInFormula(marker.formula).filter((id) => !known.has(id)),
  )];
  markerEditorReferenceError.hidden = missing.length === 0;
  markerEditorReferenceError.textContent =
    missing.length === 0
      ? ""
      : `引用了不存在的标记：${missing.map((id) => markerReference(id)).join("、")}。请删除或修改这些引用。`;
  markerContentInput.classList.toggle("has-missing-reference", missing.length > 0);
  return missing;
}

function closeMarkerEditor(): void {
  endMarkerEditorDrag();
  markerEditorEl.hidden = true;
  state.markerEditor = null;
  markerEditorFinalizing = false;
  markerEditorStatus.hidden = true;
  markerEditorStatus.textContent = "";
  markerDataSuggestions.hidden = true;
  markerScopePanel.hidden = true;
  markerEditorReferenceError.hidden = true;
  markerEditorReferenceError.textContent = "";
  markerContentInput.classList.remove("has-missing-reference");
}

/** 把已经校验过的候选标记写回编辑器/草稿，然后重画。成功/成功关闭返回 true。 */
function captureEditorAnchor(
  editor: RichTextEditor,
): { scroll: HTMLElement; editor: HTMLElement; top: number } | null {
  const scroll = editor.element.closest<HTMLElement>(".pane__scroll");
  if (!scroll) return null;
  return { scroll, editor: editor.element, top: editor.element.getBoundingClientRect().top };
}

/** 附近标记的文字长度变化可能让版面重排；调整 scrollTop，让正在编辑的编辑器停在原屏幕位置。 */
function restoreEditorAnchor(
  anchor: { scroll: HTMLElement; editor: HTMLElement; top: number } | null,
): void {
  if (!anchor || !anchor.scroll.isConnected || !anchor.editor.isConnected) return;
  const delta = anchor.editor.getBoundingClientRect().top - anchor.top;
  if (Math.abs(delta) < 0.5) return;
  anchor.scroll.scrollTop += delta;
}

function commitMarkerEditor(active: MarkerEditorState, marker: InlineMarker): boolean {
  const current = state.markerEditor;
  if (!current || current !== active) return false;
  const anchor = captureEditorAnchor(current.editor);
  const undoBefore = captureUndoState();

  if (current.isNew) {
    current.editor.focus({ preventScroll: true });
    const range = current.range;
    const rangeStillInside =
      range !== null &&
      range.startContainer.isConnected &&
      current.editor.element.contains(range.startContainer) &&
      current.editor.element.contains(range.endContainer);
    if (rangeStillInside && range) {
      const selection = window.getSelection();
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(range.cloneRange());
      }
    } else {
      current.editor.setSelection(current.start, current.end);
    }
    if (!current.editor.insertMarker(marker, fallbackMarkerDisplay(marker))) {
      showToast("无法在这里插入标记，本次输入已取消；请把光标放到正文里再试。");
      closeMarkerEditor();
      return true;
    }
  } else if (!current.editor.updateMarker(marker)) {
    showToast("这个标记已经不存在了");
    closeMarkerEditor();
    return true;
  }

  closeMarkerEditor();
  recordUndo(
    `marker:${marker.id}`,
    current.isNew ? "添加行内标记" : "修改行内标记",
    undoBefore,
  );
  refreshMarkerChipDisplays();
  restoreEditorAnchor(anchor);
  current.editor.focusAfterMarker(marker.id);
  refreshArchiveSaveButton();
  refreshPendingJump();
  return true;
}

async function finalizeMarkerEditor(): Promise<boolean> {
  const active = state.markerEditor;
  if (!active || markerEditorFinalizing) return false;
  const doc = state.doc;
  if (!doc) {
    closeMarkerEditor();
    return true;
  }

  const marker = buildMarkerFromEditor(active);
  const error = validateMarkerFormat(marker, markerLevelCount(doc));
  if (error) {
    markerEditorStatus.hidden = false;
    markerEditorStatus.textContent = error;
    markerEditorFinalizing = true;
    const choice = await askChoice(`格式不合规：${error}\n暂不修改会保留感叹号，并让用到它的计算显示错误。`, {
      ok: "返回修改",
      cancel: "暂不修改",
      okTone: "primary",
    });
    markerEditorFinalizing = false;
    if (choice === "ok") {
      focusMarkerEditorField(active.kind);
      return false;
    }
  }

  return commitMarkerEditor(active, marker);
}

function insertMarkerReference(id: string): void {
  const token = markerReference(id);
  markerContentInput.focus();
  const start = markerContentInput.selectionStart ?? markerContentInput.value.length;
  const end = markerContentInput.selectionEnd ?? start;
  const value = markerContentInput.value;
  markerContentInput.value = `${value.slice(0, start)}${token}${value.slice(end)}`;
  const caret = start + token.length;
  markerContentInput.setSelectionRange(caret, caret);
  markerEditorStatus.hidden = true;
  updateMarkerEditorReferenceError();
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

/** 右键菜单的二级浮层；用 hover 或点击父项展开。 */
function addContextSubmenuItem(
  label: string,
  items: { label: string; action: string; disabled?: boolean; title?: string }[],
): void {
  const wrap = document.createElement("div");
  wrap.className = "context-menu__submenu-item";

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "context-menu__submenu-toggle";
  toggle.setAttribute("aria-haspopup", "menu");
  const text = document.createElement("span");
  text.textContent = label;
  const caret = document.createElement("span");
  caret.className = "context-menu__caret";
  caret.textContent = "▸";
  caret.setAttribute("aria-hidden", "true");
  toggle.append(text, caret);
  toggle.disabled = items.every((item) => item.disabled);
  toggle.addEventListener("click", (event) => {
    event.stopPropagation();
    wrap.classList.toggle("is-open");
  });

  const submenu = document.createElement("div");
  submenu.className = "context-submenu";
  submenu.setAttribute("role", "menu");
  submenu.setAttribute("aria-label", label);
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.dataset.contextAction = item.action;
    button.textContent = item.label;
    if (item.disabled) button.disabled = true;
    if (item.title) button.title = item.title;
    submenu.append(button);
  }

  wrap.append(toggle, submenu);
  contextMenu.append(wrap);
}

function openTextContextMenu(x: number, y: number, selection: LinkSelection): void {
  closeTextContextMenu();
  closeTagPicker();
  textMenuPoint = { x, y };
  state.textMenu = selection;
  contextMenu.replaceChildren();
  contextMenu.classList.remove("context-menu--submenu-left");

  const doc = state.doc;
  const link = selection.link;
  const tag = selection.tag;
  const marker = selection.marker ?? null;
  const markerId = marker?.dataset.markerId ?? "";
  const linkTarget = link?.dataset.sectionId ?? "";
  const linkExists = doc?.sections.some((section) => section.id === linkTarget) ?? false;

  if (marker && markerId) {
    const kindLabel = marker.dataset.markerKind === "calc" ? "公式标记" : "固定值标记";
    addContextMenuItem(`${kindLabel}：${marker.textContent ?? ""}`, "noop", { disabled: true });
    addContextMenuSeparator();
    addContextMenuItem("编辑标记", "edit-marker");
    addContextMenuItem("复制标记", "copy-marker");
    addContextMenuItem("复制引用 ID", "copy-marker-id");
    addContextMenuSeparator();
    addContextMenuItem("删除标记", "delete-marker", { danger: true });
  } else if (tag) {
    const stateLabel = tag.dataset.tagState === "pending" ? "待更新" : "临时";
    addContextMenuItem(`状态标记：${stateLabel}`, "noop", { disabled: true });
    addContextMenuSeparator();
    addContextMenuItem("复制状态标记", "copy-tag");
    addContextMenuItem("删除状态标记", "delete-tag", { danger: true });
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
    const canInsertMarker = selection.editor.canInsertTag();
    addContextSubmenuItem("插入标记", [
      {
        label: "状态标记…",
        action: "insert-tag",
        disabled: !canInsertMarker,
        title: canInsertMarker ? "选择「临时」或「待更新」" : "状态标记只能插入条目正文",
      },
      {
        label: "标记…",
        action: "insert-marker",
        disabled: !canInsertMarker,
        title: canInsertMarker
          ? "插入固定值或公式标记，可填写可选数据名"
          : "行内标记只能插入条目正文或标题",
      },
    ]);
    if (selection.editor.canInsertImage()) {
      addContextMenuItem("插入图片…", "insert-image", {
        title: "选择图片，插入到当前光标或选区位置",
      });
    }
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
  // 二级浮层默认向右展开；主菜单贴近右边时翻到左侧，避免被窗口裁掉。
  if (left + rect.width + 200 > window.innerWidth - margin) {
    contextMenu.classList.add("context-menu--submenu-left");
  }
}

function closeLinkDialog(restoreSelection = true): void {
  const picker = state.linkPicker;
  state.linkPicker = null;
  state.linkPickerTags = [];
  if (linkDialog.open) linkDialog.close();

  if (restoreSelection && picker && picker.mode !== "map-place") {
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
  const selected = mode === "insert" ? selectedTextOf(selection).trim() : "";
  linkSearchEl.value = selected;
  linkListEl.scrollTop = 0;
  linkDialogTitle.textContent = mode === "change" ? "更改引用目标" : "引用板块";
  renderLinkPicker();
  linkDialog.showModal();
  linkSearchEl.focus();
}

/** 右侧地图右键 → 放置板块物件：复用引用板块弹窗来选目标板块。 */
function openMapPlaceDialog(
  ownerSectionId: string,
  at: Stamp,
  x: number,
  y: number,
): void {
  if (!state.doc) return;

  closeTextContextMenu();
  closeTagPicker();
  closeLinkPreview();
  closeMapContextMenu();
  closeMapMarkerMenu();
  if (linkDialog.open) linkDialog.close();

  state.linkPicker = {
    mode: "map-place",
    ownerSectionId,
    at: [...at],
    x,
    y,
  };
  state.linkPickerTags = [];
  linkSearchEl.value = "";
  linkListEl.scrollTop = 0;
  linkDialogTitle.textContent = "放置板块物件";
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
  const countAt = picker.mode === "map-place" ? picker.at : paneDisplayCursor(activePane());
  const counts = new Map(
    projectSections(doc, countAt).map((item) => [
      item.section.id,
      item.entries.length,
    ]),
  );

  linkTagFilterEl.replaceChildren();
  const tags = collectTags(doc)
    .sort((a, b) => b.count - a.count || tagCollator.compare(a.tag, b.tag))
    .map((item) => item.tag);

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
    .filter(
      ({ section }) =>
        selectedTags.every((tag) => section.tags.includes(tag)) &&
        (picker.mode !== "map-place" || section.id !== picker.ownerSectionId),
    )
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
  const candidateTotal =
    picker.mode === "map-place"
      ? doc.sections.filter((section) => section.id !== picker.ownerSectionId).length
      : doc.sections.length;

  if (candidateTotal === 0) {
    const empty = document.createElement("li");
    empty.className = "link-list__empty";
    empty.textContent =
      picker.mode === "map-place"
        ? "还没有其它可放置的板块。"
        : "还没有板块，先新建一个板块再引用。";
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
    } else if (section.id === activePane().sectionId) {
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
      ? `匹配 ${candidates.length} / ${candidateTotal}`
      : `共 ${candidateTotal} 个`;
}

function chooseLinkTarget(sectionId: string): void {
  const picker = state.linkPicker;
  const doc = state.doc;
  if (!picker || !doc) return;

  const section = doc.sections.find((item) => item.id === sectionId);
  if (!section) return;

  if (picker.mode === "map-place") {
    state.linkPicker = null;
    state.linkPickerTags = [];
    if (linkDialog.open) linkDialog.close();
    closeLinkPreview();
    placeMapSectionObject(
      picker.ownerSectionId,
      section.id,
      picker.at,
      picker.x,
      picker.y,
    );
    return;
  }

  state.linkPicker = null;
  state.linkPickerTags = [];
  if (linkDialog.open) linkDialog.close();

  picker.editor.focus();
  const savedRange = picker.range;
  if (
    savedRange &&
    savedRange.startContainer.isConnected &&
    picker.editor.element.contains(savedRange.startContainer) &&
    picker.editor.element.contains(savedRange.endContainer)
  ) {
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(savedRange.cloneRange());
    }
  } else {
    picker.editor.setSelection(picker.start, picker.end);
  }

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
    if (navigator.clipboard?.read) {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        if (!item.types.includes(RICH_TEXT_CLIPBOARD_TYPE)) continue;
        const blob = await item.getType(RICH_TEXT_CLIPBOARD_TYPE);
        if (editor.insertClipboardPayload(await blob.text())) return;
      }
    }
  } catch {
    // 自定义类型读不到时退回纯文本路径。
  }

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
      if (sectionId) jumpToSection(sectionId, paneIdForElement(link));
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
    case "insert-image":
      editor.pickImage(selection.range ?? null);
      break;
    case "insert-data-marker":
      openNewMarkerEditor("data", selection, textMenuPoint.x, textMenuPoint.y);
      break;
    case "insert-calc-marker":
      openNewMarkerEditor("calc", selection, textMenuPoint.x, textMenuPoint.y);
      break;
    case "insert-marker":
      openNewMarkerEditor("data", selection, textMenuPoint.x, textMenuPoint.y);
      break;
    case "edit-marker":
      if (selection.marker) openMarkerEditorForChip(selection.marker);
      break;
    case "copy-marker":
      if (selection.marker) {
        const copied = editor.copyInlineElement(selection.marker);
        showToast(copied ? "已复制标记，可在光标处粘贴" : "复制标记失败，请用 Ctrl+C");
      }
      break;
    case "copy-tag":
      if (selection.tag) {
        const copied = editor.copyInlineElement(selection.tag);
        showToast(copied ? "已复制状态标记，可在光标处粘贴" : "复制状态标记失败，请用 Ctrl+C");
      }
      break;
    case "copy-marker-id":
      if (selection.marker?.dataset.markerId) {
        void copyTextToClipboard(markerReference(selection.marker.dataset.markerId), "已复制引用 ID");
      }
      break;
    case "delete-marker": {
      const markerId = selection.marker?.dataset.markerId;
      if (markerId) {
        const undoBefore = captureUndoState();
        if (state.markerEditor?.markerId === markerId) closeMarkerEditor();
        editor.removeMarker(markerId);
        recordUndo(`marker:${markerId}`, "删除行内标记", undoBefore);
        renderView();
        showToast("已删除标记");
      }
      break;
    }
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

function openSectionMenu(
  sectionId: string,
  trigger: HTMLElement,
  readOnly = false,
): void {
  if (!state.doc) return;

  if (sectionMenu.matches(":popover-open") && state.sectionMenu?.sectionId === sectionId) {
    closeSectionMenu();
    return;
  }

  const section = state.doc.sections.find((item) => item.id === sectionId);
  const isMap = section?.kind === "map";
  const paneEl = trigger.closest<HTMLElement>(".pane");
  const pane = paneEl?.dataset.paneId ? paneById(paneEl.dataset.paneId) : undefined;
  const at = pane ? paneDisplayCursor(pane) : state.cursor;
  for (const button of sectionMenu.querySelectorAll<HTMLElement>("[data-map-only]")) {
    button.hidden = !isMap;
  }
  for (const button of sectionMenu.querySelectorAll<HTMLElement>("[data-text-only]")) {
    button.hidden = isMap || readOnly;
  }

  const backgroundBtn = sectionMenu.querySelector<HTMLElement>(
    '[data-section-action="map-background"]',
  );
  if (backgroundBtn) {
    backgroundBtn.hidden = !isMap || readOnly;
    backgroundBtn.textContent = section && mapBackgroundAt(section, at)
      ? "更换底图…"
      : "添加底图…";
  }
  const exportBtn = sectionMenu.querySelector<HTMLElement>(
    '[data-section-action="map-export"]',
  );
  if (exportBtn) exportBtn.hidden = !isMap;

  for (const action of ["add-keyframe", "save-template", "clear-keyframes", "delete"]) {
    const button = sectionMenu.querySelector<HTMLElement>(
      `[data-section-action="${action}"]`,
    );
    if (button) button.hidden = readOnly;
  }

  const addKeyframeBtn = sectionMenu.querySelector<HTMLButtonElement>(
    '[data-section-action="add-keyframe"]',
  );
  if (addKeyframeBtn && section) {
    const projected = projectSections(state.doc, at).find(
      (item) => item.section.id === section.id,
    );
    const hasVisible =
      (projected?.entries.length ?? 0) > 0 ||
      state.drafts.some(
        (draft) =>
          draft.entryId === null &&
          draft.sectionId === section.id &&
          sameStamp(draft.stamp, at),
      );
    addKeyframeBtn.disabled = !hasVisible;
    addKeyframeBtn.title = hasVisible
      ? "为这个板块当前可见的全部条目添加当前时间点的关键帧"
      : "当前时间点没有可保存的条目";
  }

  const mapKeyframeBtn = sectionMenu.querySelector<HTMLButtonElement>(
    '[data-section-action="map-keyframe"]',
  );
  if (mapKeyframeBtn && section) {
    const hasBackground = isMap && mapBackgroundAt(section, at) !== null;
    mapKeyframeBtn.hidden = !isMap || readOnly;
    mapKeyframeBtn.disabled = !hasBackground;
    mapKeyframeBtn.title = hasBackground
      ? "把当前时间点生效的底图固化为关键帧"
      : "当前时间点还没有底图";
  }

  const deleteMapKeyframeBtn = sectionMenu.querySelector<HTMLButtonElement>(
    '[data-section-action="map-delete-keyframe"]',
  );
  if (deleteMapKeyframeBtn && section) {
    const hasCurrent =
      isMap &&
      (section.map?.backgroundRevisions ?? []).some((revision) =>
        sameStamp(revision.stamp, at),
      );
    deleteMapKeyframeBtn.hidden = !isMap || readOnly;
    deleteMapKeyframeBtn.disabled = !hasCurrent;
    deleteMapKeyframeBtn.title = hasCurrent
      ? "删除当前时间点的底图关键帧"
      : "当前时间点没有底图关键帧";
  }

  state.sectionMenu = { sectionId, trigger, at: [...at], readOnly };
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

function openEntryJump(
  sectionId: string,
  at: Stamp,
  trigger: HTMLElement,
  paneId: string,
  readOnly: boolean,
): void {
  const doc = state.doc;
  if (!doc) return;

  if (
    entryJump.matches(":popover-open") &&
    state.entryJump?.sectionId === sectionId &&
    state.entryJump.paneId === paneId
  ) {
    closeEntryJump();
    return;
  }

  state.entryJump = { sectionId, at: [...at], paneId, readOnly, trigger };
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

  const projected = projectSections(doc, jump.at).find(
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
  const markers = markerDisplayMapAt(doc, jump.at);
  let suppressClick = false;

  for (const entry of projected.entries) {
    const draft = draftForEntryAt(entry.entryId, jump.at);
    const title = markerTitleText(
      draft?.title ?? entry.title,
      draft?.titleSpans ?? entry.titleSpans,
      markers,
    );

    const item = document.createElement("li");
    item.className = "entry-jump__item";
    item.dataset.entryId = entry.entryId;

    const grip = document.createElement("span");
    grip.className = "entry-jump__grip";
    grip.setAttribute("aria-hidden", "true");
    grip.title = jump.readOnly ? "冻结快照，不能排序" : "拖动排序";
    grip.textContent = "⠿";
    if (jump.readOnly) grip.classList.add("is-disabled");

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
    stamp.textContent = formatDocStamp(doc, entry.stamp, " ");

    if (entryHasPendingTag(entry, jump.at)) item.append(grip, label, pendingDot(), stamp);
    else item.append(grip, label, stamp);

    if (jump.readOnly) {
      entryJumpList.append(item);
      continue;
    }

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
          applyEntryOrder(jump.sectionId, order, jump.at);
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

function applyEntryOrder(sectionId: string, orderedIds: string[], at: Stamp): void {
  const doc = state.doc;
  if (!doc) return;

  const projected = projectSections(doc, at).find(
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
  const jump = state.entryJump;
  closeEntryJump();
  if (!jump) return;

  const paneEl = boardEl.querySelector<HTMLElement>(
    `.pane[data-pane-id="${jump.paneId}"]`,
  );
  const target = paneEl?.querySelector<HTMLElement>(`[data-entry-id="${entryId}"]`);
  if (!target) return;

  const sticky = paneEl?.querySelector<HTMLElement>(".section-card__sticky");
  target.style.scrollMarginTop = `${(sticky?.offsetHeight ?? 80) + 12}px`;
  target.scrollIntoView({ behavior: "smooth", block: "start" });
  target.classList.add("is-hit");
  window.setTimeout(() => target.classList.remove("is-hit"), 1200);
}

/* ---------- 条目的隐藏 / 找回 / 删除 ---------- */

function entryTitleAt(entry: Entry, at: Stamp): string {
  const revision = revisionAt(entry, at) ?? entry.revisions[0];
  const markers = state.doc ? markerDisplayMapAt(state.doc, at) : new Map<string, MarkerDisplay>();
  return markerTitleText(revision?.title ?? "", revision?.titleSpans, markers);
}

function dropDraftsForEntry(entryId: string, at: Stamp | null): void {
  state.drafts = state.drafts.filter(
    (draft) =>
      !(draft.entryId === entryId && (at === null || sameStamp(draft.stamp, at))),
  );
}

function projectedEntryAt(
  doc: ArchiveDoc,
  entryId: string,
  at: Stamp,
): ProjectedEntry | undefined {
  for (const section of projectSections(doc, at)) {
    const entry = section.entries.find((item) => item.entryId === entryId);
    if (entry) return entry;
  }
  return undefined;
}

function revisionInputFromProjected(entry: ProjectedEntry): {
  title: string;
  titleSpans: TextSpan[];
  body: string;
  spans: TextSpan[];
  images: ImageAsset[];
  mapPos?: MapPosition;
  mapTargetSectionId?: string;
  mapRotation?: number;
  mapScale?: number;
  mapLayer?: number;
  mapShowLabel?: boolean;
} {
  return {
    title: entry.title,
    titleSpans: entry.titleSpans,
    body: entry.body,
    spans: entry.spans,
    images: entry.images,
    mapPos: entry.mapPos,
    mapTargetSectionId: entry.mapTargetSectionId,
    mapRotation: entry.mapRotation,
    mapScale: entry.mapScale,
    mapLayer: entry.mapLayer,
    mapShowLabel: entry.mapShowLabel,
  };
}

function revisionInputFromDraft(draft: EntryDraft): {
  title: string;
  titleSpans: TextSpan[];
  body: string;
  spans: TextSpan[];
  images: ImageAsset[];
} {
  return {
    title: draft.title,
    titleSpans: draft.titleSpans,
    body: draft.body,
    spans: draft.spans,
    images: draft.images,
  };
}

/** 给一个已有条目在当前时间点写关键帧；有草稿时提交草稿内容。 */
function addKeyframeForExistingEntry(entryId: string, at: Stamp): boolean {
  const doc = state.doc;
  if (!doc) return false;
  const owner = findEntry(doc, entryId);
  if (owner && doc.sections.find((section) => section.id === owner.sectionId)?.kind === "map") {
    markMapDirty();
  }
  const draft = draftForEntryAt(entryId, at);
  if (draft) {
    state.doc = saveRevision(doc, entryId, at, revisionInputFromDraft(draft));
    state.drafts = state.drafts.filter((item) => item !== draft);
    return true;
  }
  const projected = projectedEntryAt(doc, entryId, at);
  if (!projected) return false;
  state.doc = saveRevision(doc, entryId, at, revisionInputFromProjected(projected));
  return true;
}

/** 把尚未落盘的条目草稿在当前时间第一次写成正式条目。 */
function addKeyframeForNewDraft(draft: EntryDraft, at: Stamp): boolean {
  const doc = state.doc;
  if (!doc || !sameStamp(draft.stamp, at)) return false;
  if (doc.sections.find((section) => section.id === draft.sectionId)?.kind === "map") {
    markMapDirty();
  }
  state.doc = addEntry(doc, draft.sectionId, draft.stamp, revisionInputFromDraft(draft)).doc;
  state.drafts = state.drafts.filter((item) => item !== draft);
  return true;
}

/** 板块关键帧 = 给该板块当前可见的全部条目各写一个当前时间点的关键帧。 */
function addSectionKeyframes(sectionId: string, at: Stamp): number {
  const doc = state.doc;
  if (!doc) return 0;
  const undoBefore = captureUndoState();
  const projected = projectSections(doc, at).find((item) => item.section.id === sectionId);
  if (!projected) return 0;

  let written = 0;
  for (const entry of projected.entries) {
    if (addKeyframeForExistingEntry(entry.entryId, at)) written += 1;
  }
  const fresh = state.drafts.filter(
    (draft) =>
      draft.entryId === null &&
      draft.sectionId === sectionId &&
      sameStamp(draft.stamp, at),
  );
  for (const draft of fresh) {
    if (addKeyframeForNewDraft(draft, at)) written += 1;
  }

  if (written === 0) {
    showToast("当前时间点没有可保存的条目");
    return 0;
  }
  const isMap = doc.sections.find((section) => section.id === sectionId)?.kind === "map";
  if (isMap) markMapDirty();
  recordUndo(`section-keyframes:${sectionId}:${at.join("-")}`, "板块添加关键帧", undoBefore, isMap);
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(`已为板块写入 ${written} 个条目关键帧`);
  return written;
}

/** 把当前时间点生效的底图固化为关键帧；没有底图时提示。 */
function addMapBackgroundKeyframe(section: Section, at: Stamp): boolean {
  const doc = state.doc;
  if (!doc) return false;
  const background = mapBackgroundAt(section, at);
  if (!background) {
    showToast("这个地图在当前时间点还没有底图");
    return false;
  }
  state.doc = saveMapBackground(doc, section.id, at, background);
  recordMapUndo(`map-bg:${section.id}:${at.join("-")}`, "添加底图关键帧", doc, state.doc);
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(`底图关键帧已写入 ${formatDocStamp(state.doc, at, " ")}`);
  return true;
}

function deleteMapBackgroundKeyframe(section: Section, at: Stamp): boolean {
  const doc = state.doc;
  if (!doc) return false;
  const hasRevision = (section.map?.backgroundRevisions ?? []).some((revision) =>
    sameStamp(revision.stamp, at),
  );
  if (!hasRevision) {
    showToast("当前时间点没有底图关键帧");
    return false;
  }
  const next = deleteMapBackgroundAt(doc, section.id, at);
  state.doc = next;
  recordMapUndo(
    `map-bg-del:${section.id}:${at.join("-")}`,
    "删除底图关键帧",
    doc,
    next,
  );
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  const updatedSection = next.sections.find((item) => item.id === section.id);
  showToast(
    updatedSection && mapBackgroundAt(updatedSection, at)
      ? `已删除 ${formatDocStamp(state.doc, at, " ")} 的底图关键帧`
      : "底图关键帧已删除；当前时间点没有底图",
  );
  return true;
}

/** 按鼠标位置决定给条目、板块还是地图底图添加关键帧。 */
function addKeyframeAtPointer(x: number, y: number): void {
  if (!state.doc) return;
  const target = document.elementFromPoint(x, y);
  if (!target) return;
  const paneEl = target.closest<HTMLElement>(".pane");
  const pane = paneEl?.dataset.paneId ? paneById(paneEl.dataset.paneId) : undefined;
  if (!pane) return;
  const at = paneDisplayCursor(pane);

  const mapMarker = target.closest<HTMLElement>(".map-marker[data-entry-id]");
  const entryCard = target.closest<HTMLElement>(".entry-card");
  const entryId = mapMarker?.dataset.entryId ?? entryCard?.dataset.entryId;
  if (entryId) {
    const draft = state.drafts.find(
      (item) =>
        item.entryId === null &&
        item.key === entryId &&
        sameStamp(item.stamp, at),
    );
    const undoBefore = captureUndoState();
    const ownerSectionId = draft?.sectionId ?? findEntry(state.doc, entryId)?.sectionId;
    const isMap =
      state.doc.sections.find((section) => section.id === ownerSectionId)?.kind === "map";
    const written = draft
      ? addKeyframeForNewDraft(draft, at)
      : addKeyframeForExistingEntry(entryId, at);
    if (written) {
      recordUndo(
        `entry-keyframe:${entryId}:${at.join("-")}`,
        "添加条目关键帧",
        undoBefore,
        isMap,
      );
      persist();
      renderArchive();
      refreshArchiveSaveButton();
      showToast("已添加条目关键帧");
    }
    return;
  }

  const sectionCard = target.closest<HTMLElement>(".section-card");
  const sectionId = sectionCard?.dataset.sectionId ?? pane.sectionId;
  if (!sectionId) return;
  const section = state.doc.sections.find((item) => item.id === sectionId);
  if (!section) return;

  if (section.kind === "map" && target.closest(".map-viewport")) {
    addMapBackgroundKeyframe(section, at);
    return;
  }
  addSectionKeyframes(section.id, at);
}

function openEntryMenu(entry: ProjectedEntry, trigger: HTMLElement, at: Stamp): void {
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
    at: [...at],
  };

  const revision = docEntry.revisions.find((item) => sameStamp(item.stamp, at));
  const deleteRevision = entryMenu.querySelector<HTMLButtonElement>(
    '[data-entry-action="delete-revision"]',
  );
  if (deleteRevision) {
    deleteRevision.disabled = revision === undefined;
    deleteRevision.title = revision
      ? `删除 ${formatDocStamp(doc, at, " ")} 的关键帧`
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

async function runEntryMenuAction(
  entryId: string,
  action: string,
  at: Stamp,
): Promise<void> {
  const doc = state.doc;
  if (!doc) return;
  const entry = findEntry(doc, entryId);
  if (!entry) return;

  const title = entryTitleAt(entry, at);
  const draft = draftForEntryAt(entryId, at);

  if (action === "add-keyframe") {
    const undoBefore = captureUndoState();
    const isMap = doc.sections.find((section) => section.id === entry.sectionId)?.kind === "map";
    const written = addKeyframeForExistingEntry(entryId, at);
    if (!written) {
      showToast("当前时间点看不到这个条目");
      return;
    }
    recordUndo(
      `entry-keyframe:${entryId}:${at.join("-")}`,
      "添加条目关键帧",
      undoBefore,
      isMap,
    );
    persist();
    renderArchive();
    refreshArchiveSaveButton();
    showToast(`已在 ${formatDocStamp(state.doc ?? doc, at, " ")} 添加关键帧`);
    return;
  }

  if (action === "hide") {
    if (draft) {
      const ok = await askConfirm(
        `当前时间点还有未保存的修改，隐藏会丢弃它。继续隐藏《${title}》？`,
        "隐藏",
      );
      if (!ok) return;
    }

    const undoBefore = captureUndoState();
    state.doc = removeEntryAt(doc, entryId, at);
    dropDraftsForEntry(entryId, at);
    persist();
    recordUndo(`hide-entry:${entryId}:${at.join("-")}`, "在此时间隐藏条目", undoBefore);
    renderArchive();
    refreshArchiveSaveButton();
    showToast(`已隐藏《${title}》；可用「＋ 条目 ▾」找回`);
    return;
  }

  if (action === "delete-revision") {
    const revision = entry.revisions.find((item) => sameStamp(item.stamp, at));
    if (!revision) return;

    const only = entry.revisions.length === 1;
    const ok = await askConfirm(
      `删除 ${formatDocStamp(doc, at, " ")} 的关键帧？` +
        (only
          ? "\n这是该条目唯一的关键帧，删除后条目会从档案中消失。"
          : "\n删除后，这个时间点会改用前一个版本。") +
        (draft ? "\n当前时间点未保存的修改也会丢弃。" : ""),
      "删除关键帧",
    );
    if (!ok) return;

    const undoBefore = captureUndoState();
    state.doc = deleteRevisionAt(doc, entryId, at);
    dropDraftsForEntry(entryId, at);
    persist();
    recordUndo(`delete-revision:${entryId}:${at.join("-")}`, "删除条目关键帧", undoBefore);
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

    const undoBefore = captureUndoState();
    state.doc = deleteEntryForever(doc, entryId);
    dropDraftsForEntry(entryId, null);
    persist();
    recordUndo(`delete-entry:${entryId}`, "彻底删除条目", undoBefore);
    renderArchive();
    refreshArchiveSaveButton();
    showToast("已彻底删除条目");
  }
}

function openEntryPicker(sectionId: string, trigger: HTMLElement, at: Stamp): void {
  if (!state.doc) return;

  if (entryPicker.matches(":popover-open") && state.entryPicker?.sectionId === sectionId) {
    closeEntryPicker();
    return;
  }

  state.entryPicker = { sectionId, trigger, at: [...at] };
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

  const recoverable = recoverableEntriesAt(doc, context.sectionId, context.at);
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
      void restoreRecoverableEntry(item.entryId, item.title, context.at);
    });

    const meta = document.createElement("span");
    meta.className = "entry-picker__meta";
    meta.textContent =
      item.status === "hidden"
        ? `隐藏于 ${formatDocStamp(doc, item.stamp, " ")}`
        : `尚未出现 · 最早 ${formatDocStamp(doc, item.stamp, " ")}`;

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

async function restoreRecoverableEntry(
  entryId: string,
  title: string,
  at: Stamp,
): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const next = restoreEntryAt(doc, entryId, at);
  if (next === doc) {
    showToast("这条没有可找回的内容");
    return;
  }

  state.doc = next;
  dropDraftsForEntry(entryId, at);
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
  if (!section) return;
  for (const card of boardEl.querySelectorAll<HTMLElement>(
    `.section-card[data-section-id="${sectionId}"]`,
  )) {
    const container = card.querySelector<HTMLElement>(".section-card__tags");
    if (!container) continue;
    if (card.classList.contains("section-card--readonly")) {
      renderStaticTagChips(container, section);
    } else {
      renderSectionTagChips(container, section);
    }
  }
}

function openSectionTagPicker(
  sectionId: string,
  trigger: HTMLElement,
  mode: "manage" | "replace" = "manage",
  replaceTag: string | null = null,
): void {
  const doc = state.doc;
  if (!doc || !doc.sections.some((item) => item.id === sectionId)) return;

  // 已经开着（比如又点了另一个板块的标签）：直接换目标，别先关再闪一下
  if (sectionTagPicker.matches(":popover-open")) {
    state.tagPicker = { sectionId, trigger, mode, replaceTag };
    sectionTagSearchEl.value = "";
    renderSectionTagPicker();
    positionSectionTagPicker();
    sectionTagSearchEl.focus();
    return;
  }

  state.tagPicker = { sectionId, trigger, mode, replaceTag };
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
  const replacing = picker.mode === "replace" && picker.replaceTag !== null;
  sectionTagPickerHint.textContent = replacing
    ? `选择另一个标签替换「${picker.replaceTag}」；输入新名字回车创建并替换`
    : "点已有标签加入或移出（移出不会立刻删除）；输入新名字后回车创建";
  sectionTagSearchEl.placeholder = replacing
    ? "搜索要替换成的标签…"
    : "搜索或新建标签";
  sectionTagPicker.setAttribute(
    "aria-label",
    replacing ? `替换标签 ${picker.replaceTag ?? ""}` : "编辑板块标签",
  );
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

  sectionTagCountEl.textContent = replacing
    ? `替换「${picker.replaceTag}」`
    : `已选 ${section.tags.length} 个`;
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
      pick.title = replacing
        ? `把「${picker.replaceTag}」替换为「${tag}」`
        : isSelected
          ? `把「${tag}」移出板块`
          : `把「${tag}」加入板块`;
      pick.addEventListener("click", () => {
        if (replacing && picker.replaceTag) {
          replaceSectionTag(picker.sectionId, picker.replaceTag, tag);
        } else {
          toggleSectionTag(picker.sectionId, tag);
        }
      });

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

/** 点击板块标签时的默认动作：把旧标签替换成一个新标签。 */
function replaceSectionTag(sectionId: string, oldTag: string, newTag: string): void {
  const doc = state.doc;
  if (!doc) return;
  const section = doc.sections.find((item) => item.id === sectionId);
  if (!section) return;
  if (oldTag === newTag) {
    closeSectionTagPicker();
    return;
  }
  const replaced = section.tags.map((tag) => (tag === oldTag ? newTag : tag));
  if (state.tagFilter.includes(oldTag)) {
    state.tagFilter = [...new Set(state.tagFilter.map((tag) => (tag === oldTag ? newTag : tag)))];
  }
  patchSection(sectionId, { tags: [...new Set(replaced)] });
  closeSectionTagPicker();
  renderView();
  showToast(`已把标签「${oldTag}」替换为「${newTag}」`);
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

  if (state.tagPicker?.mode === "replace" && state.tagPicker.replaceTag) {
    replaceSectionTag(sectionId, state.tagPicker.replaceTag, tag);
    return;
  }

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

/* ---------- 分屏版面 ---------- */

/** 拖动分屏/合并的触发距离。 */
const PANE_SPLIT_THRESHOLD = 26;
/** 单个分屏至少占 15%，避免拖成一个点。 */
const PANE_MIN_RATIO = 0.15;

function capturePaneScrolls(): void {
  for (const pane of state.panes) {
    if (pane.scrollReset) {
      pane.scrollReset = false;
      continue;
    }
    const scroll = paneScrollElement(pane.id);
    if (scroll) pane.scrollTop = scroll.scrollTop;
  }
}

function restorePaneScrolls(): void {
  for (const pane of state.panes) {
    const scroll = paneScrollElement(pane.id);
    if (scroll) scroll.scrollTop = pane.scrollTop;
  }
}

function renderBoard(doc: ArchiveDoc): void {
  capturePaneScrolls();
  boardEl.replaceChildren();
  boardEl.append(renderLayoutNode(state.paneLayout, doc));
}

function renderLayoutNode(node: PaneLayout, doc: ArchiveDoc): HTMLElement {
  if (node.kind === "leaf") {
    const pane = paneById(node.paneId);
    if (!pane) {
      const missing = document.createElement("div");
      missing.className = "pane";
      return missing;
    }
    return renderPane(pane, doc);
  }

  const wrap = document.createElement("div");
  wrap.className = `pane-split pane-split--${node.direction}`;
  const first = renderLayoutNode(node.first, doc);
  const second = renderLayoutNode(node.second, doc);
  first.style.flex = `${node.ratio} 1 0%`;
  second.style.flex = `${1 - node.ratio} 1 0%`;
  const divider = createSplitDivider(node, wrap, first, second);
  wrap.append(first, second, divider);
  return wrap;
}

interface SplitDividerDrag {
  split: SplitLayout;
  wrap: HTMLElement;
  first: HTMLElement;
  second: HTMLElement;
  divider: HTMLElement;
  pointerId: number;
  rect: DOMRect;
}

let splitDividerDrag: SplitDividerDrag | null = null;

function applySplitRatio(
  split: SplitLayout,
  first: HTMLElement,
  second: HTMLElement,
  divider: HTMLElement,
  ratio: number,
): void {
  const next = clampPaneRatio(ratio);
  split.ratio = next;
  first.style.flex = `${next} 1 0%`;
  second.style.flex = `${1 - next} 1 0%`;
  if (split.direction === "row") {
    divider.style.left = `${next * 100}%`;
  } else {
    divider.style.top = `${next * 100}%`;
  }
  divider.setAttribute("aria-valuenow", String(Math.round(next * 100)));
}

function createSplitDivider(
  split: SplitLayout,
  wrap: HTMLElement,
  first: HTMLElement,
  second: HTMLElement,
): HTMLElement {
  const divider = document.createElement("div");
  divider.className = "pane-split__divider";
  divider.tabIndex = 0;
  divider.setAttribute("role", "separator");
  divider.setAttribute(
    "aria-orientation",
    split.direction === "row" ? "vertical" : "horizontal",
  );
  divider.setAttribute("aria-label", "拖动调整分屏比例");
  divider.setAttribute("aria-valuemin", String(Math.round(PANE_MIN_RATIO * 100)));
  divider.setAttribute("aria-valuemax", String(Math.round((1 - PANE_MIN_RATIO) * 100)));
  divider.setAttribute("aria-valuenow", String(Math.round(split.ratio * 100)));
  divider.title = "拖动调整分屏比例；双击恢复 1:1";

  if (split.direction === "row") {
    divider.style.left = `${split.ratio * 100}%`;
  } else {
    divider.style.top = `${split.ratio * 100}%`;
  }

  divider.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    splitDividerDrag = {
      split,
      wrap,
      first,
      second,
      divider,
      pointerId: event.pointerId,
      rect: wrap.getBoundingClientRect(),
    };
    document.body.classList.add("is-pane-resizing");
    window.addEventListener("pointermove", onSplitDividerMove);
    window.addEventListener("pointerup", endSplitDividerDrag);
    window.addEventListener("pointercancel", endSplitDividerDrag);
    try {
      divider.setPointerCapture(event.pointerId);
    } catch {
      // 窗口级监听兜底
    }
  });

  divider.addEventListener("dblclick", (event) => {
    event.preventDefault();
    event.stopPropagation();
    applySplitRatio(split, first, second, divider, 0.5);
    refreshRichEditors(boardEl);
    refreshPendingJump();
  });

  divider.addEventListener("keydown", (event) => {
    const horizontal = split.direction === "row";
    const step = event.shiftKey ? 0.05 : 0.02;
    let delta = 0;
    if (horizontal && event.key === "ArrowLeft") delta = -step;
    else if (horizontal && event.key === "ArrowRight") delta = step;
    else if (!horizontal && event.key === "ArrowUp") delta = -step;
    else if (!horizontal && event.key === "ArrowDown") delta = step;
    if (delta === 0) return;
    event.preventDefault();
    event.stopPropagation();
    applySplitRatio(split, first, second, divider, split.ratio + delta);
    refreshRichEditors(boardEl);
    refreshPendingJump();
  });

  return divider;
}

function onSplitDividerMove(event: PointerEvent): void {
  const drag = splitDividerDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  event.preventDefault();
  const ratio =
    drag.split.direction === "row"
      ? (event.clientX - drag.rect.left) / drag.rect.width
      : (event.clientY - drag.rect.top) / drag.rect.height;
  applySplitRatio(drag.split, drag.first, drag.second, drag.divider, ratio);
}

function endSplitDividerDrag(event?: PointerEvent): void {
  if (event && splitDividerDrag && event.pointerId !== splitDividerDrag.pointerId) {
    return;
  }
  const drag = splitDividerDrag;
  splitDividerDrag = null;
  document.body.classList.remove("is-pane-resizing");
  window.removeEventListener("pointermove", onSplitDividerMove);
  window.removeEventListener("pointerup", endSplitDividerDrag);
  window.removeEventListener("pointercancel", endSplitDividerDrag);
  if (drag) {
    try {
      drag.divider.releasePointerCapture(drag.pointerId);
    } catch {
      // 已释放
    }
  }
  refreshRichEditors(boardEl);
  refreshPendingJump();
}

function renderPane(pane: PaneState, doc: ArchiveDoc): HTMLElement {
  const paneEl = document.createElement("section");
  paneEl.className = "pane";
  paneEl.dataset.paneId = pane.id;
  if (pane.frozen) paneEl.classList.add("is-frozen");
  if (pane.id === state.activePaneId) paneEl.classList.add("is-active");

  const scroll = document.createElement("div");
  scroll.className = "pane__scroll";

  if (doc.sections.length === 0) {
    scroll.append(
      boardEmpty("还没有板块。先新建一个板块，再往里填条目。", "＋ 新建板块", () =>
        createBlankSection(),
      ),
    );
  } else if (!pane.sectionId) {
    scroll.append(boardEmpty("把左侧「板块列表」里的板块拖到这个分屏打开。"));
  } else {
    const cursor = paneDisplayCursor(pane);
    const projected = projectSections(doc, cursor).find(
      (item) => item.section.id === pane.sectionId,
    );
    if (!projected) {
      pane.sectionId = null;
      scroll.append(boardEmpty("这个板块已经不存在了，请重新选择。"));
    } else {
      // 冻结分屏也使用同一套可编辑卡片，字体/行距不再切换；编辑写入冻结时间点。
      if (projected.section.kind === "map") scroll.classList.add("pane__scroll--map");
      const markers = markerDisplayMapAt(doc, cursor);
      scroll.append(sectionCard(doc, projected, pane, markers));
    }
  }

  paneEl.append(scroll);
  paneEl.append(createPaneHandle(pane, paneEl));

  const mergeMask = document.createElement("div");
  mergeMask.className = "pane__merge-mask";
  mergeMask.setAttribute("aria-hidden", "true");
  const mergeLabel = document.createElement("span");
  mergeLabel.className = "pane__merge-mask__label";
  mergeLabel.textContent = "即将关闭";
  mergeMask.append(mergeLabel);
  paneEl.append(mergeMask);

  paneEl.addEventListener("pointerdown", () => setActivePane(pane.id));
  scroll.addEventListener(
    "scroll",
    () => {
      pane.scrollTop = scroll.scrollTop;
    },
    { passive: true },
  );

  return paneEl;
}

function createPaneHandle(pane: PaneState, paneEl: HTMLElement): HTMLButtonElement {
  const handle = document.createElement("button");
  handle.type = "button";
  handle.className = "pane__split-handle";
  handle.title = "拖动分屏：向左 / 向下分屏；向右 / 向上合并";
  handle.setAttribute("aria-label", "拖动分屏");
  handle.addEventListener("pointerdown", (event) => {
    startPaneSplit(event, pane, paneEl, handle);
  });
  return handle;
}

/* ---------- 分屏的拖动 / 合并 ---------- */

let paneSplitDrag: PaneSplitDrag | null = null;

function findParentSplit(
  node: PaneLayout,
  paneId: string,
): { parent: SplitLayout; side: "first" | "second" } | null {
  if (node.kind === "leaf") return null;
  if (node.first.kind === "leaf" && node.first.paneId === paneId) {
    return { parent: node, side: "first" };
  }
  if (node.second.kind === "leaf" && node.second.paneId === paneId) {
    return { parent: node, side: "second" };
  }
  return findParentSplit(node.first, paneId) ?? findParentSplit(node.second, paneId);
}

function replaceLeafNode(
  node: PaneLayout,
  paneId: string,
  replacement: PaneLayout,
): PaneLayout {
  if (node.kind === "leaf") return node.paneId === paneId ? replacement : node;
  return {
    ...node,
    first: replaceLeafNode(node.first, paneId, replacement),
    second: replaceLeafNode(node.second, paneId, replacement),
  };
}

function replaceLayoutNode(
  node: PaneLayout,
  target: PaneLayout,
  replacement: PaneLayout,
): PaneLayout {
  if (node === target) return replacement;
  if (node.kind === "leaf") return node;
  return {
    ...node,
    first: replaceLayoutNode(node.first, target, replacement),
    second: replaceLayoutNode(node.second, target, replacement),
  };
}

function clampPaneRatio(ratio: number): number {
  return Math.min(1 - PANE_MIN_RATIO, Math.max(PANE_MIN_RATIO, ratio));
}

/** 在指定分屏上切一刀；新分屏初值复制来源分屏（同一个板块/冻结时间）。 */
function splitPane(paneId: string, direction: "row" | "column", ratio: number): void {
  const source = paneById(paneId);
  if (!source) return;

  const newPane: PaneState = {
    id: newId("pane"),
    sectionId: source.sectionId,
    frozen: source.frozen,
    frozenCursor: source.frozenCursor ? [...source.frozenCursor] : null,
    scrollTop: source.scrollTop,
    scrollReset: false,
  };
  state.panes.push(newPane);

  const split: SplitLayout = {
    kind: "split",
    direction,
    ratio: clampPaneRatio(ratio),
    first: { kind: "leaf", paneId },
    second: { kind: "leaf", paneId: newPane.id },
  };
  state.paneLayout = replaceLeafNode(state.paneLayout, paneId, split);
  state.activePaneId = newPane.id;
  renderView();
}

function collectPaneIds(node: PaneLayout): string[] {
  if (node.kind === "leaf") return [node.paneId];
  return [...collectPaneIds(node.first), ...collectPaneIds(node.second)];
}

/** 反方向拖动：拖动的那块保留并占满父区域，另一侧（可能是子树）关闭。 */
function mergePane(paneId: string): boolean {
  const found = findParentSplit(state.paneLayout, paneId);
  if (!found) return false;

  const sibling = found.side === "first" ? found.parent.second : found.parent.first;
  const closing = new Set(collectPaneIds(sibling));
  state.paneLayout = replaceLayoutNode(state.paneLayout, found.parent, {
    kind: "leaf",
    paneId,
  });
  state.panes = state.panes.filter((pane) => !closing.has(pane.id));
  if (closing.has(state.activePaneId)) state.activePaneId = paneId;
  renderView();
  return true;
}

/** 合并预览时会被关闭的分屏 id（用于浅蓝遮罩）。 */
function mergeClosingPaneIds(paneId: string): string[] {
  const found = findParentSplit(state.paneLayout, paneId);
  if (!found) return [];
  const sibling = found.side === "first" ? found.parent.second : found.parent.first;
  return collectPaneIds(sibling);
}

function computePaneSplitIntent(
  drag: PaneSplitDrag,
  clientX: number,
  clientY: number,
): PaneSplitIntent | null {
  const dx = clientX - drag.startX;
  const dy = clientY - drag.startY;
  const parent = findParentSplit(state.paneLayout, drag.paneId);

  if (Math.abs(dx) >= Math.abs(dy)) {
    if (dx <= -PANE_SPLIT_THRESHOLD) {
      const ratio = clampPaneRatio((clientX - drag.rect.left) / drag.rect.width);
      return {
        kind: "split",
        direction: "row",
        boundary: drag.rect.left + ratio * drag.rect.width,
      };
    }
    if (dx >= PANE_SPLIT_THRESHOLD && parent) return { kind: "merge" };
    return null;
  }

  if (dy >= PANE_SPLIT_THRESHOLD) {
    const ratio = clampPaneRatio((clientY - drag.rect.top) / drag.rect.height);
    return {
      kind: "split",
      direction: "column",
      boundary: drag.rect.top + ratio * drag.rect.height,
    };
  }
  if (dy <= -PANE_SPLIT_THRESHOLD && parent) return { kind: "merge" };
  return null;
}

function setMergeTargetPanes(paneIds: readonly string[]): void {
  const targets = new Set(paneIds);
  for (const paneEl of boardEl.querySelectorAll<HTMLElement>(".pane")) {
    paneEl.classList.toggle(
      "is-merge-target",
      targets.has(paneEl.dataset.paneId ?? ""),
    );
  }
}

function updatePaneSplitPreview(
  drag: PaneSplitDrag,
  intent: PaneSplitIntent | null,
): void {
  setMergeTargetPanes(
    intent?.kind === "merge" ? mergeClosingPaneIds(drag.paneId) : [],
  );

  if (!intent) {
    paneSplitPreviewEl.hidden = true;
    return;
  }

  paneSplitPreviewEl.hidden = false;
  paneSplitPreviewEl.classList.remove("is-row", "is-column", "is-merge");
  paneSplitPreviewEl.textContent = "";

  if (intent.kind === "merge") {
    paneSplitPreviewEl.classList.add("is-merge");
    paneSplitPreviewEl.textContent = "松开关闭相邻分屏";
    paneSplitPreviewEl.style.left = `${Math.round(drag.clientX + 14)}px`;
    paneSplitPreviewEl.style.top = `${Math.round(drag.clientY + 14)}px`;
    paneSplitPreviewEl.style.width = "";
    paneSplitPreviewEl.style.height = "";
    return;
  }

  if (intent.direction === "row") {
    paneSplitPreviewEl.classList.add("is-row");
    paneSplitPreviewEl.style.left = `${Math.round(intent.boundary)}px`;
    paneSplitPreviewEl.style.top = `${Math.round(drag.rect.top)}px`;
    paneSplitPreviewEl.style.width = `${Math.round(drag.rect.right - intent.boundary)}px`;
    paneSplitPreviewEl.style.height = `${Math.round(drag.rect.height)}px`;
  } else {
    paneSplitPreviewEl.classList.add("is-column");
    paneSplitPreviewEl.style.left = `${Math.round(drag.rect.left)}px`;
    paneSplitPreviewEl.style.top = `${Math.round(intent.boundary)}px`;
    paneSplitPreviewEl.style.width = `${Math.round(drag.rect.width)}px`;
    paneSplitPreviewEl.style.height = `${Math.round(drag.rect.bottom - intent.boundary)}px`;
  }
}

function startPaneSplit(
  event: PointerEvent,
  pane: PaneState,
  paneEl: HTMLElement,
  handle: HTMLButtonElement,
): void {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();

  const rect = paneEl.getBoundingClientRect();
  paneSplitDrag = {
    paneId: pane.id,
    paneEl,
    handle,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    rect,
    intent: null,
    clientX: event.clientX,
    clientY: event.clientY,
  };
  setMergeTargetPanes([]);

  document.body.classList.add("is-pane-splitting");
  window.addEventListener("pointermove", onPaneSplitMove);
  window.addEventListener("pointerup", onPaneSplitEnd);
  window.addEventListener("pointercancel", onPaneSplitCancel);
  try {
    handle.setPointerCapture(event.pointerId);
  } catch {
    // 不支持指针捕获时窗口级监听仍可兜底
  }
}

function onPaneSplitMove(event: PointerEvent): void {
  const drag = paneSplitDrag;
  if (!drag) return;
  event.preventDefault();
  drag.clientX = event.clientX;
  drag.clientY = event.clientY;
  drag.intent = computePaneSplitIntent(drag, event.clientX, event.clientY);
  updatePaneSplitPreview(drag, drag.intent);
}

function onPaneSplitEnd(event: PointerEvent): void {
  const drag = paneSplitDrag;
  if (!drag) return;

  const intent = computePaneSplitIntent(drag, event.clientX, event.clientY);
  const paneId = drag.paneId;
  const rect = drag.rect;
  cleanupPaneSplit();
  if (!intent) return;

  if (intent.kind === "merge") {
    mergePane(paneId);
    return;
  }

  const ratio =
    intent.direction === "row"
      ? (intent.boundary - rect.left) / rect.width
      : (intent.boundary - rect.top) / rect.height;
  splitPane(paneId, intent.direction, ratio);
}

function onPaneSplitCancel(): void {
  cleanupPaneSplit();
}

function cleanupPaneSplit(): void {
  const drag = paneSplitDrag;
  paneSplitDrag = null;
  document.body.classList.remove("is-pane-splitting");
  paneSplitPreviewEl.hidden = true;
  setMergeTargetPanes([]);
  window.removeEventListener("pointermove", onPaneSplitMove);
  window.removeEventListener("pointerup", onPaneSplitEnd);
  window.removeEventListener("pointercancel", onPaneSplitCancel);
  if (drag) {
    try {
      drag.handle.releasePointerCapture(drag.pointerId);
    } catch {
      // 已经释放
    }
  }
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

/* ---------- 地图板块 ---------- */

interface MapMarkerDrag {
  paneId: string;
  section: Section;
  entry: ProjectedEntry;
  at: Stamp;
  marker: HTMLElement;
  world: HTMLElement;
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  x: number;
  y: number;
}

let mapMarkerDrag: MapMarkerDrag | null = null;

interface MapTransformDrag {
  paneId: string;
  section: Section;
  entry: ProjectedEntry;
  at: Stamp;
  marker: HTMLElement;
  overlay: HTMLElement;
  world: HTMLElement;
  captureTarget: HTMLElement;
  pointerId: number;
  mode: "rotate" | "scale";
  centerX: number;
  centerY: number;
  startAngle: number;
  startDistance: number;
  startRotation: number;
  startScale: number;
  rotation: number;
  scale: number;
  changed: boolean;
}

let mapTransformDrag: MapTransformDrag | null = null;
let mapSelection: MapSelection | null = null;
let mapPreviewSuppressedUntil = 0;

interface UndoState {
  doc: ArchiveDoc;
  drafts: EntryDraft[];
  draftsKey: string;
}

interface UndoEntry {
  key: string;
  label: string;
  before: UndoState;
  after: UndoState;
  deferSave: boolean;
}

const UNDO_LIMIT = 80;
const undoStack: UndoEntry[] = [];

function cloneDraftsForUndo(drafts: readonly EntryDraft[]): EntryDraft[] {
  return JSON.parse(JSON.stringify(drafts)) as EntryDraft[];
}

function draftsUndoKey(drafts: readonly EntryDraft[]): string {
  return JSON.stringify(drafts);
}

function captureUndoState(): UndoState | null {
  const doc = state.doc;
  if (!doc) return null;
  return {
    doc,
    drafts: cloneDraftsForUndo(state.drafts),
    draftsKey: draftsUndoKey(state.drafts),
  };
}

function undoStateForDoc(doc: ArchiveDoc): UndoState {
  return {
    doc,
    drafts: cloneDraftsForUndo(state.drafts),
    draftsKey: draftsUndoKey(state.drafts),
  };
}

function renderUndoMenu(): void {
  editUndoListEl.replaceChildren();
  const recent = undoStack.slice(-5).reverse();
  if (recent.length === 0) {
    const empty = document.createElement("button");
    empty.type = "button";
    empty.disabled = true;
    empty.textContent = "没有可撤回的操作";
    editUndoListEl.append(empty);
    return;
  }
  for (const entry of recent) {
    const button = document.createElement("button");
    button.type = "button";
    const index = undoStack.indexOf(entry);
    button.textContent = `撤回：${entry.label}`;
    button.title = "点击直接撤回到这一步之前";
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const menu = button.closest<HTMLElement>(".menu__list");
      if (menu) menu.hidden = true;
      undoToIndex(index);
    });
    editUndoListEl.append(button);
  }
}

function clearMapUndoHistory(): void {
  undoStack.length = 0;
  renderUndoMenu();
}

function recordUndo(
  key: string,
  label: string,
  before: UndoState | null,
  deferSave = false,
): boolean {
  if (!before) return false;
  const after = captureUndoState();
  if (!after) return false;
  if (before.doc === after.doc && before.draftsKey === after.draftsKey) return false;
  const top = undoStack[undoStack.length - 1];
  if (
    top &&
    key &&
    top.key === key &&
    top.after.doc === before.doc &&
    top.after.draftsKey === before.draftsKey
  ) {
    top.label = label;
    top.after = after;
    top.deferSave = top.deferSave || deferSave;
  } else {
    undoStack.push({ key, label, before, after, deferSave });
    if (undoStack.length > UNDO_LIMIT) {
      undoStack.splice(0, undoStack.length - UNDO_LIMIT);
    }
  }
  renderUndoMenu();
  return true;
}

/** 兼容地图操作的旧调用：before/after 是两个 doc 快照，草稿不变。 */
function recordMapUndo(
  key: string,
  label: string,
  before: ArchiveDoc,
  after: ArchiveDoc,
): void {
  if (before === after) return;
  markMapDirty();
  recordUndo(key, label, undoStateForDoc(before), true);
  void after;
}

function markMapDirty(): void {
  state.mapDirty = true;
}

function undoEntryMatchesCurrent(entry: UndoEntry): boolean {
  return (
    state.doc === entry.after.doc &&
    draftsUndoKey(state.drafts) === entry.after.draftsKey
  );
}

function canUndoGlobalAction(): boolean {
  const top = undoStack[undoStack.length - 1];
  return top !== undefined && undoEntryMatchesCurrent(top);
}

function applyUndoEntries(entries: readonly UndoEntry[]): void {
  const earliest = entries[entries.length - 1];
  if (!earliest) return;
  closeMapMarkerMenu();
  closeMapContextMenu();
  closeLinkPreview();
  closeMarkerEditor();
  state.doc = earliest.before.doc;
  state.drafts = cloneDraftsForUndo(earliest.before.drafts);
  if (entries.some((entry) => entry.deferSave)) {
    state.mapDirty = serializeArchive(state.doc) !== state.savedSnapshot;
  }
  if (!state.mapDirty) persist();
  renderArchive();
  refreshArchiveSaveButton();
  renderUndoMenu();
  showToast(`已撤回：${earliest.label}`);
}

function undoMapAction(): boolean {
  const top = undoStack[undoStack.length - 1];
  if (!top || !undoEntryMatchesCurrent(top)) return false;
  undoStack.pop();
  applyUndoEntries([top]);
  return true;
}

/** 点击编辑菜单里的某一步：撤回到该操作之前（包含它后面的全部操作）。 */
function undoToIndex(index: number): void {
  if (index < 0 || index >= undoStack.length) return;
  const entries = undoStack.splice(index);
  applyUndoEntries([...entries].reverse());
}

const MAP_TIME_ANIMATION_MS = 280;

interface MapMarkerVisualState {
  x: number;
  y: number;
  rotation: number;
  scale: number;
}

interface MapMarkerAnimation {
  key: string;
  marker: HTMLElement;
  paneId: string;
  sectionId: string;
  entryId: string;
  from: MapMarkerVisualState;
  to: MapMarkerVisualState;
  startedAt: number;
}

interface MapRenderAnimationSnapshot {
  oldStates: Map<string, MapMarkerVisualState>;
  previousTimes: Map<string, string>;
  activeKeys: Set<string>;
}

const mapMarkerAnimations = new Map<string, MapMarkerAnimation>();
const mapRenderTimes = new Map<string, string>();
let mapMarkerAnimationRaf = 0;

function mapMarkerAnimationKey(
  paneId: string,
  sectionId: string,
  entryId: string,
): string {
  return `${paneId}::${sectionId}::${entryId}`;
}

function mapRenderTimeKey(paneId: string, sectionId: string): string {
  return `${paneId}::${sectionId}`;
}

function mapMarkerMeta(
  marker: HTMLElement,
): { paneId: string; sectionId: string; entryId: string } | null {
  const card = marker.closest<HTMLElement>(".section-card--map");
  const pane = marker.closest<HTMLElement>(".pane");
  const entryId = marker.dataset.entryId;
  const paneId = pane?.dataset.paneId;
  const sectionId = card?.dataset.sectionId;
  if (!entryId || !paneId || !sectionId) return null;
  return { paneId, sectionId, entryId };
}

function mapMarkerVisualState(marker: HTMLElement): MapMarkerVisualState {
  const x = parseFloat(marker.style.left);
  const y = parseFloat(marker.style.top);
  const isSectionMarker = marker.classList.contains("map-marker--section");
  const rotation = isSectionMarker ? Number(marker.dataset.mapRotation) : 0;
  const scale = isSectionMarker ? Number(marker.dataset.mapScale) : 1;
  return {
    x: Number.isFinite(x) ? x / 100 : 0.5,
    y: Number.isFinite(y) ? y / 100 : 0.5,
    rotation: Number.isFinite(rotation) ? rotation : 0,
    scale: Number.isFinite(scale) ? scale : 1,
  };
}

function captureMapMarkerStates(): Map<string, MapMarkerVisualState> {
  const states = new Map<string, MapMarkerVisualState>();
  for (const marker of boardEl.querySelectorAll<HTMLElement>(".map-marker")) {
    const meta = mapMarkerMeta(marker);
    if (!meta) continue;
    states.set(
      mapMarkerAnimationKey(meta.paneId, meta.sectionId, meta.entryId),
      mapMarkerVisualState(marker),
    );
  }
  return states;
}

function collectMapRenderTimes(): Map<string, string> {
  const times = new Map<string, string>();
  for (const card of boardEl.querySelectorAll<HTMLElement>(".section-card--map")) {
    const paneEl = card.closest<HTMLElement>(".pane");
    const paneId = paneEl?.dataset.paneId;
    const sectionId = card.dataset.sectionId;
    const pane = paneId ? paneById(paneId) : undefined;
    if (!paneId || !sectionId || !pane) continue;
    times.set(
      mapRenderTimeKey(paneId, sectionId),
      paneDisplayCursor(pane).join(","),
    );
  }
  return times;
}

function stopMapMarkerAnimations(): void {
  if (mapMarkerAnimationRaf) {
    window.cancelAnimationFrame(mapMarkerAnimationRaf);
    mapMarkerAnimationRaf = 0;
  }
  mapMarkerAnimations.clear();
}

function finishMapMarkerAnimations(): void {
  if (mapMarkerAnimations.size === 0) {
    stopMapMarkerAnimations();
    return;
  }
  const animations = [...mapMarkerAnimations.values()];
  stopMapMarkerAnimations();
  for (const animation of animations) {
    if (!animation.marker.isConnected) continue;
    applyMapMarkerState(animation.marker, animation.to);
  }
}

function clearMapAnimationState(): void {
  stopMapMarkerAnimations();
  mapRenderTimes.clear();
}

function syncMapSelectionOverlayForMarker(
  marker: HTMLElement,
  rotation: number,
  scale: number,
): void {
  const world = marker.closest<HTMLElement>(".map-world");
  const entryId = marker.dataset.entryId;
  if (!world || !entryId) return;
  const overlay = [...world.querySelectorAll<HTMLElement>(".map-selection")].find(
    (item) => item.dataset.entryId === entryId,
  );
  if (!overlay) return;
  overlay.style.left = marker.style.left;
  overlay.style.top = marker.style.top;
  updateMapSelectionOverlayGeometry(marker, overlay, rotation, scale);
}

function applyMapMarkerState(
  marker: HTMLElement,
  state: MapMarkerVisualState,
): void {
  marker.style.left = `${state.x * 100}%`;
  marker.style.top = `${state.y * 100}%`;
  if (marker.classList.contains("map-marker--section")) {
    applyMapObjectTransform(marker, state.rotation, state.scale);
  }
  syncMapSelectionOverlayForMarker(marker, state.rotation, state.scale);
}

function mapMarkerStatesEqual(
  a: MapMarkerVisualState,
  b: MapMarkerVisualState,
): boolean {
  return (
    Math.abs(a.x - b.x) < 1e-6 &&
    Math.abs(a.y - b.y) < 1e-6 &&
    Math.abs(a.scale - b.scale) < 0.0005 &&
    Math.abs(shortestAngleDelta(a.rotation, b.rotation)) < 0.01
  );
}

function normalizeDegrees(degrees: number): number {
  return ((degrees % 360) + 360) % 360;
}

function shortestAngleDelta(from: number, to: number): number {
  const delta = ((to - from + 540) % 360) - 180;
  return delta === -180 ? 180 : delta;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function beginMapRenderAnimation(): MapRenderAnimationSnapshot {
  const oldStates = captureMapMarkerStates();
  const previousTimes = new Map(mapRenderTimes);
  const activeKeys = new Set(mapMarkerAnimations.keys());
  stopMapMarkerAnimations();
  return { oldStates, previousTimes, activeKeys };
}

function scheduleMapMarkerAnimationFrame(): void {
  if (mapMarkerAnimationRaf || mapMarkerAnimations.size === 0) return;
  mapMarkerAnimationRaf = window.requestAnimationFrame(tickMapMarkerAnimations);
}

function tickMapMarkerAnimations(now: number): void {
  mapMarkerAnimationRaf = 0;
  for (const [key, animation] of [...mapMarkerAnimations]) {
    if (!animation.marker.isConnected) {
      mapMarkerAnimations.delete(key);
      continue;
    }

    const elapsed = Math.max(0, now - animation.startedAt);
    const progress = Math.min(1, elapsed / MAP_TIME_ANIMATION_MS);
    if (progress >= 1) {
      applyMapMarkerState(animation.marker, animation.to);
      mapMarkerAnimations.delete(key);
      continue;
    }

    const eased = easeInOutCubic(progress);
    const rotationDelta = shortestAngleDelta(
      animation.from.rotation,
      animation.to.rotation,
    );
    applyMapMarkerState(animation.marker, {
      x: animation.from.x + (animation.to.x - animation.from.x) * eased,
      y: animation.from.y + (animation.to.y - animation.from.y) * eased,
      rotation: normalizeDegrees(
        animation.from.rotation + rotationDelta * eased,
      ),
      scale:
        animation.from.scale +
        (animation.to.scale - animation.from.scale) * eased,
    });
  }
  scheduleMapMarkerAnimationFrame();
}

function startMapMarkerTimeAnimations(
  snapshot: MapRenderAnimationSnapshot,
): void {
  const currentTimes = collectMapRenderTimes();

  for (const marker of boardEl.querySelectorAll<HTMLElement>(".map-marker")) {
    const meta = mapMarkerMeta(marker);
    if (!meta) continue;
    const key = mapMarkerAnimationKey(meta.paneId, meta.sectionId, meta.entryId);
    const oldState = snapshot.oldStates.get(key);
    if (!oldState) continue;

    const timeKey = mapRenderTimeKey(meta.paneId, meta.sectionId);
    const previousTime = snapshot.previousTimes.get(timeKey);
    const currentTime = currentTimes.get(timeKey);
    const timeChanged = previousTime !== undefined && previousTime !== currentTime;
    if (!timeChanged && !snapshot.activeKeys.has(key)) continue;

    const target = mapMarkerVisualState(marker);
    if (mapMarkerStatesEqual(oldState, target)) continue;

    applyMapMarkerState(marker, oldState);
    mapMarkerAnimations.set(key, {
      key,
      marker,
      paneId: meta.paneId,
      sectionId: meta.sectionId,
      entryId: meta.entryId,
      from: oldState,
      to: target,
      startedAt: performance.now(),
    });
  }

  mapRenderTimes.clear();
  for (const [key, value] of currentTimes) mapRenderTimes.set(key, value);
  scheduleMapMarkerAnimationFrame();
}

function mapEntryTitle(entry: ProjectedEntry): string {
  return entry.title.trim() || "（空标题）";
}

function mapEntryImage(entry: ProjectedEntry): ImageAsset | null {
  return entry.images[0] ?? null;
}

function mapPositionOf(entry: ProjectedEntry): MapPosition {
  return entry.mapPos ?? { x: 0.5, y: 0.5 };
}

function mapObjectRevisionInput(
  entry: ProjectedEntry,
  overrides: {
    mapPos?: MapPosition;
    mapRotation?: number;
    mapScale?: number;
    mapLayer?: number;
    mapShowLabel?: boolean;
  } = {},
) {
  return {
    title: entry.title,
    titleSpans: entry.titleSpans,
    body: entry.body,
    spans: entry.spans,
    images: entry.images,
    mapPos: overrides.mapPos ?? mapPositionOf(entry),
    mapTargetSectionId: entry.mapTargetSectionId,
    mapRotation: overrides.mapRotation ?? entry.mapRotation,
    mapScale: overrides.mapScale ?? entry.mapScale,
    mapLayer: overrides.mapLayer ?? entry.mapLayer,
    mapShowLabel: overrides.mapShowLabel ?? entry.mapShowLabel,
  };
}

function applyMapObjectTransform(
  marker: HTMLElement,
  rotation: number,
  scale: number,
): void {
  const object = marker.querySelector<HTMLElement>(".map-marker__object");
  if (object) object.style.transform = `rotate(${rotation}deg) scale(${scale})`;
  const label = marker.querySelector<HTMLElement>(".map-marker__label");
  if (label) label.style.top = `calc(${((1 + scale) * 50).toFixed(1)}% + 3px)`;
  marker.dataset.mapRotation = String(rotation);
  marker.dataset.mapScale = String(scale);
}

function updateMapSelectionOverlayGeometry(
  marker: HTMLElement,
  overlay: HTMLElement,
  rotation: number,
  scale: number,
): void {
  const baseWidth = marker.offsetWidth || 44;
  overlay.style.width = `${baseWidth * scale}px`;
  overlay.style.height = `${baseWidth * scale}px`;
  overlay.style.transform = `translate(-50%, -50%) rotate(${rotation}deg)`;
}

function findMapSelectionMarker(
  selection: MapSelection,
): { marker: HTMLElement; card: HTMLElement } | null {
  const card = document.getElementById(`section-${selection.paneId}-${selection.sectionId}`);
  if (!card) return null;
  const marker = [...card.querySelectorAll<HTMLElement>(".map-marker--section")].find(
    (item) => item.dataset.entryId === selection.entryId,
  );
  return marker ? { marker, card } : null;
}

function removeMapSelectionOverlay(): void {
  for (const overlay of boardEl.querySelectorAll<HTMLElement>(".map-selection")) {
    overlay.remove();
  }
  for (const marker of boardEl.querySelectorAll<HTMLElement>(".map-marker.is-selected")) {
    marker.classList.remove("is-selected");
  }
}

function createMapSelectionOverlay(
  marker: HTMLElement,
  pane: PaneState,
  section: Section,
  entry: ProjectedEntry,
  at: Stamp,
): HTMLElement | null {
  const world = marker.closest<HTMLElement>(".map-world");
  if (!world) return null;

  const overlay = document.createElement("div");
  overlay.className = "map-selection";
  overlay.dataset.entryId = entry.entryId;
  overlay.style.left = marker.style.left;
  overlay.style.top = marker.style.top;
  updateMapSelectionOverlayGeometry(marker, overlay, entry.mapRotation, entry.mapScale);

  for (const token of ["nw", "ne", "sw", "se"] as const) {
    const handle = document.createElement("div");
    handle.className = `map-selection__handle map-selection__handle--${token}`;
    handle.dataset.mapTransform = "scale";
    handle.title = "拖动等比例缩放";
    handle.addEventListener("pointerdown", (event) => {
      startMapTransformDrag(event, pane, section, entry, at, marker, overlay, world, "scale");
    });
    overlay.append(handle);
  }

  const rotate = document.createElement("div");
  rotate.className = "map-selection__rotate";
  rotate.dataset.mapTransform = "rotate";
  rotate.title = "拖动旋转；按住 Shift 或 Ctrl 吸附到 22.5°";
  rotate.addEventListener("pointerdown", (event) => {
    startMapTransformDrag(event, pane, section, entry, at, marker, overlay, world, "rotate");
  });
  overlay.append(rotate);

  world.append(overlay);
  return overlay;
}

/** 选中状态只活在当前界面；重绘后如果物件还在就重新挂上调整框。 */
function applyMapSelection(): void {
  removeMapSelectionOverlay();
  if (!mapSelection) return;

  const found = findMapSelectionMarker(mapSelection);
  const doc = state.doc;
  const pane = paneById(mapSelection.paneId);
  if (!found || !doc || !pane) {
    mapSelection = null;
    return;
  }

  const section = doc.sections.find((item) => item.id === mapSelection?.sectionId);
  if (!section) {
    mapSelection = null;
    return;
  }
  const at = paneDisplayCursor(pane);
  const projected = projectSections(doc, at).find((item) => item.section.id === section.id);
  const entry = projected?.entries.find((item) => item.entryId === mapSelection?.entryId);
  if (!entry) {
    mapSelection = null;
    return;
  }

  found.marker.classList.add("is-selected");
  createMapSelectionOverlay(found.marker, pane, section, entry, at);
}

function setMapSelection(paneId: string, sectionId: string, entryId: string): void {
  mapSelection = { paneId, sectionId, entryId };
  applyMapSelection();
}

function isMapObjectSelected(paneId: string, sectionId: string, entryId: string): boolean {
  return (
    mapSelection?.paneId === paneId &&
    mapSelection.sectionId === sectionId &&
    mapSelection.entryId === entryId
  );
}

function clearMapSelection(): void {
  mapSelection = null;
  removeMapSelectionOverlay();
}

function syncMapSelectionPosition(marker: HTMLElement): void {
  const world = marker.closest<HTMLElement>(".map-world");
  if (!world) return;
  const overlay = [...world.querySelectorAll<HTMLElement>(".map-selection")].find(
    (item) => item.dataset.entryId === marker.dataset.entryId,
  );
  if (!overlay) return;
  overlay.style.left = marker.style.left;
  overlay.style.top = marker.style.top;
}

/* ---------- 地图视口：缩放 / 平移 ---------- */

interface MapViewState {
  zoom: number;
  x: number;
  y: number;
  imageWidth: number;
  imageHeight: number;
}

const mapViewStates = new Map<string, MapViewState>();

interface MapPanDrag {
  pointerId: number;
  viewport: HTMLElement;
  world: HTMLElement;
  view: MapViewState;
  startX: number;
  startY: number;
  baseX: number;
  baseY: number;
}

let mapPanDrag: MapPanDrag | null = null;

function mapViewKey(paneId: string, sectionId: string): string {
  return `${paneId}::${sectionId}`;
}

function applyMapView(world: HTMLElement, view: MapViewState): void {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
}

function fitMapView(
  viewport: HTMLElement,
  imageWidth: number,
  imageHeight: number,
): MapViewState | null {
  const width = viewport.clientWidth;
  const height = viewport.clientHeight;
  if (width <= 0 || height <= 0) return null;
  const zoom = Math.min(width / imageWidth, height / imageHeight) * MAP_FIT_MARGIN;
  return {
    zoom,
    x: (width - imageWidth * zoom) / 2,
    y: (height - imageHeight * zoom) / 2,
    imageWidth,
    imageHeight,
  };
}

/** 最小缩放就是复位大小；比视口小的方向固定居中，不能移动；大的方向限制在边界内。 */
function clampMapView(viewport: HTMLElement, view: MapViewState): void {
  const width = viewport.clientWidth;
  const height = viewport.clientHeight;
  const minZoom =
    Math.min(width / view.imageWidth, height / view.imageHeight) * MAP_FIT_MARGIN;
  if (view.zoom < minZoom) view.zoom = minZoom;

  const worldWidth = view.imageWidth * view.zoom;
  const worldHeight = view.imageHeight * view.zoom;

  if (worldWidth <= width) view.x = (width - worldWidth) / 2;
  else view.x = Math.min(0, Math.max(width - worldWidth, view.x));

  if (worldHeight <= height) view.y = (height - worldHeight) / 2;
  else view.y = Math.min(0, Math.max(height - worldHeight, view.y));
}

function setupMapViewport(
  pane: PaneState,
  section: Section,
  viewport: HTMLElement,
  world: HTMLElement,
  image: ImageAsset,
): void {
  const key = mapViewKey(pane.id, section.id);
  viewport.dataset.mapKey = key;
  world.style.width = `${image.width}px`;
  world.style.height = `${image.height}px`;

  // 缓存的视口状态可以立刻应用：拖时间轴时每帧重建地图，不能等下一帧才显示，
  // 否则世界层每次都会先隐藏一帧，看起来就是持续闪烁。
  const cached = mapViewStates.get(key);
  if (cached && cached.imageWidth === image.width && cached.imageHeight === image.height) {
    applyMapView(world, cached);
    world.style.visibility = "visible";
  }

  const start = (): void => {
    if (!viewport.isConnected) return;
    if (viewport.clientWidth <= 0 || viewport.clientHeight <= 0) {
      window.requestAnimationFrame(start);
      return;
    }

    let view = mapViewStates.get(key);
    if (!view || view.imageWidth !== image.width || view.imageHeight !== image.height) {
      const fitted = fitMapView(viewport, image.width, image.height);
      if (!fitted) return;
      view = fitted;
      mapViewStates.set(key, view);
    }
    clampMapView(viewport, view);
    applyMapView(world, view);
    world.style.visibility = "visible";
  };
  window.requestAnimationFrame(start);

  const currentView = (): MapViewState | null => {
    const view = mapViewStates.get(key);
    if (!view) return null;
    if (view.imageWidth !== image.width || view.imageHeight !== image.height) return null;
    return view;
  };

  viewport.addEventListener(
    "wheel",
    (event) => {
      const view = currentView();
      if (!view) return;
      event.preventDefault();
      event.stopPropagation();
      setActivePane(pane.id);
      closeMapContextMenu();
      closeMapMarkerMenu();

      const rect = viewport.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const worldX = (px - view.x) / view.zoom;
      const worldY = (py - view.y) / view.zoom;

      const fit = Math.min(
        viewport.clientWidth / image.width,
        viewport.clientHeight / image.height,
      );
      const minZoom = Math.max(fit * MAP_FIT_MARGIN, 0.01);
      const maxZoom = Math.max(fit * 12, 0.5);
      const factor = Math.exp(-event.deltaY * 0.0015);
      const next = Math.min(maxZoom, Math.max(minZoom, view.zoom * factor));

      view.zoom = next;
      view.x = px - worldX * next;
      view.y = py - worldY * next;
      clampMapView(viewport, view);
      applyMapView(world, view);
      mapViewStates.set(key, view);
    },
    { passive: false },
  );

  viewport.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const target = event.target as Element | null;
    // 标记自己处理拖动（它在 pointerdown 里会 stopPropagation）；这里只拖背景。
    if (target?.closest(".map-marker")) return;

    const view = currentView();
    if (!view) return;
    event.preventDefault();
    setActivePane(pane.id);
    closeMapContextMenu();
    closeMapMarkerMenu();
    clearMapSelection();
    mapPreviewSuppressedUntil = performance.now() + 300;
    viewport.focus({ preventScroll: true });

    mapPanDrag = {
      pointerId: event.pointerId,
      viewport,
      world,
      view,
      startX: event.clientX,
      startY: event.clientY,
      baseX: view.x,
      baseY: view.y,
    };
    document.body.classList.add("is-map-panning");
    window.addEventListener("pointermove", onMapPanMove);
    window.addEventListener("pointerup", endMapPan);
    window.addEventListener("pointercancel", endMapPan);
    try {
      viewport.setPointerCapture(event.pointerId);
    } catch {
      // 窗口级监听兜底
    }
  });

  viewport.addEventListener("dblclick", (event) => {
    event.preventDefault();
    const fitted = fitMapView(viewport, image.width, image.height);
    if (!fitted) return;
    mapViewStates.set(key, fitted);
    applyMapView(world, fitted);
  });

  const observer = new ResizeObserver(() => {
    if (!viewport.isConnected) {
      observer.disconnect();
      return;
    }
    const view = currentView();
    if (!view) return;
    clampMapView(viewport, view);
    applyMapView(world, view);
  });
  observer.observe(viewport);
}

function onMapPanMove(event: PointerEvent): void {
  const drag = mapPanDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  event.preventDefault();
  drag.view.x = drag.baseX + (event.clientX - drag.startX);
  drag.view.y = drag.baseY + (event.clientY - drag.startY);
  clampMapView(drag.viewport, drag.view);
  applyMapView(drag.world, drag.view);
}

function endMapPan(event?: PointerEvent): void {
  if (event && mapPanDrag && event.pointerId !== mapPanDrag.pointerId) return;
  const drag = mapPanDrag;
  mapPanDrag = null;
  document.body.classList.remove("is-map-panning");
  window.removeEventListener("pointermove", onMapPanMove);
  window.removeEventListener("pointerup", endMapPan);
  window.removeEventListener("pointercancel", endMapPan);
  if (drag) {
    try {
      drag.viewport.releasePointerCapture(drag.pointerId);
    } catch {
      // 已释放
    }
  }
}

/** WASD：移动当前活动分屏里的地图。返回是否真的移动了。 */
function panActiveMap(dx: number, dy: number): boolean {
  const pane = activePane();
  const viewport = boardEl.querySelector<HTMLElement>(
    `.pane[data-pane-id="${pane.id}"] .map-viewport`,
  );
  const world = viewport?.querySelector<HTMLElement>(".map-world");
  const key = viewport?.dataset.mapKey;
  if (!viewport || !world || !key) return false;
  const view = mapViewStates.get(key);
  if (!view) return false;
  view.x += dx;
  view.y += dy;
  clampMapView(viewport, view);
  applyMapView(world, view);
  return true;
}

function createMapSectionMarker(
  doc: ArchiveDoc,
  ownerSection: Section,
  entry: ProjectedEntry,
  pane: PaneState,
  world: HTMLElement,
  readOnly: boolean,
): HTMLElement | null {
  const targetId = entry.mapTargetSectionId;
  if (!targetId) return null;

  const target = doc.sections.find((item) => item.id === targetId);
  const targetName = target ? target.name.trim() || "未命名板块" : "板块已删除";
  const rotation = entry.mapRotation ?? 0;
  const scale = entry.mapScale ?? 1;

  const marker = document.createElement("div");
  marker.className = "map-marker map-marker--section";
  marker.dataset.entryId = entry.entryId;
  marker.dataset.targetSectionId = targetId;
  marker.dataset.mapLayer = String(entry.mapLayer ?? 0);
  marker.dataset.mapRotation = String(rotation);
  marker.dataset.mapScale = String(scale);
  const pos = mapPositionOf(entry);
  marker.style.left = `${pos.x * 100}%`;
  marker.style.top = `${pos.y * 100}%`;
  marker.title = readOnly
    ? `${targetName}（悬停预览）`
    : "拖动改变位置；单击选择；悬停预览";

  const object = document.createElement("div");
  object.className = "map-marker__object";

  if (target?.avatar) {
    const image = document.createElement("img");
    image.className = "map-marker__avatar";
    image.src = target.avatar.data;
    image.alt = targetName;
    image.draggable = false;
    image.loading = "lazy";
    object.append(image);
  } else {
    const placeholder = document.createElement("span");
    placeholder.className = "map-marker__avatar map-marker__avatar--placeholder";
    placeholder.textContent = target ? sectionAvatarInitial(target.name) : "?";
    object.append(placeholder);
  }
  marker.append(object);

  const label = document.createElement("span");
  label.className = "map-marker__label";
  label.textContent = targetName;
  label.hidden = entry.mapShowLabel === false;
  marker.append(label);
  applyMapObjectTransform(marker, rotation, scale);

  if (!readOnly) {
    marker.addEventListener("pointerdown", (event) => {
      startMapMarkerDrag(event, pane, ownerSection, entry, marker, world);
    });
  }

  return marker;
}

function createMapMarker(
  doc: ArchiveDoc,
  section: Section,
  entry: ProjectedEntry,
  pane: PaneState,
  world: HTMLElement,
  readOnly: boolean,
): HTMLElement | null {
  if (entry.mapTargetSectionId) {
    return createMapSectionMarker(doc, section, entry, pane, world, readOnly);
  }

  const image = mapEntryImage(entry);
  if (!image) return null;

  const marker = document.createElement("div");
  marker.className = "map-marker";
  marker.dataset.entryId = entry.entryId;
  const pos = mapPositionOf(entry);
  marker.style.left = `${pos.x * 100}%`;
  marker.style.top = `${pos.y * 100}%`;
  marker.title = readOnly ? mapEntryTitle(entry) : "拖动改变位置；单击编辑";

  const img = document.createElement("img");
  img.className = "map-marker__image";
  img.src = image.data;
  img.alt = mapEntryTitle(entry);
  img.draggable = false;
  img.loading = "lazy";
  marker.append(img);

  const label = document.createElement("span");
  label.className = "map-marker__label";
  label.textContent = mapEntryTitle(entry);
  marker.append(label);

  if (readOnly) {
    marker.addEventListener("click", (event) => {
      event.stopPropagation();
      openImagePreview(image, `${mapEntryTitle(entry)} · ${image.width} × ${image.height}`);
    });
  } else {
    marker.addEventListener("pointerdown", (event) => {
      startMapMarkerDrag(event, pane, section, entry, marker, world);
    });
  }

  return marker;
}

function mapSectionCard(
  doc: ArchiveDoc,
  projected: ProjectedSection,
  pane: PaneState,
  readOnly: boolean,
  at: Stamp,
): HTMLElement {
  const section = projected.section;
  const background = mapBackgroundAt(section, at);

  const card = document.createElement("article");
  card.className = "section-card section-card--map";
  if (readOnly) card.classList.add("section-card--readonly");
  card.id = `section-${pane.id}-${section.id}`;
  card.dataset.sectionId = section.id;

  const sticky = document.createElement("div");
  sticky.className = "section-card__sticky";

  const head = document.createElement("header");
  head.className = "section-card__head";

  head.append(createSectionAvatarButton(section));

  if (readOnly) {
    const name = document.createElement("span");
    name.className = "section-card__name section-card__name--static";
    name.textContent = section.name;
    name.title = section.name;
    head.append(name, frozenBadge(pane, doc));
  } else {
    const name = inlineInput("section-card__name", section.name, "板块名");
    name.maxLength = 40;
    name.title = section.name;
    name.setAttribute("aria-label", "板块名");
    name.addEventListener("input", () => {
      name.title = name.value;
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
  }

  const kind = document.createElement("span");
  kind.className = "section-kind section-kind--map";
  kind.textContent = "地图";
  head.append(kind);
  if (!readOnly && pane.frozen) head.append(frozenBadge(pane, doc));

  head.append(createFreezeButton(pane, doc));

  if (readOnly) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "icon-btn section-card__more";
    more.title = "更多操作";
    more.textContent = "⋮";
    more.setAttribute("aria-haspopup", "menu");
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      openSectionMenu(section.id, more, true);
    });
    head.append(more);
  } else {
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
  }

  sticky.append(head);

  const tagWrap = document.createElement("div");
  tagWrap.className = "section-card__tags";
  if (readOnly) renderStaticTagChips(tagWrap, section);
  else renderSectionTagChips(tagWrap, section);
  sticky.append(tagWrap);
  card.append(sticky);

  const body = document.createElement("div");
  body.className = "section-card__body map-card__body";

  if (!background) {
    const empty = document.createElement("div");
    empty.className = "map-empty";
    const text = document.createElement("p");
    text.textContent = readOnly
      ? "这个地图板块还没有底图。"
      : "这个地图还没有底图。用板块头右侧的 ⋮ →「添加底图…」选一张地图图片，它会写入当前时间点。";
    empty.append(text);
    body.append(empty);
  } else {
    const stage = document.createElement("div");
    stage.className = "map-stage";

    const viewport = document.createElement("div");
    viewport.className = "map-viewport";
    viewport.tabIndex = 0;
    viewport.setAttribute("role", "application");
    viewport.setAttribute("aria-label", `${section.name}：滚轮缩放，拖拽或 WASD 平移`);

    const world = document.createElement("div");
    world.className = "map-world";
    world.style.visibility = "hidden";

    const base = document.createElement("img");
    base.className = "map-world__base";
    base.src = background.data;
    base.alt = `${section.name} 底图`;
    base.draggable = false;
    base.loading = "eager";
    world.append(base);

    const sectionObjectRanks = new Map(
      projected.entries
        .map((entry, index) => ({ entry, index }))
        .filter((item) => item.entry.mapTargetSectionId)
        .sort(
          (a, b) =>
            (a.entry.mapLayer ?? 0) - (b.entry.mapLayer ?? 0) || a.index - b.index,
        )
        .map((item, rank) => [item.entry.entryId, rank] as const),
    );
    for (const entry of projected.entries) {
      const marker = createMapMarker(doc, section, entry, pane, world, readOnly);
      if (!marker) continue;
      if (entry.mapTargetSectionId) {
        marker.style.zIndex = String(2 + (sectionObjectRanks.get(entry.entryId) ?? 0));
      }
      world.append(marker);
    }

    viewport.append(world);

    const hasKeyframe = sectionKeyframeStamps(doc, section.id).some((stamp) =>
      sameStamp(stamp, at),
    );
    const keyframeBadge = document.createElement("div");
    keyframeBadge.className = "map-viewport__keyframe";
    if (hasKeyframe) keyframeBadge.classList.add("is-keyframe");
    keyframeBadge.textContent = `${hasKeyframe ? "关键帧" : "当前"} · ${formatDocStamp(doc, at, " ")}`;
    viewport.append(keyframeBadge);

    if (!readOnly && recoverableEntriesAt(doc, section.id, at).length > 0) {
      const recover = document.createElement("button");
      recover.type = "button";
      recover.className = "chip map-viewport__recover";
      recover.textContent = "找回条目…";
      recover.title = "找回当前时间点被隐藏、但时间线上还存在的板块物件/图片条目";
      recover.addEventListener("pointerdown", (event) => event.stopPropagation());
      recover.addEventListener("click", (event) => {
        event.stopPropagation();
        openEntryPicker(section.id, recover, at);
      });
      viewport.append(recover);
    }

    stage.append(viewport);
    body.append(stage);
    setupMapViewport(pane, section, viewport, world, background);
  }

  card.append(body);
  return card;
}

async function importMapBackground(section: Section, at: Stamp): Promise<void> {
  try {
    const image = await pickImageAsset(MAP_MAX_SIZE);
    if (!image) return;
    const doc = state.doc;
    if (!doc) return;
    state.doc = saveMapBackground(doc, section.id, at, image);
    recordMapUndo(
      `map-bg-import:${section.id}:${at.join("-")}`,
      "更换地图底图",
      doc,
      state.doc,
    );
    persist();
    renderArchive();
    showToast(`底图关键帧已写入 ${formatDocStamp(state.doc, at, " ")}`);
  } catch (err) {
    await askConfirm(`导入底图失败：${String(err)}`, "知道了");
  }
}

function renderMapEntryPreview(): void {
  const edit = state.mapEntry;
  if (!edit) return;
  const img = document.createElement("img");
  img.className = "map-entry-preview__img";
  img.src = edit.image.data;
  img.alt = edit.title;
  mapEntryPreviewEl.replaceChildren(img);
  mapEntryPositionEl.textContent = `位置：横向 ${(edit.mapPos.x * 100).toFixed(1)}% · 纵向 ${(
    edit.mapPos.y * 100
  ).toFixed(1)}%（默认是图片中心） · 时间点 ${formatLooseStamp(state.doc, edit.at, " ")}`;
}

function openMapEntryDialog(
  section: Section,
  entry: ProjectedEntry,
  paneId: string,
  at: Stamp,
): void {
  const image = mapEntryImage(entry);
  if (!image) return;
  state.mapEntry = {
    sectionId: section.id,
    entryId: entry.entryId,
    at: [...at],
    paneId,
    title: entry.title,
    body: entry.body,
    spans: [...entry.spans],
    image,
    mapPos: mapPositionOf(entry),
  };
  mapEntryTitleEl.value = entry.title;
  renderMapEntryPreview();
  if (!mapEntryDialog.open) mapEntryDialog.showModal();
  mapEntryTitleEl.focus();
  mapEntryTitleEl.select();
}

function closeMapEntryDialog(): void {
  if (mapEntryDialog.open) mapEntryDialog.close();
  state.mapEntry = null;
}

async function replaceMapEntryImage(): Promise<void> {
  const edit = state.mapEntry;
  if (!edit) return;
  try {
    const image = await pickImageAsset(INLINE_MAX_SIZE);
    if (!image) return;
    edit.image = image;
    renderMapEntryPreview();
  } catch (err) {
    await askConfirm(`更换图片失败：${String(err)}`, "知道了");
  }
}

function saveMapEntryDialog(): void {
  const edit = state.mapEntry;
  const doc = state.doc;
  if (!edit || !doc) return;
  const next = saveRevision(doc, edit.entryId, edit.at, {
    title: mapEntryTitleEl.value,
    body: edit.body,
    spans: edit.spans,
    images: [edit.image],
    mapPos: edit.mapPos,
  });
  state.doc = next;
  recordMapUndo(newId("undo"), "编辑地图图片条目", doc, next);
  persist();
  closeMapEntryDialog();
  renderArchive();
  refreshArchiveSaveButton();
  showToast("地图图片条目已保存到当前时间点");
}

async function removeMapEntryAtCursor(): Promise<void> {
  const edit = state.mapEntry;
  const doc = state.doc;
  if (!edit || !doc) return;
  const next = removeEntryAt(doc, edit.entryId, edit.at);
  state.doc = next;
  recordMapUndo(newId("undo"), "隐藏地图图片条目", doc, next);
  persist();
  closeMapEntryDialog();
  renderArchive();
  refreshArchiveSaveButton();
  showToast("这个时间点的地图图片已移除，历史仍在版本链里");
}

async function deleteMapEntryForever(): Promise<void> {
  const edit = state.mapEntry;
  const doc = state.doc;
  if (!edit || !doc) return;
  const ok = await askConfirm(
    "彻底删除这个地图图片条目？整条时间线上的所有版本都会消失。",
    "彻底删除",
  );
  if (!ok) return;
  const next = deleteEntryForever(doc, edit.entryId);
  state.doc = next;
  recordMapUndo(newId("undo"), "删除地图图片条目", doc, next);
  persist();
  closeMapEntryDialog();
  renderArchive();
  refreshArchiveSaveButton();
  showToast("地图图片条目已彻底删除");
}

function placeMapSectionObject(
  ownerSectionId: string,
  targetSectionId: string,
  at: Stamp,
  x: number,
  y: number,
): void {
  const doc = state.doc;
  if (!doc) return;
  const owner = doc.sections.find((item) => item.id === ownerSectionId);
  if (!owner || owner.kind !== "map" || owner.id === targetSectionId) return;
  const target = doc.sections.find((item) => item.id === targetSectionId);
  if (!target) return;

  const projected = projectSections(doc, at).find((item) => item.section.id === owner.id);
  const topLayer = (projected?.entries ?? [])
    .filter((item) => item.mapTargetSectionId)
    .reduce((max, item) => Math.max(max, item.mapLayer ?? 0), -1);

  const next = addEntry(doc, owner.id, at, {
    title: target.name,
    body: "",
    mapPos: { x, y },
    mapTargetSectionId: target.id,
    mapRotation: 0,
    mapScale: 1,
    mapLayer: topLayer + 1,
  });
  state.doc = next.doc;
  recordMapUndo(newId("undo"), "放置板块物件", doc, state.doc);
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(`已放置板块物件《${target.name}》；单击选中后可拖动、缩放和旋转`);
}

function startMapMarkerDrag(
  event: PointerEvent,
  pane: PaneState,
  section: Section,
  entry: ProjectedEntry,
  marker: HTMLElement,
  world: HTMLElement,
): void {
  if (event.button !== 0) return;
  finishMapMarkerAnimations();
  event.preventDefault();
  event.stopPropagation();
  setActivePane(pane.id);
  if (!state.linkPreview?.pinned) closeLinkPreview();
  closeMapMarkerMenu();
  mapPreviewSuppressedUntil = performance.now() + 500;

  if (entry.mapTargetSectionId) {
    if (!isMapObjectSelected(pane.id, section.id, entry.entryId)) {
      setMapSelection(pane.id, section.id, entry.entryId);
      marker.closest<HTMLElement>(".map-viewport")?.focus({ preventScroll: true });
      return;
    }
  }
  marker.closest<HTMLElement>(".map-viewport")?.focus({ preventScroll: true });

  const pos = mapPositionOf(entry);
  mapMarkerDrag = {
    paneId: pane.id,
    section,
    entry,
    at: [...paneDisplayCursor(pane)],
    marker,
    world,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    moved: false,
    x: pos.x,
    y: pos.y,
  };

  document.body.classList.add("is-map-dragging");
  window.addEventListener("pointermove", onMapMarkerMove);
  window.addEventListener("pointerup", onMapMarkerEnd);
  window.addEventListener("pointercancel", onMapMarkerCancel);
  try {
    marker.setPointerCapture(event.pointerId);
  } catch {
    // 不支持指针捕获时窗口级监听兜底
  }
}

function onMapMarkerMove(event: PointerEvent): void {
  const drag = mapMarkerDrag;
  if (!drag) return;
  event.preventDefault();
  const rect = drag.world.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
  drag.x = x;
  drag.y = y;
  if (
    Math.abs(event.clientX - drag.startX) > 3 ||
    Math.abs(event.clientY - drag.startY) > 3
  ) {
    drag.moved = true;
  }
  drag.marker.style.left = `${x * 100}%`;
  drag.marker.style.top = `${y * 100}%`;
  if (drag.entry.mapTargetSectionId) syncMapSelectionPosition(drag.marker);
}

function onMapMarkerEnd(event: PointerEvent): void {
  const drag = mapMarkerDrag;
  if (!drag) return;
  const moved = drag.moved;
  const x = drag.x;
  const y = drag.y;
  cleanupMapMarkerDrag();
  mapPreviewSuppressedUntil = performance.now() + 500;

  if (!moved) {
    if (drag.entry.mapTargetSectionId) return;
    openMapEntryDialog(drag.section, drag.entry, drag.paneId, drag.at);
    return;
  }

  const doc = state.doc;
  if (!doc) return;
  state.doc = saveRevision(doc, drag.entry.entryId, drag.at, {
    title: drag.entry.title,
    titleSpans: drag.entry.titleSpans,
    body: drag.entry.body,
    spans: drag.entry.spans,
    images: drag.entry.images,
    mapPos: { x, y },
    mapTargetSectionId: drag.entry.mapTargetSectionId,
    mapRotation: drag.entry.mapRotation,
    mapScale: drag.entry.mapScale,
    mapLayer: drag.entry.mapLayer,
    mapShowLabel: drag.entry.mapShowLabel,
  });
  recordMapUndo(
    `move:${drag.entry.entryId}:${drag.at.join("-")}`,
    drag.entry.mapTargetSectionId ? "移动板块物件" : "移动地图图片",
    doc,
    state.doc,
  );
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(
    drag.entry.mapTargetSectionId
      ? "板块物件位置已写入当前时间点"
      : "图片位置已写入当前时间点",
  );
  void event;
}

function onMapMarkerCancel(): void {
  const moved = mapMarkerDrag?.moved ?? false;
  cleanupMapMarkerDrag();
  if (moved) renderArchive();
}

function cleanupMapMarkerDrag(): void {
  const drag = mapMarkerDrag;
  mapMarkerDrag = null;
  document.body.classList.remove("is-map-dragging");
  window.removeEventListener("pointermove", onMapMarkerMove);
  window.removeEventListener("pointerup", onMapMarkerEnd);
  window.removeEventListener("pointercancel", onMapMarkerCancel);
  if (drag) {
    try {
      drag.marker.releasePointerCapture(drag.pointerId);
    } catch {
      // 已释放
    }
  }
}

function startMapTransformDrag(
  event: PointerEvent,
  pane: PaneState,
  section: Section,
  entry: ProjectedEntry,
  at: Stamp,
  marker: HTMLElement,
  overlay: HTMLElement,
  world: HTMLElement,
  mode: "rotate" | "scale",
): void {
  if (event.button !== 0) return;
  finishMapMarkerAnimations();
  event.preventDefault();
  event.stopPropagation();
  setActivePane(pane.id);
  if (!state.linkPreview?.pinned) closeLinkPreview();
  closeMapMarkerMenu();
  mapPreviewSuppressedUntil = performance.now() + 500;

  const rect = marker.getBoundingClientRect();
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  mapTransformDrag = {
    paneId: pane.id,
    section,
    entry,
    at: [...at],
    marker,
    overlay,
    world,
    captureTarget:
      event.currentTarget instanceof HTMLElement ? event.currentTarget : marker,
    pointerId: event.pointerId,
    mode,
    centerX,
    centerY,
    startAngle: (Math.atan2(event.clientY - centerY, event.clientX - centerX) * 180) / Math.PI,
    startDistance: Math.max(1, Math.hypot(event.clientX - centerX, event.clientY - centerY)),
    startRotation: entry.mapRotation ?? 0,
    startScale: entry.mapScale ?? 1,
    rotation: entry.mapRotation ?? 0,
    scale: entry.mapScale ?? 1,
    changed: false,
  };

  document.body.classList.add("is-map-transforming");
  window.addEventListener("pointermove", onMapTransformMove);
  window.addEventListener("pointerup", onMapTransformEnd);
  window.addEventListener("pointercancel", onMapTransformCancel);
  try {
    mapTransformDrag.captureTarget.setPointerCapture(event.pointerId);
  } catch {
    // 不支持指针捕获时窗口级监听兜底
  }
}

function onMapTransformMove(event: PointerEvent): void {
  const drag = mapTransformDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  event.preventDefault();

  if (drag.mode === "rotate") {
    const angle =
      (Math.atan2(event.clientY - drag.centerY, event.clientX - drag.centerX) * 180) /
      Math.PI;
    let rotation = drag.startRotation + angle - drag.startAngle;
    rotation = ((rotation % 360) + 360) % 360;
    if (event.shiftKey || event.ctrlKey) {
      rotation = (Math.round(rotation / 22.5) * 22.5) % 360;
    }
    drag.rotation = rotation;
  } else {
    const distance = Math.hypot(
      event.clientX - drag.centerX,
      event.clientY - drag.centerY,
    );
    let scale = drag.startScale * (distance / drag.startDistance);
    scale = Math.min(3, Math.max(0.25, Math.round(scale * 100) / 100));
    drag.scale = scale;
  }

  drag.changed =
    Math.abs(drag.rotation - drag.startRotation) > 0.01 ||
    Math.abs(drag.scale - drag.startScale) > 0.001;
  applyMapObjectTransform(drag.marker, drag.rotation, drag.scale);
  updateMapSelectionOverlayGeometry(drag.marker, drag.overlay, drag.rotation, drag.scale);
}

function onMapTransformEnd(event: PointerEvent): void {
  const drag = mapTransformDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  cleanupMapTransformDrag();
  mapPreviewSuppressedUntil = performance.now() + 500;
  if (!drag.changed) return;

  const doc = state.doc;
  if (!doc) return;
  state.doc = saveRevision(
    doc,
    drag.entry.entryId,
    drag.at,
    mapObjectRevisionInput(drag.entry, {
      mapRotation: drag.rotation,
      mapScale: drag.scale,
    }),
  );
  recordMapUndo(
    `transform:${drag.mode}:${drag.entry.entryId}:${drag.at.join("-")}`,
    drag.mode === "rotate" ? "旋转板块物件" : "缩放板块物件",
    doc,
    state.doc,
  );
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(
    drag.mode === "rotate"
      ? "板块物件旋转已写入当前时间点"
      : "板块物件缩放已写入当前时间点",
  );
  void event;
}

function onMapTransformCancel(): void {
  const changed = mapTransformDrag?.changed ?? false;
  cleanupMapTransformDrag();
  if (changed) renderArchive();
}

function cleanupMapTransformDrag(): void {
  const drag = mapTransformDrag;
  mapTransformDrag = null;
  document.body.classList.remove("is-map-transforming");
  window.removeEventListener("pointermove", onMapTransformMove);
  window.removeEventListener("pointerup", onMapTransformEnd);
  window.removeEventListener("pointercancel", onMapTransformCancel);
  if (drag) {
    try {
      drag.captureTarget.releasePointerCapture(drag.pointerId);
    } catch {
      // 已释放
    }
  }
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("生成 PNG 失败"));
    }, "image/png");
  });
}

async function exportMapPng(section: Section, at: Stamp): Promise<void> {
  const doc = state.doc;
  const background = mapBackgroundAt(section, at);
  if (!doc || !background) {
    showToast("这个地图还没有底图");
    return;
  }

  const projected = projectSections(doc, at).find(
    (item) => item.section.id === section.id,
  );
  if (!projected) return;

  showToast("正在生成地图 PNG…");
  try {
    const canvas = document.createElement("canvas");
    canvas.width = background.width;
    canvas.height = background.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法创建画布");

    const base = await loadImageElement(background.data);
    context.drawImage(base, 0, 0, background.width, background.height);

    const markerWidth = background.width * MAP_MARKER_RATIO;
    const orderedEntries = projected.entries
      .map((entry, index) => ({ entry, index }))
      .sort(
        (a, b) =>
          (a.entry.mapLayer ?? 0) - (b.entry.mapLayer ?? 0) || a.index - b.index,
      )
      .map((item) => item.entry);
    for (const entry of orderedEntries) {
      const pos = mapPositionOf(entry);
      if (entry.mapTargetSectionId) {
        const target = doc.sections.find((item) => item.id === entry.mapTargetSectionId);
        const diameter = markerWidth * (entry.mapScale ?? 1);
        context.save();
        context.translate(pos.x * background.width, pos.y * background.height);
        context.rotate(((entry.mapRotation ?? 0) * Math.PI) / 180);
        context.beginPath();
        context.arc(0, 0, diameter / 2, 0, Math.PI * 2);
        context.closePath();
        context.clip();
        if (target?.avatar) {
          const avatar = await loadImageElement(target.avatar.data);
          context.drawImage(avatar, -diameter / 2, -diameter / 2, diameter, diameter);
        } else {
          context.fillStyle = "#1b2945";
          context.fillRect(-diameter / 2, -diameter / 2, diameter, diameter);
          context.fillStyle = "#8ab4ff";
          context.font = `700 ${Math.max(10, diameter * 0.4)}px "Microsoft YaHei", sans-serif`;
          context.textAlign = "center";
          context.textBaseline = "middle";
          context.fillText(target ? sectionAvatarInitial(target.name) : "?", 0, diameter * 0.04);
        }
        context.restore();
        continue;
      }

      const image = mapEntryImage(entry);
      if (!image) continue;
      const element = await loadImageElement(image.data);
      const markerHeight = markerWidth * (image.height / image.width);
      context.drawImage(
        element,
        pos.x * background.width - markerWidth / 2,
        pos.y * background.height - markerHeight / 2,
        markerWidth,
        markerHeight,
      );
    }

    const blob = await canvasToPngBlob(canvas);
    const fileName = `${safeFileName(section.name)}-${formatDocStamp(doc, at, "-").replace(/[\\/:*?"<>|]/g, "-")}.png`;

    if (!isTauri) {
      downloadBlob(blob, fileName);
      showToast("地图 PNG 已生成");
      return;
    }

    const target = await saveFileDialog({
      defaultPath: fileName,
      filters: [{ name: "PNG 图片", extensions: ["png"] }],
    });
    if (typeof target !== "string" || !target.trim()) return;
    const path = target.toLowerCase().endsWith(".png") ? target : `${target}.png`;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await writeBinaryFile(path, bytes);
    showToast("地图 PNG 已导出");
  } catch (err) {
    await askConfirm(`导出地图 PNG 失败：${String(err)}`, "知道了");
  }
}


function sectionCard(
  doc: ArchiveDoc,
  projected: ProjectedSection,
  pane: PaneState,
  markers: ReadonlyMap<string, MarkerDisplay>,
): HTMLElement {
  const section = projected.section;
  const at = paneDisplayCursor(pane);
  if (section.kind === "map") {
    return mapSectionCard(doc, projected, pane, false, at);
  }
  const stampText = formatDocStamp(doc, at, " ");

  const card = document.createElement("article");
  card.className = "section-card";
  card.id = `section-${pane.id}-${section.id}`;
  card.dataset.sectionId = section.id;

  const sticky = document.createElement("div");
  sticky.className = "section-card__sticky";

  const head = document.createElement("header");
  head.className = "section-card__head";

  head.append(createSectionAvatarButton(section));

  const name = inlineInput("section-card__name", section.name, "板块名");
  name.maxLength = 40;
  name.title = section.name;
  name.setAttribute("aria-label", "板块名");
  name.addEventListener("input", () => {
    name.title = name.value;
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
  if (pane.frozen) head.append(frozenBadge(pane, doc));

  const jump = document.createElement("button");
  jump.type = "button";
  jump.className = "icon-btn section-card__jump";
  jump.title = "板块内快速跳转 / 拖动排序";
  jump.setAttribute("aria-label", "板块内快速跳转");
  jump.textContent = "跳转";
  jump.addEventListener("click", (event) => {
    event.stopPropagation();
    openEntryJump(section.id, at, jump, pane.id, false);
  });
  head.append(jump);
  head.append(createFreezeButton(pane, doc));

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

  const fresh = newDraftsFor(section.id, at);
  if (projected.entries.length === 0 && fresh.length === 0) {
    const li = document.createElement("li");
    li.className = "entry-list__empty";
    li.textContent = "这个时间点还没有内容";
    list.append(li);
  }

  for (const entry of projected.entries) list.append(entryCard(entry, pane.id, at, markers));
  for (const draft of fresh) list.append(draftCard(draft, pane.id, markers));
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
  add.addEventListener("click", () => addDraftEntry(section.id, pane.id, at));

  const moreEntries = document.createElement("button");
  moreEntries.type = "button";
  moreEntries.className = "btn btn--ghost section-card__add-more";
  moreEntries.title = "找回条目";
  moreEntries.textContent = "▾";
  moreEntries.setAttribute("aria-haspopup", "dialog");
  moreEntries.addEventListener("click", () => openEntryPicker(section.id, moreEntries, at));

  addWrap.append(add, moreEntries);
  foot.append(addWrap);

  body.append(foot);
  card.append(body);
  return card;
}

function frozenBadge(pane: PaneState, doc: ArchiveDoc): HTMLElement {
  const badge = document.createElement("button");
  badge.type = "button";
  badge.className = "pane__frozen-badge";
  const at = pane.frozenCursor ?? state.cursor;
  badge.textContent = `❄ ${formatDocStamp(doc, at, " ")}`;
  badge.title = "点击调整这个冻结分屏的显示时间";
  badge.setAttribute("aria-haspopup", "dialog");
  badge.addEventListener("click", (event) => {
    event.stopPropagation();
    openFrozenTimePopover(pane.id, badge);
  });
  return badge;
}

function createFreezeButton(pane: PaneState, doc: ArchiveDoc): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon-btn section-card__freeze";
  button.textContent = "❄";
  button.setAttribute("aria-pressed", String(pane.frozen));
  button.title = pane.frozen
    ? `取消冻结，立即同步到当前时间线（${formatDocStamp(doc, state.cursor, " ")}）`
    : `冻结此分屏在 ${formatDocStamp(doc, state.cursor, " ")}，不随时间线切换`;
  if (pane.frozen) button.classList.add("is-frozen");
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    togglePaneFreeze(pane.id);
  });
  return button;
}

function togglePaneFreeze(paneId: string): void {
  const pane = paneById(paneId);
  const doc = state.doc;
  if (!pane || !doc) return;

  if (pane.frozen) {
    pane.frozen = false;
    pane.frozenCursor = null;
    showToast("已取消冻结，同步到当前时间线");
  } else {
    pane.frozen = true;
    pane.frozenCursor = [...state.cursor];
    showToast(`已冻结在 ${formatDocStamp(doc, state.cursor, " ")}`);
  }
  if (state.frozenTime?.paneId === paneId && !pane.frozen) {
    closeFrozenTimePopover();
  }
  renderView();
}

/* ---------- 冻结时间小浮窗 ---------- */

let frozenTimeRenderFrame = 0;
/** 迷你时间轴的默认最大刻度宽度：小窗只有 300px，不应沿用底部时间轴的 200px。 */
const FROZEN_TIMELINE_MAX_PX = 90;
let frozenTimeline: Timeline | null = null;

function closeFrozenTimePopover(): void {
  state.frozenTime = null;
  frozenTimeline = null;
  if (frozenTimePopover.matches(":popover-open")) frozenTimePopover.hidePopover();
}

function positionFrozenTimePopover(): void {
  const context = state.frozenTime;
  if (!context) return;
  const rect = context.trigger.getBoundingClientRect();
  const width = 300;
  const margin = 8;
  const height = frozenTimePopover.getBoundingClientRect().height || 130;
  const left = Math.min(
    Math.max(margin, rect.left),
    window.innerWidth - width - margin,
  );
  const below = window.innerHeight - rect.bottom - margin;
  const top = below >= height + 6 || rect.top < height + margin
    ? rect.bottom + 6
    : rect.top - height - 6;
  frozenTimePopover.style.width = `${width}px`;
  frozenTimePopover.style.left = `${Math.round(left)}px`;
  frozenTimePopover.style.top = `${Math.round(top)}px`;
}

function openFrozenTimePopover(paneId: string, trigger: HTMLElement): void {
  const doc = state.doc;
  const pane = paneById(paneId);
  if (!doc || !pane || !pane.frozen) return;

  if (
    frozenTimePopover.matches(":popover-open") &&
    state.frozenTime?.paneId === paneId
  ) {
    closeFrozenTimePopover();
    return;
  }

  closeFrozenTimePopover();
  state.frozenTime = { paneId, trigger };

  frozenTimeTimelineEl.replaceChildren();
  frozenTimePopover.showPopover();
  positionFrozenTimePopover();

  window.requestAnimationFrame(() => {
    if (state.frozenTime?.paneId !== paneId) return;
    const currentPane = paneById(paneId);
    if (!currentPane || !currentPane.frozen) return;

    const viewport = document.createElement("div");
    viewport.className = "timeline__viewport frozen-time-popover__viewport";
    const ticks = document.createElement("div");
    ticks.className = "timeline__ticks";
    const playhead = document.createElement("div");
    playhead.className = "timeline__playhead";
    playhead.setAttribute("aria-hidden", "true");
    const cap = document.createElement("span");
    cap.className = "timeline__playhead-cap";
    playhead.append(cap);
    viewport.append(ticks, playhead);
    frozenTimeTimelineEl.replaceChildren(viewport);
    positionFrozenTimePopover();

    const miniKeyframes = timelineKeyframesFor(doc, currentPane.sectionId);
    let ready = false;
    const mini = new Timeline(
      { viewport, ticks, playhead },
      timelineDocument(doc, miniKeyframes),
      (stamp) => {
        if (!ready) return;
        const active = paneById(paneId);
        if (!active || !active.frozen) return;
        if (active.frozenCursor && sameStamp(active.frozenCursor, stamp)) return;
        active.frozenCursor = [...stamp];
        if (frozenTimeRenderFrame) return;
        frozenTimeRenderFrame = window.requestAnimationFrame(() => {
          frozenTimeRenderFrame = 0;
          renderView();
        });
      },
    );
    mini.reset(
      timelineDocument(doc, miniKeyframes),
      currentPane.frozenCursor ?? state.cursor,
      FROZEN_TIMELINE_MAX_PX,
    );
    frozenTimeline = mini;
    ready = true;
  });
}

/* ---------- 图片预览 ---------- */

interface ImagePreviewView {
  zoom: number;
  x: number;
  y: number;
  imageWidth: number;
  imageHeight: number;
}

let imagePreviewView: ImagePreviewView | null = null;
let imagePreviewPan: {
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
} | null = null;

function fitImagePreviewView(): ImagePreviewView | null {
  const width = imagePreviewViewport.clientWidth;
  const height = imagePreviewViewport.clientHeight;
  const imageWidth = imagePreviewImg.naturalWidth || imagePreviewImg.width;
  const imageHeight = imagePreviewImg.naturalHeight || imagePreviewImg.height;
  if (width <= 0 || height <= 0 || imageWidth <= 0 || imageHeight <= 0) return null;

  const zoom = Math.min(width / imageWidth, height / imageHeight) * 0.96;
  return {
    zoom,
    x: (width - imageWidth * zoom) / 2,
    y: (height - imageHeight * zoom) / 2,
    imageWidth,
    imageHeight,
  };
}

function clampImagePreviewView(view: ImagePreviewView): void {
  const width = imagePreviewViewport.clientWidth;
  const height = imagePreviewViewport.clientHeight;
  const minZoom =
    Math.min(width / view.imageWidth, height / view.imageHeight) * 0.96;
  if (view.zoom < minZoom) view.zoom = minZoom;

  const imageWidth = view.imageWidth * view.zoom;
  const imageHeight = view.imageHeight * view.zoom;
  if (imageWidth <= width) view.x = (width - imageWidth) / 2;
  else view.x = Math.min(0, Math.max(width - imageWidth, view.x));
  if (imageHeight <= height) view.y = (height - imageHeight) / 2;
  else view.y = Math.min(0, Math.max(height - imageHeight, view.y));
}

function applyImagePreviewView(view: ImagePreviewView): void {
  imagePreviewImg.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
}

function resetImagePreviewView(): void {
  const view = fitImagePreviewView();
  if (!view) return;
  imagePreviewView = view;
  applyImagePreviewView(view);
}

function openImagePreview(image: ImageAsset, caption: string): void {
  imagePreviewImg.src = image.data;
  imagePreviewImg.alt = image.name;
  imagePreviewImg.width = image.width;
  imagePreviewImg.height = image.height;
  imagePreviewImg.style.width = `${image.width}px`;
  imagePreviewImg.style.height = `${image.height}px`;
  imagePreviewCaption.textContent =
    caption || `${image.name} · ${image.width} × ${image.height}`;
  imagePreviewCaption.title = imagePreviewCaption.textContent;
  imagePreviewView = null;
  imagePreviewPan = null;
  imagePreviewViewport.classList.remove("is-panning");
  if (!imagePreviewDialog.open) imagePreviewDialog.showModal();
  window.requestAnimationFrame(() => {
    if (imagePreviewDialog.open) resetImagePreviewView();
  });
}

/* ---------- 板块头像 ---------- */

const AVATAR_THUMBNAIL_SIZE = 192;
const AVATAR_MIN_CROP = 0.05;

interface AvatarCrop {
  x: number;
  y: number;
  size: number;
}

interface AvatarSource {
  image: ImageAsset;
  label: string;
}

interface AvatarEditorState {
  sectionId: string;
  sources: AvatarSource[];
  selectedId: string | null;
  crop: AvatarCrop;
}

interface AvatarPan {
  pointerId: number;
  startX: number;
  startY: number;
  cropX: number;
  cropY: number;
  sidePx: number;
  viewportWidth: number;
  imageWidth: number;
  imageHeight: number;
}

let avatarEditor: AvatarEditorState | null = null;
let avatarPan: AvatarPan | null = null;

function sectionAvatarInitial(name: string): string {
  return Array.from(name.trim())[0] ?? "板";
}

function createSectionAvatarButton(section: Section): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "section-card__avatar";
  button.title = section.avatar ? "更换板块头像" : "设置板块头像";
  button.setAttribute("aria-label", button.title);
  if (section.avatar) {
    const image = document.createElement("img");
    image.src = section.avatar.data;
    image.alt = "";
    image.draggable = false;
    button.append(image);
  } else {
    button.textContent = sectionAvatarInitial(section.name);
  }
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    openSectionAvatarDialog(section.id);
  });
  return button;
}

/** 板块下的全部候选图片：地图底图 + 所有条目、所有版本的图片（按 id 去重）。 */
function collectSectionAvatarSources(section: Section): AvatarSource[] {
  const doc = state.doc;
  if (!doc) return [];

  const sources: AvatarSource[] = [];
  const seen = new Set<string>();
  const add = (image: ImageAsset | null | undefined, label: string): void => {
    if (!image || seen.has(image.id)) return;
    seen.add(image.id);
    sources.push({ image, label });
  };

  if (section.kind === "map") {
    const revisions = [...(section.map?.backgroundRevisions ?? [])].sort((a, b) =>
      compareStamps(b.stamp, a.stamp),
    );
    for (const revision of revisions) add(revision.image, "地图底图");
    add(section.map?.background, "地图底图");
  }
  for (const entry of doc.entries) {
    if (entry.sectionId !== section.id) continue;
    for (const revision of [...entry.revisions].reverse()) {
      for (const image of revision.images ?? []) {
        add(image, revision.title || "（空标题）");
      }
    }
  }
  return sources;
}

function selectedAvatarSource(editor: AvatarEditorState): AvatarSource | null {
  if (!editor.selectedId) return null;
  return editor.sources.find((source) => source.image.id === editor.selectedId) ?? null;
}

function clampAvatarCrop(crop: AvatarCrop, image: ImageAsset): void {
  crop.size = Math.min(1, Math.max(AVATAR_MIN_CROP, crop.size));
  const minSide = Math.max(1, Math.min(image.width, image.height));
  const side = crop.size * minSide;
  const halfX = side / (2 * image.width);
  const halfY = side / (2 * image.height);
  crop.x = Math.min(1 - halfX, Math.max(halfX, crop.x));
  crop.y = Math.min(1 - halfY, Math.max(halfY, crop.y));
}

function renderAvatarCrop(): void {
  const editor = avatarEditor;
  const source = editor ? selectedAvatarSource(editor) : null;
  if (!editor || !source) return;

  clampAvatarCrop(editor.crop, source.image);
  const viewportWidth = avatarCropViewport.clientWidth;
  if (viewportWidth <= 0) return;

  const minSide = Math.max(1, Math.min(source.image.width, source.image.height));
  const side = Math.max(1, editor.crop.size * minSide);
  const scale = viewportWidth / side;
  const left = -(editor.crop.x * source.image.width - side / 2) * scale;
  const top = -(editor.crop.y * source.image.height - side / 2) * scale;

  if (avatarCropImg.dataset.sourceId !== source.image.id) {
    avatarCropImg.src = source.image.data;
    avatarCropImg.dataset.sourceId = source.image.id;
    avatarCropImg.alt = source.image.name;
  }
  avatarCropImg.style.width = `${source.image.width * scale}px`;
  avatarCropImg.style.height = `${source.image.height * scale}px`;
  avatarCropImg.style.left = `${left}px`;
  avatarCropImg.style.top = `${top}px`;
  avatarCropHint.textContent = `${source.label} · 拖动平移，滚轮缩放`;
}

function renderAvatarEditor(): void {
  const editor = avatarEditor;
  if (!editor) return;
  const section = state.doc?.sections.find((item) => item.id === editor.sectionId);
  if (!section) {
    closeSectionAvatarDialog();
    return;
  }

  sectionAvatarTitle.textContent = `板块头像 · ${section.name}`;
  avatarSourceList.replaceChildren();

  if (editor.sources.length === 0) {
    const empty = document.createElement("p");
    empty.className = "avatar-source-list__empty";
    empty.textContent = "这个板块里还没有图片。先在条目正文里插入图片，再回来设置头像。";
    avatarSourceList.append(empty);
  } else {
    for (const source of editor.sources) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "avatar-source";
      if (source.image.id === editor.selectedId) button.classList.add("is-selected");
      button.title = `${source.label} · ${source.image.name}`;

      const image = document.createElement("img");
      image.src = source.image.data;
      image.alt = "";
      image.draggable = false;
      image.loading = "lazy";
      button.append(image);

      const label = document.createElement("span");
      label.textContent = source.label;
      button.append(label);

      button.addEventListener("click", () => {
        if (editor.selectedId !== source.image.id) {
          editor.selectedId = source.image.id;
          editor.crop = { x: 0.5, y: 0.5, size: 1 };
          avatarPan = null;
          avatarCropViewport.classList.remove("is-panning");
        }
        renderAvatarEditor();
      });
      avatarSourceList.append(button);
    }
  }

  const selected = selectedAvatarSource(editor);
  avatarDialogSave.disabled = !selected;
  avatarClearBtn.disabled = !section.avatar;
  avatarCropViewport.hidden = !selected;
  if (!selected) {
    avatarCropImg.removeAttribute("src");
    delete avatarCropImg.dataset.sourceId;
    avatarCropHint.textContent = editor.sources.length
      ? "选择一张图片开始裁剪"
      : "板块里没有可用的图片";
    return;
  }

  renderAvatarCrop();
  window.requestAnimationFrame(() => {
    if (avatarEditor === editor && sectionAvatarDialog.open) renderAvatarCrop();
  });
}

function openSectionAvatarDialog(sectionId: string): void {
  const section = state.doc?.sections.find((item) => item.id === sectionId);
  if (!section) return;

  const sources = collectSectionAvatarSources(section);
  const existing = section.avatar;
  const existingSource = existing
    ? sources.find((source) => source.image.id === existing.sourceImageId)
    : undefined;
  const selectedId = existingSource?.image.id ?? sources[0]?.image.id ?? null;
  const crop =
    existingSource && existing
      ? { x: existing.x, y: existing.y, size: existing.size }
      : { x: 0.5, y: 0.5, size: 1 };

  avatarEditor = { sectionId, sources, selectedId, crop };
  avatarPan = null;
  if (!sectionAvatarDialog.open) sectionAvatarDialog.showModal();
  renderAvatarEditor();
  window.requestAnimationFrame(() => {
    if (avatarEditor && sectionAvatarDialog.open) renderAvatarCrop();
  });
}

function closeSectionAvatarDialog(): void {
  if (sectionAvatarDialog.open) {
    sectionAvatarDialog.close();
    return;
  }
  avatarEditor = null;
  avatarPan = null;
  avatarCropViewport.classList.remove("is-panning");
  avatarCropImg.removeAttribute("src");
  delete avatarCropImg.dataset.sourceId;
}

async function createAvatarThumbnail(
  image: ImageAsset,
  crop: AvatarCrop,
): Promise<{ data: string; width: number; height: number }> {
  const element = await loadImageElement(image.data);
  const width = image.width || element.naturalWidth || element.width;
  const height = image.height || element.naturalHeight || element.height;
  if (width <= 0 || height <= 0) throw new Error("图片尺寸无效。");

  const minSide = Math.max(1, Math.min(width, height));
  const side = Math.max(1, Math.min(minSide, crop.size * minSide));
  const sx = Math.max(0, Math.min(width - side, crop.x * width - side / 2));
  const sy = Math.max(0, Math.min(height - side, crop.y * height - side / 2));

  const canvas = document.createElement("canvas");
  canvas.width = AVATAR_THUMBNAIL_SIZE;
  canvas.height = AVATAR_THUMBNAIL_SIZE;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建头像画布。");
  context.imageSmoothingQuality = "high";
  context.drawImage(
    element,
    sx,
    sy,
    side,
    side,
    0,
    0,
    AVATAR_THUMBNAIL_SIZE,
    AVATAR_THUMBNAIL_SIZE,
  );

  const data = canvas.toDataURL("image/webp", 0.9);
  if (!data.startsWith("data:image/")) throw new Error("头像编码失败。");
  return { data, width: AVATAR_THUMBNAIL_SIZE, height: AVATAR_THUMBNAIL_SIZE };
}

async function saveSectionAvatar(): Promise<void> {
  const editor = avatarEditor;
  const source = editor ? selectedAvatarSource(editor) : null;
  if (!editor || !source) return;

  avatarDialogSave.disabled = true;
  try {
    const crop = { ...editor.crop };
    clampAvatarCrop(crop, source.image);
    const thumbnail = await createAvatarThumbnail(source.image, crop);
    const avatar: SectionAvatar = {
      sourceImageId: source.image.id,
      x: crop.x,
      y: crop.y,
      size: crop.size,
      data: thumbnail.data,
      width: thumbnail.width,
      height: thumbnail.height,
      name: source.image.name,
    };
    const sectionId = editor.sectionId;
    closeSectionAvatarDialog();
    patchSection(sectionId, { avatar });
    renderArchive();
  } catch (err) {
    console.error("生成头像失败", err);
    await askConfirm(`生成头像失败：${String(err)}`, "知道了");
  } finally {
    if (sectionAvatarDialog.open) avatarDialogSave.disabled = false;
  }
}

function clearSectionAvatar(): void {
  const editor = avatarEditor;
  if (!editor) return;
  const sectionId = editor.sectionId;
  closeSectionAvatarDialog();
  patchSection(sectionId, { avatar: null });
  renderArchive();
}

async function addImageToDraft(
  entry: ProjectedEntry,
  at: Stamp,
  editor: RichTextEditor,
  savedRange?: Range | null,
): Promise<void> {
  const range = savedRange ?? editor.captureSelectionRange();
  try {
    const image = await pickImageAsset(INLINE_MAX_SIZE);
    if (!image) return;
    const draft = ensureDraftForEntry(entry, at);
    draft.images = [...draft.images, image];
    editor.insertImage(image, range);
    refreshArchiveSaveButton();
    showToast("图片已插入正文，保存后写入当前时间点");
  } catch (err) {
    await askConfirm(`插入图片失败：${String(err)}`, "知道了");
  }
}

async function addImageToNewDraft(
  draft: EntryDraft,
  editor: RichTextEditor,
  savedRange?: Range | null,
): Promise<void> {
  const range = savedRange ?? editor.captureSelectionRange();
  try {
    const image = await pickImageAsset(INLINE_MAX_SIZE);
    if (!image) return;
    draft.images = [...draft.images, image];
    editor.insertImage(image, range);
    refreshArchiveSaveButton();
    showToast("图片已插入正文");
  } catch (err) {
    await askConfirm(`插入图片失败：${String(err)}`, "知道了");
  }
}

async function pasteImagesToDraft(
  entry: ProjectedEntry,
  at: Stamp,
  files: readonly File[],
  savedRange: Range | null,
  editor: RichTextEditor,
): Promise<void> {
  try {
    const assets: ImageAsset[] = [];
    for (const file of files) {
      assets.push(await imageAssetFromFile(file, INLINE_MAX_SIZE));
    }
    if (assets.length === 0) return;
    const draft = ensureDraftForEntry(entry, at);
    draft.images = [...draft.images, ...assets];
    editor.insertImages(assets, savedRange);
    refreshArchiveSaveButton();
    showToast(assets.length > 1 ? `已粘贴 ${assets.length} 张图片` : "已粘贴图片");
  } catch (err) {
    await askConfirm(`粘贴图片失败：${String(err)}`, "知道了");
  }
}

async function pasteImagesToNewDraft(
  draft: EntryDraft,
  files: readonly File[],
  savedRange: Range | null,
  editor: RichTextEditor,
): Promise<void> {
  try {
    const assets: ImageAsset[] = [];
    for (const file of files) {
      assets.push(await imageAssetFromFile(file, INLINE_MAX_SIZE));
    }
    if (assets.length === 0) return;
    draft.images = [...draft.images, ...assets];
    editor.insertImages(assets, savedRange);
    refreshArchiveSaveButton();
    showToast(assets.length > 1 ? `已粘贴 ${assets.length} 张图片` : "已粘贴图片");
  } catch (err) {
    await askConfirm(`粘贴图片失败：${String(err)}`, "知道了");
  }
}

/** 条目标题用单行富文本：支持引用和三种标记，但不允许图片/换行/额外格式。 */
function createEntryTitleEditor(
  value: { text: string; spans: TextSpan[] },
  at: Stamp,
  markers: ReadonlyMap<string, MarkerDisplay>,
  onChange: (value: RichTextValue) => void,
  onCommit?: (value: RichTextValue) => void,
): RichTextEditor {
  return createRichTextEditor({
    className: "entry-card__title",
    value: { text: value.text, spans: value.spans },
    markers,
    placeholder: "标题",
    ariaLabel: "条目标题",
    rows: 1,
    singleLine: true,
    allowFormatting: false,
    tagCursor: [...at],
    onChange,
    onCommit,
    onMarkersPasted: () => refreshMarkerChipDisplays(),
  });
}

function entryCard(
  entry: ProjectedEntry,
  paneId: string,
  at: Stamp,
  markers: ReadonlyMap<string, MarkerDisplay>,
): HTMLElement {
  const draft = draftForEntryAt(entry.entryId, at);
  const docEntry = state.doc ? findEntry(state.doc, entry.entryId) : undefined;

  const li = document.createElement("li");
  li.className = "entry-card";
  li.id = `entry-${paneId}-${entry.entryId}`;
  li.dataset.entryId = entry.entryId;
  if (draft !== undefined && docEntry !== undefined && entryDraftDiffers(docEntry, draft)) {
    li.classList.add("is-dirty");
  }

  const head = document.createElement("div");
  head.className = "entry-card__head";

  const title = createEntryTitleEditor(
    {
      text: draft?.title ?? entry.title,
      spans: draft?.titleSpans ?? entry.titleSpans,
    },
    at,
    markers,
    (value) => {
      const target = ensureDraftForEntry(entry, at);
      const before = markerSignatureOf(target.titleSpans);
      target.title = value.text;
      target.titleSpans = value.spans;
      li.classList.add("is-dirty");
      refreshArchiveSaveButton();
      refreshPendingJump();
      if (before !== markerSignatureOf(value.spans)) refreshMarkerChipDisplays();
    },
    () => pruneDraftIfUnchanged(entry, li, at),
  );
  head.append(title.element);

  const stamp = document.createElement("span");
  stamp.className = "entry-card__stamp";
  stamp.textContent = formatLooseStamp(state.doc, entry.stamp, " ");
  head.append(stamp);

  const more = document.createElement("button");
  more.type = "button";
  more.className = "icon-btn entry-card__more";
  more.title = "条目操作";
  more.textContent = "⋮";
  more.setAttribute("aria-haspopup", "menu");
  more.addEventListener("click", (event) => {
    event.stopPropagation();
    openEntryMenu(entry, more, at);
  });
  head.append(more);

  li.append(head);

  const body = createRichTextEditor({
    className: "entry-card__body",
    value: {
      text: draft?.body ?? entry.body,
      spans: draft?.spans ?? entry.spans,
    },
    images: draft?.images ?? entry.images,
    markers,
    onImageClick: (image) => openImagePreview(image, image.name),
    onPickImages: (range, editor) => {
      void addImageToDraft(entry, at, editor, range);
    },
    onPasteImages: (files, range, editor) => {
      void pasteImagesToDraft(entry, at, files, range, editor);
    },
    placeholder: "正文",
    ariaLabel: "条目正文",
    rows: 2,
    tagCursor: [...at],
    onChange: (value) => {
      const target = ensureDraftForEntry(entry, at);
      const before = markerSignatureOf(target.spans);
      target.body = value.text;
      target.spans = value.spans;
      const usedImages = new Set(
        value.spans.flatMap((span) => (span.imageId ? [span.imageId] : [])),
      );
      target.images = target.images.filter((image) => usedImages.has(image.id));
      li.classList.add("is-dirty");
      refreshArchiveSaveButton();
      refreshPendingJump();
      if (before !== markerSignatureOf(value.spans)) refreshMarkerChipDisplays();
    },
    onCommit: () => pruneDraftIfUnchanged(entry, li, at),
    onMarkersPasted: () => refreshMarkerChipDisplays(),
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
    versions.addEventListener("click", () => toggleEntryHistory(li, entry, at));
    foot.append(versions);
  }

  if (entry.hasNewer) {
    const newer = document.createElement("span");
    newer.className = "badge badge--warn";
    newer.textContent = "之后有更新";
    foot.append(newer);
  }

  if (foot.childElementCount > 0) li.append(foot);
  return li;
}

/** 新建但还没保存的条目：先摆在板块末尾，保存后才有版本。 */
function draftCard(
  draft: EntryDraft,
  paneId: string,
  markers: ReadonlyMap<string, MarkerDisplay>,
): HTMLElement {
  const li = document.createElement("li");
  li.className = "entry-card entry-card--draft";
  li.id = `entry-${paneId}-${draft.key}`;
  li.dataset.entryId = draft.key;

  const head = document.createElement("div");
  head.className = "entry-card__head";

  const title = createEntryTitleEditor(
    { text: draft.title, spans: draft.titleSpans },
    draft.stamp,
    markers,
    (value) => {
      const before = markerSignatureOf(draft.titleSpans);
      draft.title = value.text;
      draft.titleSpans = value.spans;
      refreshArchiveSaveButton();
      refreshPendingJump();
      if (before !== markerSignatureOf(value.spans)) refreshMarkerChipDisplays();
    },
  );
  title.element.dataset.draftKey = draft.key;
  head.append(title.element);

  const stamp = document.createElement("span");
  stamp.className = "entry-card__stamp entry-card__stamp--draft";
  stamp.textContent = `待写入 ${formatLooseStamp(state.doc, draft.stamp, " ")}`;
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
    images: draft.images,
    markers,
    onImageClick: (image) => openImagePreview(image, image.name),
    onPickImages: (range, editor) => {
      void addImageToNewDraft(draft, editor, range);
    },
    onPasteImages: (files, range, editor) => {
      void pasteImagesToNewDraft(draft, files, range, editor);
    },
    placeholder: "正文",
    ariaLabel: "条目正文",
    rows: 2,
    tagCursor: [...draft.stamp],
    onChange: (value) => {
      const before = markerSignatureOf(draft.spans);
      draft.body = value.text;
      draft.spans = value.spans;
      const usedImages = new Set(
        value.spans.flatMap((span) => (span.imageId ? [span.imageId] : [])),
      );
      draft.images = draft.images.filter((image) => usedImages.has(image.id));
      refreshArchiveSaveButton();
      refreshPendingJump();
      if (before !== markerSignatureOf(value.spans)) refreshMarkerChipDisplays();
    },
    onMarkersPasted: () => refreshMarkerChipDisplays(),
  });
  li.append(body.element);

  return li;
}

/** 展开/收起某个条目的版本历史；「载入」只填进编辑区，保存后才写入。 */
function toggleEntryHistory(card: HTMLElement, entry: ProjectedEntry, at: Stamp): void {
  const existing = card.querySelector<HTMLElement>(".entry-card__history");
  if (existing) {
    existing.remove();
    return;
  }

  const doc = state.doc;
  const docEntry = doc ? findEntry(doc, entry.entryId) : undefined;
  if (!doc || !docEntry) return;

  const current = revisionAt(docEntry, at);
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
    stamp.textContent = formatDocStamp(doc, revision.stamp, " ");

    const title = document.createElement("span");
    title.className = "history__title";
    title.textContent = revision.removed
      ? "（在此时间隐藏）"
      : markerTitleText(
          revision.title,
          revision.titleSpans,
          markerDisplayMapAt(doc, revision.stamp),
        );

    const load = document.createElement("button");
    load.type = "button";
    load.className = "chip";
    load.textContent = "载入";
    load.title = "把这个版本填进编辑区，保存后写入当前时间点";
    load.disabled = revision.removed;
    load.addEventListener("click", () => {
      if (revision.removed) return;
      const draft = ensureDraftForEntry(entry, at);
      draft.title = revision.title;
      draft.titleSpans = normalizeSpans(revision.title.length, revision.titleSpans);
      draft.body = revision.body;
      draft.spans = revision.spans ?? [];
      draft.images = [...(revision.images ?? [])];
      renderView();
    });

    row.append(stamp, title, load);
    list.append(row);
  }

  wrap.append(list);
  card.append(wrap);
}

/* ---------- 新建档案对话框 ---------- */

function restoreCalendarEditorBody(): void {
  if (calendarEditorBody.parentElement === calendarForm) return;
  const actions = calendarForm.querySelector<HTMLElement>(".calendar-actions");
  if (actions) calendarForm.insertBefore(calendarEditorBody, actions);
  else calendarForm.append(calendarEditorBody);
}

function openArchiveDialog(): void {
  clearSuspendedCalendarEdit();
  archiveNameEl.value = "";
  calendarNewArchive = true;
  calendarNewArchiveAttempted = false;
  calendarDraft = newArchiveCalendarDraft();
  archiveCalendarSlot.replaceChildren(calendarEditorBody);
  archiveDialog.showModal();
  renderCalendarDialog();
  archiveNameEl.focus();
}

async function submitArchiveForm(): Promise<void> {
  const name = archiveNameEl.value.trim();
  if (!name) {
    archiveNameEl.focus();
    return;
  }

  calendarNewArchiveAttempted = true;
  const { time, errors } = evaluateCalendarSettings();
  if (errors.length > 0) {
    calendarErrorsEl.textContent = errors.join("\n");
    return;
  }

  if (hasUnsavedChanges()) {
    const ok = await askConfirm(
      "当前档案还有没保存的改动，新建档案会丢弃它们。继续？",
      "丢弃并新建",
    );
    if (!ok) return;
  }

  const units = calendarDraftUnits();
  const doc = newArchive(name, units, time);
  archiveDialog.close();
  restoreCalendarEditorBody();
  calendarNewArchive = false;
  calendarDraft = null;
  await openDocument(doc, null);
  showToast("第一次保存时选择档案存放位置");
}

/* ---------- 历法设置 ---------- */

interface HiddenDraft {
  fromText: string;
  toText: string;
}

interface CalendarDraft {
  units: TimeUnit[];
  time: ArchiveTimeConfig;
  endEnabled: boolean;
  hiddenDrafts: HiddenDraft[];
}

let calendarDraft: CalendarDraft | null = null;
let calendarNewArchive = false;
let calendarNewArchiveAttempted = false;

interface CalendarDeletionItem {
  stamp: Stamp;
  text: string;
  reasons: string[];
  hasDraft: boolean;
}

interface CalendarDeletionPlan {
  items: CalendarDeletionItem[];
  revisionCount: number;
  draftCount: number;
}

let calendarDeletePlan: CalendarDeletionPlan | null = null;
let calendarSuspended = false;
let calendarResumeIndex = 0;

function newArchiveCalendarDraft(): CalendarDraft {
  return {
    units: [{ label: "年", max: null }],
    time: { mode: "radix", bce: false, start: null, end: null, hidden: [] },
    endEnabled: false,
    hiddenDrafts: [],
  };
}

function numberValueSpec(min: number, max: number | null): TimeValueSpec {
  return { kind: "number", min, max };
}

function textValueSpec(values: string[]): TimeValueSpec {
  return { kind: "text", values };
}

function cloneValueSpec(spec: TimeValueSpec): TimeValueSpec {
  return spec.kind === "number" ? { ...spec } : { kind: "text", values: [...spec.values] };
}

function cloneCalendarNode(node: CalendarLevelSpec): CalendarLevelSpec {
  const copy: CalendarLevelSpec = {
    label: node.label,
    values: cloneValueSpec(node.values),
  };
  if (node.child) copy.child = cloneCalendarNode(node.child);
  if (node.specials) {
    copy.specials = node.specials.map((entry) => ({
      values: [...entry.values],
      child: cloneCalendarNode(entry.child),
    }));
  }
  return copy;
}

function cloneTimeConfig(time: ArchiveTimeConfig): ArchiveTimeConfig {
  return JSON.parse(JSON.stringify(time)) as ArchiveTimeConfig;
}

function customFromUnits(units: readonly TimeUnit[]): CustomCalendarSpec | null {
  const usable = units.filter((unit) => unit.label.trim().length > 0);
  if (usable.length === 0) return null;
  let child: CalendarLevelSpec | undefined;
  for (let index = usable.length - 1; index >= 0; index -= 1) {
    const unit = usable[index]!;
    const node: CalendarLevelSpec = {
      label: unit.label.trim(),
      values: numberValueSpec(1, unit.max),
    };
    if (child) node.child = child;
    child = node;
  }
  return child ? { root: child } : null;
}

function timeConfigForDoc(doc: ArchiveDoc): ArchiveTimeConfig {
  if (doc.meta.time) return cloneTimeConfig(doc.meta.time);
  return {
    mode: isCalendarUnits(doc.meta.units) ? "calendar" : "radix",
    bce: false,
    start: null,
    end: null,
    hidden: [],
  };
}

function calendarDraftCustom(): CustomCalendarSpec | null {
  return calendarDraft?.time.mode === "custom" && calendarDraft.time.custom
    ? calendarDraft.time.custom
    : null;
}

function calendarDraftUnits(): TimeUnit[] {
  return (calendarDraft?.units ?? []).map((unit) => ({ ...unit, label: unit.label.trim() }));
}

function calendarTopText(): boolean {
  return calendarDraftCustom()?.root.values.kind === "text";
}

function calendarBceApplicable(): boolean {
  if (!calendarDraft) return false;
  if (calendarDraft.time.mode === "calendar") return true;
  return calendarDraft.time.mode === "custom" && !calendarTopText();
}

function calendarTopUnitLabel(): string {
  if (!calendarDraft) return "";
  const units = calendarDraftUnits();
  if (calendarDraft.time.mode === "calendar") {
    return units[0]?.label || "年";
  }
  if (calendarDraft.time.mode === "radix") {
    return units[0]?.label || "值";
  }
  const custom = calendarDraftCustom();
  if (!custom) return "值";
  return custom.root.label || "顶层";
}

function calendarTopValueLabel(): string {
  if (calendarTopText()) return "首/末值";
  return calendarTopUnitLabel();
}

function formatDraftStamp(
  units: readonly TimeUnit[],
  time: ArchiveTimeConfig,
  stamp: Stamp,
  separator = "",
): string {
  if (time.mode === "custom" && time.custom) {
    return customFormatStamp(stamp, time.custom, time, separator);
  }
  return formatStamp(stamp, units, separator, time.mode === "calendar" && Boolean(time.bce));
}

type CalendarTab = "basic" | "advanced" | "template";

function calendarTabForMode(mode: ArchiveTimeConfig["mode"]): CalendarTab {
  if (mode === "custom") return "advanced";
  if (mode === "calendar") return "template";
  return "basic";
}

function setCalendarTab(tab: CalendarTab): void {
  const draft = calendarDraft;
  if (!draft) return;
  if (tab === "basic") {
    draft.time.mode = "radix";
    draft.time.bce = false;
  } else if (tab === "advanced") {
    draft.time.mode = "custom";
    if (!draft.time.custom) {
      const converted = customFromUnits(draft.units);
      if (converted) draft.time.custom = converted;
    }
    if (draft.time.custom?.root.values.kind === "text") draft.time.bce = false;
  } else {
    draft.time.mode = "calendar";
  }
  renderCalendarDialog();
}

function openCalendarDialog(): void {
  const doc = state.doc;
  if (!doc) return;
  if (calendarSuspended && calendarDraft) {
    resumeCalendarSettings();
    return;
  }
  calendarNewArchive = false;
  restoreCalendarEditorBody();
  const time = timeConfigForDoc(doc);
  if (time.mode === "calendar" && !isCalendarUnits(doc.meta.units)) time.mode = "radix";
  if (time.mode === "custom" && !time.custom) {
    const converted = customFromUnits(doc.meta.units);
    if (converted) time.custom = converted;
  }
  const topText = time.mode === "custom" && time.custom?.root.values.kind === "text";
  const hiddenDrafts = (time.hidden ?? []).map((range) => ({
    fromText: formatDraftStamp(doc.meta.units, time, range.from, ""),
    toText: formatDraftStamp(doc.meta.units, time, range.to, ""),
  }));
  time.hidden = [];
  calendarDraft = {
    units: doc.meta.units.map((unit) => ({ ...unit })),
    time,
    endEnabled: !topText && time.end !== null && time.end !== undefined,
    hiddenDrafts,
  };
  calendarDialog.showModal();
  renderCalendarDialog();
}

function renderCalendarDialog(): void {
  renderCalendarTabs();
  renderCalendarHeader();
  renderCalendarBasicPanel();
  renderCalendarTemplatePanel();
  renderCalendarRules();
  updateCalendarErrors();
}

function renderCalendarTabs(): void {
  const draft = calendarDraft;
  if (!draft) return;
  const active = calendarTabForMode(draft.time.mode);
  calendarTabBasicEl.classList.toggle("is-active", active === "basic");
  calendarTabAdvancedEl.classList.toggle("is-active", active === "advanced");
  calendarTabTemplateEl.classList.toggle("is-active", active === "template");
  calendarTabBasicEl.setAttribute("aria-selected", String(active === "basic"));
  calendarTabAdvancedEl.setAttribute("aria-selected", String(active === "advanced"));
  calendarTabTemplateEl.setAttribute("aria-selected", String(active === "template"));
  calendarTabTemplateEl.disabled = false;
  calendarPanelBasicEl.hidden = active !== "basic";
  calendarPanelAdvancedEl.hidden = active !== "advanced";
  calendarPanelTemplateEl.hidden = active !== "template";
}

function customTopNote(time: ArchiveTimeConfig): string {
  const custom = time.mode === "custom" ? time.custom : undefined;
  if (!custom) return "";
  const values = custom.root.values;
  if (values.kind === "text") return "顶层文字不循环，起点固定在第一个顶层值。";
  if (values.max === null) return "顶层数字按绝对年份增长，没有循环相位。";
  return `顶层数字 ${values.min}~${values.max} 是循环相位，实际年份仍按绝对年份显示；特殊值填写相位。`;
}

function renderCalendarHeader(): void {
  const draft = calendarDraft;
  if (!draft) return;

  const topText = calendarTopText();
  const rangeApplicable = !topText;
  const bceApplicable = calendarBceApplicable();
  const basic = draft.time.mode === "radix";
  calendarBceEl.checked = bceApplicable && Boolean(draft.time.bce);
  calendarBceEl.disabled = !bceApplicable;

  calendarStartEl.disabled = !rangeApplicable;
  calendarStartEl.value =
    draft.time.start === null || draft.time.start === undefined ? "" : String(draft.time.start);
  calendarStartEl.placeholder = topText ? "固定" : "1";
  calendarStartLabelEl.textContent = `开始（${calendarTopValueLabel()}）`;
  calendarStartHintEl.textContent = topText
    ? "顶层文字不循环，起点固定"
    : "不填则默认从 1 开始";

  calendarEndEnabledEl.disabled = !rangeApplicable || basic;
  calendarEndEnabledEl.checked = rangeApplicable && draft.endEnabled;
  calendarEndEl.disabled = !rangeApplicable || basic || !draft.endEnabled;
  calendarEndEl.value =
    draft.time.end === null || draft.time.end === undefined ? "" : String(draft.time.end);
  calendarEndEl.placeholder = topText ? "固定/无限" : "留空 = 无限";
  calendarEndLabelEl.textContent = `结束（${calendarTopValueLabel()}）`;
  calendarRangeTitleEl.textContent = "结束时间与公元前";
  calendarRangeSectionEl.hidden = !rangeApplicable || basic;

  if (topText) {
    calendarRangeHintEl.textContent = "文字顶层不循环，终点固定在最后一条顶层路径。";
  } else if (draft.time.mode === "custom") {
    calendarRangeHintEl.textContent = "结束时间可选；开启公元前会使用跳 0 规则。";
  } else if (draft.time.mode === "calendar") {
    calendarRangeHintEl.textContent = "结束时间可选，整年包含在内；开启公元前会使用跳 0 规则。";
  } else {
    calendarRangeHintEl.textContent = "结束时间可选；留空表示无限。";
  }

  if (draft.time.mode === "custom" && draft.time.custom) {
    calendarAdvancedHintEl.textContent = `自定义历法：${customTopNote(draft.time)} 每一层都可以继续添加子层；特殊规则会覆盖下一层规则。`;
  } else {
    calendarAdvancedHintEl.textContent = draft.units.some((unit) => unit.label.trim().length > 0)
      ? "当前还没有进阶规则；切到进阶会用当前基础格式生成一份，可继续调整。"
      : "先在基础页添加时间单位；切到进阶时会自动带入，不需要重新录入。";
  }
}

function updateCalendarBasicUnitPreview(): void {
  const draft = calendarDraft;
  if (!draft) return;
  const usable = draft.units.filter((unit) => unit.label.trim().length > 0);
  const text = usable.map((unit) => `[${unit.max ?? "∞"}](${unit.label.trim()})`).join("−");
  const sample = usable.map((unit) => `1${unit.label.trim()}`).join(" ");
  calendarBasicUnitPreviewEl.textContent =
    usable.length > 0 ? `${text}　例如 ${sample}` : "至少需要一级时间单位";
}

function updateCalendarBasicHint(): void {
  const draft = calendarDraft;
  if (!draft) return;
  if (draft.units.length === 0) {
    calendarBasicHintEl.textContent = "还没有时间单位；点「＋ 更细一级」添加一级。也可以切到「模板」使用现实历法。";
    return;
  }
  const calendarUnits = isCalendarUnits(calendarDraftUnits());
  calendarBasicHintEl.textContent = calendarUnits
    ? "基础时间线只按固定单位上限进级；需要真实闰年/月长请切到「模板」，需要更多历法规则请切到「进阶」。开始时间不填则默认从 1 开始。"
    : "基础时间线只按这些单位的固定上限进级，不应用额外的历法规则；需要更多规则请切到「进阶」。开始时间不填则默认从 1 开始。";
}

function renderCalendarBasicUnitRows(): void {
  const draft = calendarDraft;
  if (!draft) return;
  calendarBasicUnitRowsEl.replaceChildren();

  draft.units.forEach((unit, index) => {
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
      unit.max = Number.isFinite(value) && value > 0 ? value : null;
      updateCalendarBasicUnitPreview();
      updateCalendarErrors();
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
      unit.label = label.value;
      updateCalendarBasicUnitPreview();
      updateCalendarBasicHint();
      renderCalendarHeader();
      updateCalendarErrors();
    });
    row.append(label);

    const bracketClose = document.createElement("span");
    bracketClose.className = "unit-row__br";
    bracketClose.textContent = ")";
    row.append(bracketClose);

    if (draft.units.length > 1) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "icon-btn";
      remove.title = "删掉这一级";
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        draft.units.splice(index, 1);
        renderCalendarDialog();
      });
      row.append(remove);
    }

    calendarBasicUnitRowsEl.append(row);
  });
}

function renderCalendarBasicPanel(): void {
  const draft = calendarDraft;
  if (!draft) return;
  renderCalendarBasicUnitRows();
  updateCalendarBasicUnitPreview();
  updateCalendarBasicHint();
}

function renderCalendarTemplatePanel(): void {
  const draft = calendarDraft;
  if (!draft) return;
  calendarTemplateListEl.replaceChildren();
  calendarTemplateHintEl.textContent = "";

  const card = document.createElement("button");
  card.type = "button";
  card.className = "calendar-template-card";
  if (draft.time.mode === "calendar") card.classList.add("is-active");
  const main = document.createElement("span");
  main.className = "calendar-template-card__main";
  const name = document.createElement("span");
  name.className = "calendar-template-card__name";
  name.textContent = "现实历法";
  const desc = document.createElement("span");
  desc.className = "calendar-template-card__desc";
  desc.textContent = "真实公历：400 年闰年规则，含世纪闰年；年、月、日会按真实月长。";
  main.append(name, desc);
  const mark = document.createElement("span");
  mark.className = "calendar-template-card__mark";
  mark.textContent = draft.time.mode === "calendar" ? "✓ 当前模板" : "选择";
  card.append(main, mark);
  card.addEventListener("click", () => setCalendarTab("template"));
  calendarTemplateListEl.append(card);
  calendarTemplateHintEl.textContent = isCalendarUnits(calendarDraftUnits())
    ? "目前只有这一个模板。模板只改变历法规则，时间单位仍来自基础格式。"
    : "当前基础格式不是年-月-日，现实历法暂时无法应用；请先在基础页签把时间格式改为年-月-日。";
}

function renderCalendarHidden(): void {
  const draft = calendarDraft;
  if (!draft) return;
  calendarHiddenListEl.replaceChildren();
  calendarAddHiddenEl.disabled = false;
  if (draft.hiddenDrafts.length === 0) {
    const note = document.createElement("p");
    note.className = "muted";
    note.textContent = "还没有省略区间。省略只压缩时间轴显示，不删除日期。";
    calendarHiddenListEl.append(note);
  }
  for (let index = 0; index < draft.hiddenDrafts.length; index += 1) {
    const range = draft.hiddenDrafts[index]!;
    const row = document.createElement("div");
    row.className = "calendar-hidden-row";
    const labelFrom = document.createElement("span");
    labelFrom.textContent = "省略";
    const from = document.createElement("input");
    from.className = "input";
    from.type = "text";
    from.value = range.fromText;
    from.placeholder = "开始时间";
    from.spellcheck = false;
    const labelTo = document.createElement("span");
    labelTo.textContent = "到";
    const to = document.createElement("input");
    to.className = "input";
    to.type = "text";
    to.value = range.toText;
    to.placeholder = "结束时间";
    to.spellcheck = false;
    from.addEventListener("input", () => {
      range.fromText = from.value;
      updateHiddenErrors();
    });
    to.addEventListener("input", () => {
      range.toText = to.value;
      updateHiddenErrors();
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "icon-btn";
    remove.textContent = "×";
    remove.title = "移除这个省略区间";
    remove.addEventListener("click", () => {
      draft.hiddenDrafts.splice(index, 1);
      renderCalendarHidden();
      updateHiddenErrors();
    });
    row.append(labelFrom, from, labelTo, to, remove);
    calendarHiddenListEl.append(row);
  }
}

function parseNumericInput(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) return NaN;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? Math.round(parsed) : NaN;
}

function levelTag(depth: number): string {
  return depth === 0 ? "顶层" : `第${depth + 1}层`;
}

function levelIndent(depth: number): string {
  return String(depth);
}

function addTextValueDefault(node: CalendarLevelSpec): string {
  return `${node.label || "值"}${(node.values.kind === "text" ? node.values.values.length : 0) + 1}`;
}

function renderTextValues(container: HTMLElement, node: CalendarLevelSpec): void {
  if (node.values.kind !== "text") return;
  const values = node.values.values;
  const list = document.createElement("div");
  list.className = "calendar-values calendar-values--tree";
  for (let index = 0; index < values.length; index += 1) {
    const row = document.createElement("div");
    row.className = "calendar-value-row";
    const input = document.createElement("input");
    input.className = "input";
    input.type = "text";
    input.value = values[index] ?? "";
    input.placeholder = addTextValueDefault(node);
    input.addEventListener("input", () => {
      values[index] = input.value;
      updateCalendarErrors();
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "calendar-small-btn";
    remove.textContent = "删除";
    remove.addEventListener("click", () => {
      values.splice(index, 1);
      renderCalendarDialog();
    });
    row.append(input, remove);
    list.append(row);
  }
  const add = document.createElement("button");
  add.type = "button";
  add.className = "calendar-small-btn";
  add.textContent = "＋ 文字值";
  add.addEventListener("click", () => {
    values.push(addTextValueDefault(node));
    renderCalendarDialog();
  });
  list.append(add);
  container.append(list);
}

function renderLevelRow(
  container: HTMLElement,
  node: CalendarLevelSpec,
  depth: number,
): void {
  const block = document.createElement("div");
  block.className = "calendar-level";
  block.style.setProperty("--cal-depth", levelIndent(depth));

  const row = document.createElement("div");
  row.className = "calendar-level-row";

  const tag = document.createElement("span");
  tag.className = "calendar-level__tag";
  tag.textContent = levelTag(depth);
  row.append(tag);

  const nameField = document.createElement("label");
  nameField.className = "calendar-level__field calendar-level__field--name";
  const nameLabel = document.createElement("span");
  nameLabel.className = "calendar-field__label";
  nameLabel.textContent = "单位名";
  const nameInput = document.createElement("input");
  nameInput.className = "input";
  nameInput.type = "text";
  nameInput.value = node.label;
  nameInput.placeholder = "单位名";
  nameInput.addEventListener("input", () => {
    node.label = nameInput.value;
    updateCalendarErrors();
  });
  nameInput.addEventListener("change", () => renderCalendarDialog());
  nameField.append(nameLabel, nameInput);
  row.append(nameField);

  if (node.values.kind === "number") {
    const minField = document.createElement("label");
    minField.className = "calendar-level__field calendar-level__field--number";
    const minLabel = document.createElement("span");
    minLabel.className = "calendar-field__label";
    minLabel.textContent = "最小";
    const minInput = document.createElement("input");
    minInput.className = "input";
    minInput.type = "number";
    minInput.step = "1";
    minInput.value = Number.isFinite(node.values.min) ? String(node.values.min) : "";
    minInput.addEventListener("input", () => {
      if (node.values.kind === "number") node.values.min = parseNumericInput(minInput.value);
      updateCalendarErrors();
    });
    minInput.addEventListener("change", () => renderCalendarDialog());
    minField.append(minLabel, minInput);
    row.append(minField);

    const maxField = document.createElement("label");
    maxField.className = "calendar-level__field calendar-level__field--number";
    const maxLabel = document.createElement("span");
    maxLabel.className = "calendar-field__label";
    maxLabel.textContent = "最大";
    const maxInput = document.createElement("input");
    maxInput.className = "input";
    maxInput.type = "number";
    maxInput.step = "1";
    maxInput.value = node.values.max === null ? "" : String(node.values.max);
    maxInput.placeholder = "∞";
    maxInput.addEventListener("input", () => {
      if (node.values.kind !== "number") return;
      node.values.max = maxInput.value.trim() === "" ? null : parseNumericInput(maxInput.value);
      updateCalendarErrors();
    });
    maxInput.addEventListener("change", () => renderCalendarDialog());
    maxField.append(maxLabel, maxInput);
    row.append(maxField);
  }

  const kindField = document.createElement("label");
  kindField.className = "calendar-level__field calendar-level__field--kind";
  const kindLabel = document.createElement("span");
  kindLabel.className = "calendar-field__label";
  kindLabel.textContent = "取值方式";
  const kindSelect = document.createElement("select");
  kindSelect.className = "input";
  const numberOption = document.createElement("option");
  numberOption.value = "number";
  numberOption.textContent = "数字范围";
  const textOption = document.createElement("option");
  textOption.value = "text";
  textOption.textContent = "文字列表";
  kindSelect.append(numberOption, textOption);
  kindSelect.value = node.values.kind;
  kindSelect.addEventListener("change", () => {
    if (kindSelect.value === "text") {
      node.values = textValueSpec(["值1", "值2"]);
    } else {
      node.values = numberValueSpec(1, depth === 0 ? 4 : 12);
    }
    node.specials = undefined;
    renderCalendarDialog();
  });
  kindField.append(kindLabel, kindSelect);
  row.append(kindField);

  block.append(row);
  renderTextValues(block, node);
  if (node.values.kind === "number" && node.values.max === null) {
    const hint = document.createElement("p");
    hint.className = "calendar-level__hint";
    hint.textContent =
      depth === 0
        ? "顶层上限留空 = 不循环、按绝对年份持续增长。"
        : "上限留空 = 这一层无限；无限层只能作为末层。";
    block.append(hint);
  } else if (depth === 0 && node.values.kind === "number") {
    const hint = document.createElement("p");
    hint.className = "calendar-level__hint";
    hint.textContent = "顶层数字的有限范围是循环相位；实际年份仍按绝对年份显示。";
    block.append(hint);
  }
  container.append(block);
}

function forEachNodeAtDepth(
  node: CalendarLevelSpec,
  depth: number,
  target: number,
  visit: (node: CalendarLevelSpec) => void,
): void {
  if (depth === target) {
    visit(node);
    return;
  }
  if (node.child) forEachNodeAtDepth(node.child, depth + 1, target, visit);
  for (const special of node.specials ?? []) {
    forEachNodeAtDepth(special.child, depth + 1, target, visit);
  }
}

function canAddChildAtDepth(root: CalendarLevelSpec, target: number): boolean {
  let allowed = true;
  forEachNodeAtDepth(root, 0, target, (node) => {
    if (node.child) allowed = false;
    // 顶层数字上限留空表示绝对年份可以无限增长，仍然可以有有限的月/日下级；
    // 只有非顶层无限层不能再挂子层（域校验也是这个规则）。
    if (target > 0 && node.values.kind === "number" && node.values.max === null) {
      allowed = false;
    }
  });
  return allowed;
}

function addChildLevelEverywhere(root: CalendarLevelSpec, target: number): void {
  const template: CalendarLevelSpec = { label: "级", values: numberValueSpec(1, 12) };
  forEachNodeAtDepth(root, 0, target, (node) => {
    if (!node.child) node.child = cloneCalendarNode(template);
  });
}

function removeLastLevelEverywhere(root: CalendarLevelSpec, target: number): void {
  forEachNodeAtDepth(root, 0, target - 1, (node) => {
    node.child = undefined;
    node.specials = undefined;
  });
}

function firstSpecialValue(node: CalendarLevelSpec): number {
  return node.values.kind === "text" ? 1 : node.values.min;
}

function specialValueLabel(node: CalendarLevelSpec, depth: number, value: number): string {
  if (node.values.kind === "text") return node.values.values[value - 1] ?? `?${value}`;
  if (depth === 0 && node.values.max !== null) return `相位 ${value}`;
  return `${value}${node.label}`;
}

function specialChoiceList(
  node: CalendarLevelSpec,
  depth: number,
): { value: number; label: string }[] | null {
  if (node.values.kind === "text") {
    return node.values.values.map((label, index) => ({
      value: index + 1,
      label,
    }));
  }
  if (node.values.max === null) return null;
  const count = node.values.max - node.values.min + 1;
  if (count > 40) return null;
  const choices: { value: number; label: string }[] = [];
  for (let value = node.values.min; value <= node.values.max; value += 1) {
    choices.push({ value, label: specialValueLabel(node, depth, value) });
  }
  return choices;
}

function specialValueHelp(node: CalendarLevelSpec, depth: number): string {
  if (node.values.kind === "text") return "选择要单独覆盖下级的文字值。";
  if (depth === 0 && node.values.max !== null) return "数字顶层循环时，这里填循环相位。";
  if (depth === 0) return "顶层不循环，这里填绝对年份。";
  return `选择要单独覆盖下级的${node.label}值。`;
}

function renderSpecialValues(
  container: HTMLElement,
  node: CalendarLevelSpec,
  entry: CalendarSpecialSpec,
  depth: number,
): void {
  const choices = specialChoiceList(node, depth);
  if (choices) {
    const checks = document.createElement("div");
    checks.className = "calendar-checks";
    for (const choice of choices) {
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = entry.values.includes(choice.value);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {
          if (!entry.values.includes(choice.value)) entry.values.push(choice.value);
          entry.values.sort((a, b) => a - b);
        } else {
          entry.values = entry.values.filter((value) => value !== choice.value);
        }
        updateCalendarErrors();
      });
      label.append(checkbox, document.createTextNode(choice.label));
      checks.append(label);
    }
    container.append(checks);
    return;
  }

  const list = document.createElement("div");
  list.className = "calendar-values";
  for (let index = 0; index < entry.values.length; index += 1) {
    const row = document.createElement("div");
    row.className = "calendar-value-row";
    const input = document.createElement("input");
    input.className = "input";
    input.type = "number";
    input.step = "1";
    input.value = Number.isFinite(entry.values[index]) ? String(entry.values[index]) : "";
    input.addEventListener("input", () => {
      entry.values[index] = parseNumericInput(input.value);
      updateCalendarErrors();
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "calendar-small-btn";
    remove.textContent = "删除";
    remove.addEventListener("click", () => {
      entry.values.splice(index, 1);
      renderCalendarDialog();
    });
    row.append(input, remove);
    list.append(row);
  }
  const add = document.createElement("button");
  add.type = "button";
  add.className = "calendar-small-btn";
  add.textContent = `＋ ${depth === 0 ? "年份值" : "值"}`;
  add.addEventListener("click", () => {
    entry.values.push(firstSpecialValue(node));
    renderCalendarDialog();
  });
  list.append(add);
  container.append(list);
}

function renderSpecialHeader(
  container: HTMLElement,
  node: CalendarLevelSpec,
  entry: CalendarSpecialSpec,
  index: number,
  depth: number,
): void {
  const head = document.createElement("div");
  head.className = "calendar-special-head";
  head.style.setProperty("--cal-depth", levelIndent(depth));

  const title = document.createElement("span");
  title.className = "calendar-special__title";
  title.textContent = `特殊${node.label || "规则"}`;

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "calendar-small-btn";
  remove.textContent = "删除这条";
  remove.addEventListener("click", () => {
    node.specials = (node.specials ?? []).filter((_, itemIndex) => itemIndex !== index);
    if (node.specials.length === 0) node.specials = undefined;
    renderCalendarDialog();
  });

  const help = document.createElement("p");
  help.className = "calendar-level__hint";
  help.textContent = specialValueHelp(node, depth);
  head.append(title, remove);
  container.append(head);
  container.append(help);
  renderSpecialValues(container, node, entry, depth);
}

function renderLeafActions(
  container: HTMLElement,
  custom: CustomCalendarSpec,
  depth: number,
): void {
  const actions = document.createElement("div");
  actions.className = "calendar-level-actions";
  actions.style.setProperty("--cal-depth", levelIndent(depth));
  const addChild = document.createElement("button");
  addChild.type = "button";
  addChild.className = "calendar-small-btn";
  addChild.textContent = "＋ 添加子层";
  const canAdd = canAddChildAtDepth(custom.root, depth);
  addChild.disabled = !canAdd;
  if (!canAdd) {
    addChild.title = "这一层已有子层，或非顶层的无限范围不能再添加子层";
  }
  addChild.addEventListener("click", () => {
    if (!canAddChildAtDepth(custom.root, depth)) return;
    addChildLevelEverywhere(custom.root, depth);
    renderCalendarDialog();
  });
  actions.append(addChild);
  if (depth > 0) {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "calendar-small-btn";
    remove.textContent = "删除末层";
    remove.title = "删除最后一层；依赖它的特殊规则也会被删掉";
    remove.addEventListener("click", async () => {
      const ok = await askConfirm(
        `删除最后一层（第${depth + 1}层）？依赖它的特殊规则也会一并删除。`,
        "删除",
      );
      if (!ok) return;
      removeLastLevelEverywhere(custom.root, depth);
      renderCalendarDialog();
    });
    actions.append(remove);
  }
  container.append(actions);
}

function renderSpecialActions(
  container: HTMLElement,
  custom: CustomCalendarSpec,
  node: CalendarLevelSpec,
  depth: number,
): void {
  if (!node.child) return;
  const actions = document.createElement("div");
  actions.className = "calendar-level-actions";
  actions.style.setProperty("--cal-depth", levelIndent(depth));
  const addSpecial = document.createElement("button");
  addSpecial.type = "button";
  addSpecial.className = "calendar-small-btn";
  addSpecial.textContent = `＋ 添加特殊${node.label || "规则"}规则`;
  addSpecial.addEventListener("click", () => {
    node.specials ??= [];
    node.specials.push({
      values: [firstSpecialValue(node)],
      child: cloneCalendarNode(node.child!),
    });
    renderCalendarDialog();
  });
  actions.append(addSpecial);
  container.append(actions);

  for (let index = 0; index < (node.specials ?? []).length; index += 1) {
    const entry = node.specials![index]!;
    renderSpecialHeader(container, node, entry, index, depth);
    renderChain(container, custom, entry.child, depth + 1);
  }
}

function renderChain(
  container: HTMLElement,
  custom: CustomCalendarSpec,
  node: CalendarLevelSpec,
  depth: number,
): void {
  renderLevelRow(container, node, depth);
  if (node.child) {
    renderChain(container, custom, node.child, depth + 1);
    renderSpecialActions(container, custom, node, depth);
  } else {
    renderLeafActions(container, custom, depth);
  }
}

function renderCalendarRules(): void {
  const custom = calendarDraftCustom();
  calendarRulesEl.replaceChildren();
  if (!custom) return;
  renderChain(calendarRulesEl, custom, custom.root, 0);
}

function parseNullableNumber(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? Math.round(parsed) : null;
}

interface CalendarTopBounds {
  start: number;
  end: number | null;
  bce: boolean;
  topText: boolean;
}

function calendarTopBounds(time: ArchiveTimeConfig): CalendarTopBounds {
  if (time.mode === "custom" && time.custom) {
    const custom = time.custom;
    if (custom.root.values.kind === "text") {
      return { start: 1, end: customEndTop(custom, time), bce: false, topText: true };
    }
    return {
      start: customStartTop(custom, time),
      end: customEndTop(custom, time),
      bce: Boolean(time.bce),
      topText: false,
    };
  }
  if (time.mode === "calendar") {
    return { start: time.start ?? 1, end: time.end ?? null, bce: Boolean(time.bce), topText: false };
  }
  return { start: time.start ?? 1, end: time.end ?? null, bce: false, topText: false };
}

function orderedTopValue(value: number, bounds: CalendarTopBounds): number {
  return bounds.bce ? yearOrdinal(value, true) : value;
}

function stampRangeContains(range: { from: Stamp; to: Stamp }, stamp: Stamp): boolean {
  return compareStamps(range.from, stamp) <= 0 && compareStamps(stamp, range.to) <= 0;
}

function hiddenContainsStamp(hidden: { from: Stamp; to: Stamp }[], stamp: Stamp): boolean {
  return hidden.some((range) => stampRangeContains(range, stamp));
}

function parseHiddenDrafts(
  time: ArchiveTimeConfig,
  errors: string[],
): { from: Stamp; to: Stamp }[] {
  const draft = calendarDraft;
  const doc = state.doc;
  if (!draft || draft.hiddenDrafts.length === 0) return [];
  let axis;
  try {
    axis = createAxis(calendarDraftUnits(), calendarNewArchive ? [] : doc ? keyframeStamps(doc) : [], { time });
  } catch {
    errors.push("当前历法规则还不能解析省略区间");
    return [];
  }
  const hidden: { from: Stamp; to: Stamp }[] = [];
  for (let index = 0; index < draft.hiddenDrafts.length; index += 1) {
    const hiddenDraft = draft.hiddenDrafts[index]!;
    if (!hiddenDraft.fromText.trim() || !hiddenDraft.toText.trim()) {
      errors.push(`省略区间 ${index + 1} 需要填写开始和结束时间`);
      continue;
    }
    const from = parseStampInput(hiddenDraft.fromText, axis);
    const to = parseStampInput(hiddenDraft.toText, axis);
    if (!from) errors.push(`省略区间 ${index + 1} 的开始时间无法识别`);
    if (!to) errors.push(`省略区间 ${index + 1} 的结束时间无法识别`);
    if (!from || !to) continue;
    if (compareStamps(from, to) > 0) {
      errors.push(`省略区间 ${index + 1} 的开始不能晚于结束`);
      continue;
    }
    hidden.push({ from, to });
  }
  return hidden;
}

function buildCalendarTimeConfig(): { time: ArchiveTimeConfig; errors: string[] } {
  const draft = calendarDraft;
  const errors: string[] = [];
  if (!draft) {
    return { time: { mode: "calendar", bce: false, start: null, end: null, hidden: [] }, errors };
  }
  const mode = draft.time.mode;
  const custom = mode === "custom" ? draft.time.custom : undefined;
  const topText = mode === "custom" && custom?.root.values.kind === "text";
  const bceApplicable =
    mode === "calendar" || (mode === "custom" && custom?.root.values.kind === "number");
  const bce = bceApplicable && Boolean(draft.time.bce);
  const rangeApplicable = !topText;
  const units = calendarDraftUnits();

  if (units.length === 0) errors.push("时间格式至少需要一级单位");
  if (units.some((unit) => unit.label.length === 0)) {
    errors.push("时间格式的每一级都需要填写单位名");
  }

  let start: number | null = null;
  let end: number | null = null;
  if (rangeApplicable) {
    start = draft.time.start ?? null;
    if (start !== null && !Number.isFinite(start)) errors.push("开始时间需要填写一个整数");
    if (start !== null && Number.isFinite(start)) {
      if (bce) {
        if (start === 0) errors.push("开启公元前后没有 0 年");
      } else if (start < 1) {
        errors.push("未开启公元前时，开始时间不能早于 1");
      }
    }
    if (mode !== "radix") {
      end = draft.endEnabled ? draft.time.end ?? null : null;
      if (draft.endEnabled && (end === null || !Number.isFinite(end))) {
        errors.push("结束时间需要填写一个整数");
      }
      if (end !== null && !Number.isFinite(end)) errors.push("结束时间需要填写一个整数");
      if (end !== null && Number.isFinite(end)) {
        if (bce) {
          if (end === 0) errors.push("开启公元前后没有 0 年");
        } else if (end < 1) {
          errors.push("未开启公元前时，结束时间不能早于 1");
        }
      }
      if (
        start !== null &&
        end !== null &&
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        orderedTopValue(end, { start: 1, end: null, bce, topText: false }) <
          orderedTopValue(start, { start: 1, end: null, bce, topText: false })
      ) {
        errors.push("结束时间不能早于开始时间");
      }
    }
  }

  if (mode === "calendar" && !isCalendarUnits(units)) {
    errors.push("当前时间格式不是公历，不能使用真实公历规则");
  }
  if (mode === "custom" && !custom) {
    errors.push("自定义历法缺少规则");
  }

  const time: ArchiveTimeConfig = {
    mode,
    bce,
    start,
    end,
    hidden: [],
  };
  if (mode === "custom" && custom) time.custom = custom;

  if (mode === "custom" && custom) {
    for (const error of validateCustomCalendar(custom, time)) errors.push(error);
  }

  if (errors.length === 0) {
    const hidden = parseHiddenDrafts(time, errors);
    if (errors.length === 0) {
      time.hidden = hidden;
      if (mode === "custom" && custom) {
        for (const error of validateCustomCalendar(custom, time)) errors.push(error);
      }
    }
  }

  return { time, errors: [...new Set(errors)] };
}

function calendarStampShapeIsValid(
  stamp: Stamp,
  time: ArchiveTimeConfig,
  units: readonly TimeUnit[],
): boolean {
  if (time.mode === "custom") {
    return Boolean(time.custom && customStampIsValid(stamp, time.custom, time));
  }
  if (time.mode === "radix") {
    return compareStamps(clampRadixStamp(stamp, units), stamp) === 0;
  }
  const bce = time.mode === "calendar" && Boolean(time.bce);
  return compareStamps(clampStamp(stamp, units, bce), stamp) === 0;
}

function calendarTimeIsValidForStamp(
  stamp: Stamp,
  time: ArchiveTimeConfig,
  units: readonly TimeUnit[],
): boolean {
  if (!calendarStampShapeIsValid(stamp, time, units)) return false;
  if (hiddenContainsStamp(time.hidden ?? [], stamp)) return false;
  const bounds = calendarTopBounds(time);
  if (bounds.topText) return true;
  const value = orderedTopValue(stamp[0] ?? 1, bounds);
  if (value < orderedTopValue(bounds.start, bounds)) return false;
  if (bounds.end !== null && value > orderedTopValue(bounds.end, bounds)) return false;
  return true;
}

function evaluateCalendarSettings(): { time: ArchiveTimeConfig; errors: string[] } {
  const built = buildCalendarTimeConfig();
  if (built.errors.length > 0) return built;
  const draft = calendarDraft;
  const doc = state.doc;
  if (!draft || !doc || calendarNewArchive) return built;
  const { time } = built;
  const errors: string[] = [];
  const stamps = [
    ...keyframeStamps(doc),
    ...state.drafts.map((entry) => entry.stamp),
  ];
  const seen = new Set<string>();
  let earlierThanStart = false;
  let laterThanEnd = false;
  let hiddenContent = false;
  let invalidShape = false;
  const bounds = calendarTopBounds(time);

  for (const stamp of stamps) {
    const stampKeyValue = stamp.join("-");
    if (seen.has(stampKeyValue)) continue;
    seen.add(stampKeyValue);

    if (!calendarStampShapeIsValid(stamp, time, calendarDraftUnits())) {
      invalidShape = true;
      continue;
    }
    if (hiddenContainsStamp(time.hidden ?? [], stamp)) hiddenContent = true;
    if (!bounds.topText) {
      const value = orderedTopValue(stamp[0] ?? 1, bounds);
      if (value < orderedTopValue(bounds.start, bounds)) earlierThanStart = true;
      if (bounds.end !== null && value > orderedTopValue(bounds.end, bounds)) laterThanEnd = true;
    }
  }

  let axis;
  try {
    axis = createAxis(calendarDraftUnits(), keyframeStamps(doc), { time });
  } catch {
    errors.push("无法按当前历法建立时间轴");
    return { time, errors };
  }
  const firstStamp = stampFromIndex(axis.minIndex, axis);
  for (let index = 0; index < (time.hidden ?? []).length; index += 1) {
    const range = time.hidden![index]!;
    if (stampRangeContains(range, firstStamp)) {
      errors.push(`省略区间 ${index + 1} 不能包含开始时间`);
    }
    if (axis.maxIndex !== null && axis.maxIndex !== undefined) {
      const lastStamp = stampFromIndex(axis.maxIndex, axis);
      if (stampRangeContains(range, lastStamp)) {
        errors.push(`省略区间 ${index + 1} 不能包含结束时间`);
      }
    }
  }

  if (invalidShape) {
    errors.push(
      time.mode === "custom"
        ? "已有内容不符合新的历法规则（可能是文字值/月日范围/层级数量变化）"
        : "已有内容不符合新的时间格式或公元前设置",
    );
  }
  if (earlierThanStart) errors.push("已有内容早于新的开始时间");
  if (laterThanEnd) errors.push("已有内容晚于新的结束时间");
  if (hiddenContent) errors.push("省略区间内存在关键帧或未保存草稿");
  return { time, errors: [...new Set(errors)] };
}

function updateCalendarErrors(): void {
  const { errors } = evaluateCalendarSettings();
  if (
    calendarNewArchive &&
    !calendarNewArchiveAttempted &&
    calendarDraft &&
    calendarDraft.units.length === 0
  ) {
    calendarErrorsEl.textContent = errors
      .filter((error) => error !== "时间格式至少需要一级单位")
      .join("\n");
    return;
  }
  calendarErrorsEl.textContent = errors.join("\n");
}

function applyTimeSettings(
  time: ArchiveTimeConfig,
  units: TimeUnit[],
  toastMessage: string,
  deleteStamps: readonly Stamp[] = [],
): void {
  const doc = state.doc;
  if (!doc) return;
  const deleteKeys = new Set(deleteStamps.map(stampKey));
  const baseDoc =
    deleteKeys.size > 0 ? deleteRevisionsAtStamps(doc, deleteStamps) : doc;
  if (deleteKeys.size > 0) {
    const existingEntries = new Set(baseDoc.entries.map((entry) => entry.id));
    state.drafts = state.drafts.filter(
      (draft) =>
        !deleteKeys.has(stampKey(draft.stamp)) &&
        (draft.entryId === null || existingEntries.has(draft.entryId)),
    );
    state.entryJump = null;
    state.entryMenu = null;
    state.entryPicker = null;
    clearMapSelection();
    clearMapUndoHistory();
  }
  const newDoc: ArchiveDoc = {
    ...baseDoc,
    meta: { ...baseDoc.meta, units, time },
  };
  const axis = createAxis(newDoc.meta.units, keyframeStamps(newDoc), { time });
  let cursor = state.cursor;
  if (!calendarTimeIsValidForStamp(cursor, time, newDoc.meta.units)) {
    cursor = stampFromDisplayIndex(axis.displayMinIndex ?? axis.minIndex, axis);
  } else {
    const semantic = linearIndex(cursor, axis);
    if (isHiddenSemanticIndex(semantic, axis)) {
      cursor = stampFromDisplayIndex(axis.displayMinIndex ?? axis.minIndex, axis);
    }
  }

  const nextPanes = state.panes.map((pane) => {
    if (!pane.frozen || !pane.frozenCursor) return pane;
    if (calendarTimeIsValidForStamp(pane.frozenCursor, time, newDoc.meta.units)) return pane;
    return { ...pane, frozenCursor: [...cursor] };
  });

  state.doc = newDoc;
  state.cursor = cursor;
  state.panes = nextPanes;
  persist();
  renderArchive();
  timeline.goTo(state.cursor);
  showToast(toastMessage);
}

function calendarRemovableErrors(time: ArchiveTimeConfig): Set<string> {
  return new Set([
    time.mode === "custom"
      ? "已有内容不符合新的历法规则（可能是文字值/月日范围/层级数量变化）"
      : "已有内容不符合新的时间格式或公元前设置",
    "已有内容早于新的开始时间",
    "已有内容晚于新的结束时间",
  ]);
}

function calendarContentDeletionPlan(
  time: ArchiveTimeConfig,
  units: readonly TimeUnit[],
): CalendarDeletionPlan {
  const doc = state.doc;
  if (!doc) return { items: [], revisionCount: 0, draftCount: 0 };
  const stamps = new Map<string, Stamp>();
  const revisionCounts = new Map<string, number>();
  const draftCounts = new Map<string, number>();
  for (const entry of doc.entries) {
    for (const revision of entry.revisions) {
      const key = stampKey(revision.stamp);
      stamps.set(key, revision.stamp);
      revisionCounts.set(key, (revisionCounts.get(key) ?? 0) + 1);
    }
  }
  for (const draft of state.drafts) {
    const key = stampKey(draft.stamp);
    stamps.set(key, draft.stamp);
    draftCounts.set(key, (draftCounts.get(key) ?? 0) + 1);
  }

  const bounds = calendarTopBounds(time);
  const items: CalendarDeletionItem[] = [];
  let revisionCount = 0;
  let draftCount = 0;
  for (const [key, stamp] of stamps) {
    const reasons: string[] = [];
    if (!calendarStampShapeIsValid(stamp, time, units)) {
      reasons.push(time.mode === "custom" ? "不符合新历法规则" : "不符合新时间格式");
    } else if (!bounds.topText) {
      const value = orderedTopValue(stamp[0] ?? 1, bounds);
      if (value < orderedTopValue(bounds.start, bounds)) reasons.push("早于新开始时间");
      if (bounds.end !== null && value > orderedTopValue(bounds.end, bounds)) {
        reasons.push("晚于新结束时间");
      }
    }
    if (reasons.length === 0) continue;
    const itemDrafts = draftCounts.get(key) ?? 0;
    items.push({
      stamp,
      text: formatDocStamp(doc, stamp, " "),
      reasons,
      hasDraft: itemDrafts > 0,
    });
    revisionCount += revisionCounts.get(key) ?? 0;
    draftCount += itemDrafts;
  }
  items.sort((left, right) => compareStamps(left.stamp, right.stamp));
  return { items, revisionCount, draftCount };
}

function renderCalendarDeletionDialog(plan: CalendarDeletionPlan): void {
  calendarDeleteTextEl.textContent =
    "以下时间点在调整后无法保留。继续会删除这些时间点上的已保存版本和未保存草稿；点击任一时间点可以先跳过去查看。";
  const parts = [`共 ${plan.items.length} 个时间点`];
  if (plan.revisionCount > 0) parts.push(`${plan.revisionCount} 条已保存版本`);
  if (plan.draftCount > 0) parts.push(`${plan.draftCount} 条未保存草稿`);
  calendarDeleteSummaryEl.textContent = parts.join(" · ");
  calendarDeleteListEl.replaceChildren();
  plan.items.forEach((item, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "calendar-delete-row";
    row.title = item.reasons.join(" · ");

    const time = document.createElement("span");
    time.className = "calendar-delete-row__time";
    time.textContent = item.text;

    const reason = document.createElement("span");
    reason.className = "calendar-delete-row__reason";
    reason.textContent = [
      ...item.reasons,
      ...(item.hasDraft ? ["含草稿"] : []),
    ].join(" · ");

    const go = document.createElement("span");
    go.className = "calendar-delete-row__go";
    go.textContent = "查看 ›";

    row.append(time, reason, go);
    row.addEventListener("click", () => suspendCalendarToInspect(index));
    calendarDeleteListEl.append(row);
  });
}

function openCalendarDeletionDialog(plan: CalendarDeletionPlan): void {
  calendarDeletePlan = plan;
  renderCalendarDeletionDialog(plan);
  calendarDeleteDialog.showModal();
  calendarDeleteListEl
    .querySelector<HTMLButtonElement>(".calendar-delete-row")
    ?.focus({ preventScroll: true });
}

function maybeOpenCalendarDeletionPrompt(): boolean {
  if (!calendarDraft || calendarNewArchive || !state.doc) return false;
  const built = buildCalendarTimeConfig();
  if (built.errors.length > 0) return false;
  const evaluated = evaluateCalendarSettings();
  if (evaluated.errors.length === 0) return false;
  const plan = calendarContentDeletionPlan(evaluated.time, calendarDraftUnits());
  if (plan.items.length === 0) return false;
  const removable = calendarRemovableErrors(evaluated.time);
  if (evaluated.errors.some((error) => !removable.has(error))) return false;
  openCalendarDeletionDialog(plan);
  return true;
}

function applyCalendarSettings(): void {
  const draft = calendarDraft;
  if (!draft) return;
  if (maybeOpenCalendarDeletionPrompt()) return;
  const { time, errors } = evaluateCalendarSettings();
  if (errors.length > 0) {
    calendarErrorsEl.textContent = errors.join("\n");
    return;
  }
  applyTimeSettings(time, calendarDraftUnits(), "历法设置已更新");
  calendarDraft = null;
  calendarDialog.close();
}

function jumpToCalendarDeletion(index: number): void {
  const plan = calendarDeletePlan;
  if (!plan || plan.items.length === 0) return;
  const clamped = Math.max(0, Math.min(plan.items.length - 1, index));
  calendarResumeIndex = clamped;
  const item = plan.items[clamped]!;
  state.cursor = [...item.stamp];
  timeline.goToExact(item.stamp);
  renderView();
  updateCalendarResume();
}

function updateCalendarResume(): void {
  const plan = calendarDeletePlan;
  if (!plan || plan.items.length === 0) {
    calendarResumeEl.hidden = true;
    return;
  }
  const index = Math.max(0, Math.min(plan.items.length - 1, calendarResumeIndex));
  calendarResumeIndex = index;
  const item = plan.items[index]!;
  calendarResumeTextEl.textContent = `待删除时间 ${index + 1}/${plan.items.length}：${item.text}`;
  calendarResumeEl.title = item.reasons.join(" · ");
  calendarResumePrevBtn.disabled = index <= 0;
  calendarResumeNextBtn.disabled = index >= plan.items.length - 1;
  calendarResumeEl.hidden = false;
}

function suspendCalendarToInspect(index: number): void {
  if (!calendarDeletePlan) return;
  calendarSuspended = true;
  calendarDeleteDialog.close();
  calendarDialog.close();
  jumpToCalendarDeletion(index);
}

function resumeCalendarSettings(): void {
  if (!calendarDraft || !state.doc) return;
  calendarSuspended = false;
  calendarResumeEl.hidden = true;
  calendarDeletePlan = null;
  restoreCalendarEditorBody();
  calendarDialog.showModal();
  renderCalendarDialog();
  maybeOpenCalendarDeletionPrompt();
}

function clearSuspendedCalendarEdit(): void {
  if (!calendarSuspended) return;
  calendarSuspended = false;
  calendarDeletePlan = null;
  calendarResumeEl.hidden = true;
  calendarDraft = null;
}

async function discardSuspendedCalendarEdit(): Promise<void> {
  if (!calendarSuspended) return;
  const ok = await askConfirm(
    "放弃这次历法调整？当前未应用的历法设置会丢失。",
    "放弃调整",
  );
  if (!ok) return;
  calendarSuspended = false;
  calendarDeletePlan = null;
  calendarResumeEl.hidden = true;
  calendarDraft = null;
}

function confirmCalendarDeletion(): void {
  if (!calendarDraft || !state.doc) return;
  const built = buildCalendarTimeConfig();
  if (built.errors.length > 0) {
    calendarDeleteDialog.close();
    calendarErrorsEl.textContent = built.errors.join("\n");
    return;
  }
  const plan = calendarDeletePlan ?? calendarContentDeletionPlan(built.time, calendarDraftUnits());
  const stamps = plan.items.map((item) => item.stamp);
  const message =
    stamps.length > 0
      ? `历法设置已更新，已删除 ${stamps.length} 个时间点`
      : "历法设置已更新";
  applyTimeSettings(built.time, calendarDraftUnits(), message, stamps);
  calendarDeletePlan = null;
  calendarDraft = null;
  calendarDeleteDialog.close();
  calendarDialog.close();
  calendarResumeEl.hidden = true;
  calendarSuspended = false;
}

function openHiddenDialog(): void {
  const doc = state.doc;
  if (!doc) return;
  if (calendarSuspended) {
    showToast("请先返回历法设置或放弃当前调整");
    return;
  }
  calendarNewArchive = false;
  const time = timeConfigForDoc(doc);
  const hiddenDrafts = (time.hidden ?? []).map((range) => ({
    fromText: formatDraftStamp(doc.meta.units, time, range.from, ""),
    toText: formatDraftStamp(doc.meta.units, time, range.to, ""),
  }));
  time.hidden = [];
  calendarDraft = {
    units: doc.meta.units.map((unit) => ({ ...unit })),
    time,
    endEnabled: time.end !== null && time.end !== undefined,
    hiddenDrafts,
  };
  hiddenDialog.showModal();
  renderHiddenDialog();
}

function renderHiddenDialog(): void {
  renderCalendarHidden();
  updateHiddenErrors();
}

function updateHiddenErrors(): void {
  if (!calendarDraft) return;
  const { errors } = evaluateCalendarSettings();
  hiddenErrorsEl.textContent = errors.join("\n");
}

function applyHiddenSettings(): void {
  const { time, errors } = evaluateCalendarSettings();
  if (errors.length > 0) {
    hiddenErrorsEl.textContent = errors.join("\n");
    return;
  }
  applyTimeSettings(time, calendarDraftUnits(), "省略时间段已更新");
  calendarDraft = null;
  hiddenDialog.close();
}

const JUMP_WHEEL_ROW = 32;
const JUMP_WHEEL_WINDOW = 90;

interface JumpWheelItem {
  value: number;
  text: string;
}

interface JumpWheelColumn {
  label: string;
  items: JumpWheelItem[];
  selected: number;
  min: number;
  max: number | null;
  windowed: boolean;
}

let jumpStamp: Stamp | null = null;
let jumpColumns: JumpWheelColumn[] = [];
let jumpColumnEls: (HTMLElement | undefined)[] = [];
let jumpRefreshTimer: number | null = null;
let jumpRefreshStart: number | null = null;
const jumpRecenterTimers = new Map<number, number>();
const jumpDraggingColumns = new Set<number>();

function jumpDims(time: ArchiveTimeConfig, units: readonly TimeUnit[]): number {
  if (time.mode === "custom" && time.custom) return customDepthOf(time.custom);
  return units.length;
}

function jumpCustomChild(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  value: number,
  depth: number,
  bce: boolean,
): CalendarLevelSpec | undefined {
  let key = value;
  if (depth === 0) {
    const root = spec.root;
    if (root.values.kind === "number" && root.values.max !== null) {
      key = cyclePhaseForYear(spec, value, bce);
    }
  }
  const special = node.specials?.find((entry) => entry.values.includes(key));
  return special?.child ?? node.child;
}

function jumpCustomNode(
  spec: CustomCalendarSpec,
  prefix: readonly number[],
  depth: number,
  bce: boolean,
): CalendarLevelSpec | null {
  let node = spec.root;
  for (let index = 0; index < depth; index += 1) {
    const value = prefix[index];
    if (typeof value !== "number") return null;
    const next = jumpCustomChild(spec, node, value, index, bce);
    if (!next) return null;
    node = next;
  }
  return node;
}

function jumpRangeItems(min: number, max: number): JumpWheelItem[] {
  const items: JumpWheelItem[] = [];
  for (let value = min; value <= max; value += 1) items.push({ value, text: String(value) });
  return items;
}

function jumpNumericItems(
  min: number,
  max: number | null,
  current: number,
  bce: boolean,
): { items: JumpWheelItem[]; windowed: boolean } {
  let low = min;
  let high: number | null = max;
  if (max !== null && max - min + 1 <= JUMP_WHEEL_WINDOW * 2 + 1) {
    low = min;
    high = max;
  } else {
    const center = Math.min(max ?? Number.POSITIVE_INFINITY, Math.max(min, current));
    low = Math.max(min, center - JUMP_WHEEL_WINDOW);
    high = max === null ? center + JUMP_WHEEL_WINDOW : Math.min(max, center + JUMP_WHEEL_WINDOW);
    if (high - low < JUMP_WHEEL_WINDOW * 2) {
      if (low === min) high = Math.min(max ?? low + JUMP_WHEEL_WINDOW * 2, low + JUMP_WHEEL_WINDOW * 2);
      else if (max !== null && high === max) low = Math.max(min, high - JUMP_WHEEL_WINDOW * 2);
    }
  }
  const items: JumpWheelItem[] = [];
  for (let value = low; value <= (high ?? low); value += 1) {
    if (bce && value === 0) continue;
    items.push({ value, text: String(value) });
  }
  return {
    items,
    windowed: max === null || max - min + 1 > JUMP_WHEEL_WINDOW * 2 + 1,
  };
}

function jumpColumnFor(
  dim: number,
  prefix: readonly number[],
  current: number,
  time: ArchiveTimeConfig,
  units: readonly TimeUnit[],
): JumpWheelColumn | null {
  let label = `第${dim + 1}级`;
  let items: JumpWheelItem[] = [];
  let min = 1;
  let max: number | null = null;
  let windowed = false;
  let bce = false;

  if (time.mode === "custom" && time.custom) {
    bce = Boolean(time.bce) && time.custom.root.values.kind !== "text";
    const node = jumpCustomNode(time.custom, prefix, dim, bce);
    if (!node) return null;
    label = node.label || label;
    if (node.values.kind === "text") {
      if (dim === 0) {
        const bounds = calendarTopBounds(time);
        const from = Math.max(1, bounds.start);
        const to = Math.min(node.values.values.length, bounds.end ?? node.values.values.length);
        for (let index = from; index <= to; index += 1) {
          items.push({ value: index, text: node.values.values[index - 1] ?? `?${index}` });
        }
        min = from;
        max = to;
      } else {
        items = node.values.values.map((text, index) => ({ value: index + 1, text }));
        min = 1;
        max = node.values.values.length;
      }
    } else if (dim === 0) {
      const bounds = calendarTopBounds(time);
      const range = jumpNumericItems(bounds.start, bounds.end, current, bounds.bce);
      items = range.items;
      windowed = range.windowed;
      min = bounds.start;
      max = bounds.end;
      bce = bounds.bce;
    } else {
      const range = jumpNumericItems(node.values.min, node.values.max, current, false);
      items = range.items;
      windowed = range.windowed;
      min = node.values.min;
      max = node.values.max;
    }
  } else if (time.mode === "calendar") {
    label = units[dim]?.label || label;
    const bounds = calendarTopBounds(time);
    bce = bounds.bce;
    if (dim === 0) {
      const range = jumpNumericItems(bounds.start, bounds.end, current, bounds.bce);
      items = range.items;
      windowed = range.windowed;
      min = bounds.start;
      max = bounds.end;
    } else if (dim === 1) {
      items = jumpRangeItems(1, 12);
      max = 12;
    } else if (dim === 2) {
      const year = prefix[0] ?? 1;
      const month = prefix[1] ?? 1;
      const maxDay = daysInMonth(year, month, bounds.bce);
      items = jumpRangeItems(1, maxDay);
      max = maxDay;
    } else if (dim === 3) {
      items = jumpRangeItems(1, 24);
      max = 24;
    } else if (dim === 4 || dim === 5) {
      items = jumpRangeItems(1, 60);
      max = 60;
    } else {
      return null;
    }
  } else {
    const unit = units[dim];
    if (!unit) return null;
    label = unit.label || label;
    if (dim === 0) {
      const bounds = calendarTopBounds(time);
      const start = Math.max(1, bounds.start);
      const topMax =
        bounds.end === null
          ? unit.max
          : unit.max === null
            ? bounds.end
            : Math.min(unit.max, bounds.end);
      const range = jumpNumericItems(start, topMax, current, false);
      items = range.items;
      windowed = range.windowed;
      min = start;
      max = topMax;
    } else {
      const range = jumpNumericItems(1, unit.max, current, false);
      items = range.items;
      windowed = range.windowed;
      min = 1;
      max = unit.max;
    }
  }

  if (items.length === 0) return null;
  let selected = items.findIndex((item) => item.value === current);
  if (selected < 0) {
    let best = Number.POSITIVE_INFINITY;
    selected = 0;
    items.forEach((item, index) => {
      const distance = Math.abs(item.value - current);
      if (distance < best) {
        best = distance;
        selected = index;
      }
    });
  }
  return { label, items, selected, min, max, windowed };
}

function jumpColumnIndex(scroller: HTMLElement, count: number): number {
  return Math.max(0, Math.min(count - 1, Math.round(scroller.scrollTop / JUMP_WHEEL_ROW)));
}

function snapJumpScroller(scroller: HTMLElement, count: number): void {
  scroller.scrollTo({
    top: jumpColumnIndex(scroller, count) * JUMP_WHEEL_ROW,
    behavior: "smooth",
  });
}

function markJumpSelection(scroller: HTMLElement, column: JumpWheelColumn): void {
  const items = scroller.querySelectorAll<HTMLElement>(".jump-wheel__item");
  items.forEach((item, index) => {
    const selected = index === column.selected;
    item.classList.toggle("is-selected", selected);
    item.setAttribute("aria-selected", String(selected));
  });
}

function mountJumpColumn(dim: number, column: JumpWheelColumn): void {
  const group = document.createElement("div");
  group.className = "jump-wheel-group";
  const wheel = document.createElement("div");
  wheel.className = "jump-wheel";
  const scroller = document.createElement("div");
  scroller.className = "jump-wheel__scroller";
  scroller.tabIndex = 0;
  scroller.setAttribute("role", "listbox");
  scroller.setAttribute("aria-label", column.label);

  const padTop = document.createElement("div");
  padTop.className = "jump-wheel__pad";
  scroller.append(padTop);
  column.items.forEach((item, index) => {
    const row = document.createElement("div");
    row.className = "jump-wheel__item";
    row.setAttribute("role", "option");
    row.dataset.index = String(index);
    row.textContent = item.text;
    scroller.append(row);
  });
  const padBottom = document.createElement("div");
  padBottom.className = "jump-wheel__pad";
  scroller.append(padBottom);

  const band = document.createElement("div");
  band.className = "jump-wheel__band";
  const unit = document.createElement("span");
  unit.className = "jump-wheel__unit";
  unit.textContent = column.label;
  wheel.append(scroller, band);
  group.append(wheel, unit);

  const previous = jumpColumnEls[dim];
  if (previous) previous.replaceWith(group);
  else jumpWheelsEl.append(group);
  jumpColumnEls[dim] = group;

  scroller.scrollTop = column.selected * JUMP_WHEEL_ROW;
  markJumpSelection(scroller, column);

  let drag: { pointerId: number; startY: number; startTop: number; moved: boolean } | null = null;
  let suppressClick = false;

  scroller.addEventListener("scroll", () => {
    const index = jumpColumnIndex(scroller, column.items.length);
    if (index === column.selected) return;
    column.selected = index;
    markJumpSelection(scroller, column);
    jumpStamp![dim] = column.items[index]!.value;
    jumpErrorEl.hidden = true;
    jumpErrorEl.textContent = "";
    scheduleJumpRefresh(dim + 1);
    if (column.windowed) scheduleJumpRecenter(dim);
  });

  scroller.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    drag = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startTop: scroller.scrollTop,
      moved: false,
    };
    jumpDraggingColumns.add(dim);
    scroller.classList.add("is-dragging");
    scroller.setPointerCapture(event.pointerId);
    scroller.focus({ preventScroll: true });
    event.preventDefault();
  });

  scroller.addEventListener("pointermove", (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const delta = event.clientY - drag.startY;
    if (Math.abs(delta) > 3) drag.moved = true;
    scroller.scrollTop = drag.startTop - delta;
    event.preventDefault();
  });

  const finishDrag = (event: PointerEvent): void => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const moved = drag.moved;
    drag = null;
    suppressClick = moved;
    jumpDraggingColumns.delete(dim);
    scroller.classList.remove("is-dragging");
    snapJumpScroller(scroller, column.items.length);
    if (column.windowed) scheduleJumpRecenter(dim);
  };
  scroller.addEventListener("pointerup", finishDrag);
  scroller.addEventListener("pointercancel", finishDrag);

  scroller.addEventListener("click", (event) => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    const target = (event.target as HTMLElement).closest<HTMLElement>(".jump-wheel__item");
    if (!target) return;
    const index = Number(target.dataset.index);
    if (!Number.isFinite(index)) return;
    scroller.scrollTo({ top: index * JUMP_WHEEL_ROW, behavior: "smooth" });
  });

  scroller.addEventListener("keydown", (event) => {
    let delta = 0;
    if (event.key === "ArrowUp") delta = -1;
    else if (event.key === "ArrowDown") delta = 1;
    else if (event.key === "PageUp") delta = -5;
    else if (event.key === "PageDown") delta = 5;
    else if (event.key === "Home") {
      event.preventDefault();
      scroller.scrollTo({ top: 0, behavior: "smooth" });
      return;
    } else if (event.key === "End") {
      event.preventDefault();
      scroller.scrollTo({
        top: (column.items.length - 1) * JUMP_WHEEL_ROW,
        behavior: "smooth",
      });
      return;
    } else {
      return;
    }
    event.preventDefault();
    const index = jumpColumnIndex(scroller, column.items.length);
    const next = Math.max(0, Math.min(column.items.length - 1, index + delta));
    scroller.scrollTo({ top: next * JUMP_WHEEL_ROW, behavior: "smooth" });
  });
}

function mountJumpWheels(): void {
  const doc = state.doc;
  if (!doc || !jumpStamp) return;
  const time = timeConfigForDoc(doc);
  const units = doc.meta.units;
  const dims = jumpDims(time, units);
  jumpWheelsEl.replaceChildren();
  jumpColumns = [];
  jumpColumnEls = [];
  for (let dim = 0; dim < dims; dim += 1) {
    const column = jumpColumnFor(dim, jumpStamp.slice(0, dim), jumpStamp[dim] ?? 1, time, units);
    if (!column) break;
    jumpStamp[dim] = column.items[column.selected]!.value;
    jumpColumns.push(column);
    mountJumpColumn(dim, column);
  }
  const first = jumpWheelsEl.querySelector<HTMLElement>(".jump-wheel__scroller");
  first?.focus({ preventScroll: true });
}

function refreshJumpColumnsFrom(startDim: number): void {
  const doc = state.doc;
  if (!doc || !jumpStamp) return;
  const time = timeConfigForDoc(doc);
  const units = doc.meta.units;
  const dims = jumpDims(time, units);
  for (let dim = Math.max(0, startDim); dim < dims; dim += 1) {
    const column = jumpColumnFor(dim, jumpStamp.slice(0, dim), jumpStamp[dim] ?? 1, time, units);
    if (!column) break;
    jumpColumns[dim] = column;
    jumpStamp[dim] = column.items[column.selected]!.value;
    mountJumpColumn(dim, column);
  }
}

function scheduleJumpRefresh(startDim: number): void {
  if (startDim >= jumpColumns.length) return;
  jumpRefreshStart = jumpRefreshStart === null ? startDim : Math.min(jumpRefreshStart, startDim);
  if (jumpRefreshTimer !== null) window.clearTimeout(jumpRefreshTimer);
  jumpRefreshTimer = window.setTimeout(() => {
    jumpRefreshTimer = null;
    const start = jumpRefreshStart;
    jumpRefreshStart = null;
    if (start !== null) refreshJumpColumnsFrom(start);
  }, 50);
}

function scheduleJumpRecenter(dim: number): void {
  const previous = jumpRecenterTimers.get(dim);
  if (previous !== undefined) window.clearTimeout(previous);
  const timer = window.setTimeout(() => {
    jumpRecenterTimers.delete(dim);
    if (jumpDraggingColumns.has(dim)) return;
    const doc = state.doc;
    const column = jumpColumns[dim];
    if (!doc || !jumpStamp || !column?.windowed) return;
    if (column.selected > 2 && column.selected < column.items.length - 3) return;
    const current = jumpStamp[dim] ?? column.items[column.selected]?.value ?? column.min;
    const atLow = column.selected <= 2 && current > column.min;
    const atHigh =
      column.selected >= column.items.length - 3 && (column.max === null || current < column.max);
    if (!atLow && !atHigh) return;
    const time = timeConfigForDoc(doc);
    const rebuilt = jumpColumnFor(dim, jumpStamp.slice(0, dim), current, time, doc.meta.units);
    if (!rebuilt) return;
    jumpColumns[dim] = rebuilt;
    jumpStamp[dim] = rebuilt.items[rebuilt.selected]!.value;
    mountJumpColumn(dim, rebuilt);
  }, 180);
  jumpRecenterTimers.set(dim, timer);
}

function normalizeJumpStampForSubmit(): Stamp | null {
  const doc = state.doc;
  if (!doc || !jumpStamp) return null;
  const time = timeConfigForDoc(doc);
  const units = doc.meta.units;
  const dims = jumpDims(time, units);
  const next = jumpStamp.slice(0, dims);
  for (let dim = 0; dim < dims; dim += 1) {
    const column = jumpColumnFor(dim, next.slice(0, dim), next[dim] ?? 1, time, units);
    if (!column) return null;
    next[dim] = column.items[column.selected]!.value;
  }
  return next;
}

function openJumpDialog(): void {
  const doc = state.doc;
  if (!doc) return;
  const time = timeConfigForDoc(doc);
  const dims = jumpDims(time, doc.meta.units);
  jumpStamp = [...state.cursor];
  if (jumpStamp.length !== dims) {
    jumpStamp = Array.from({ length: dims }, (_, index) => jumpStamp?.[index] ?? 1);
  }
  jumpErrorEl.hidden = true;
  jumpErrorEl.textContent = "";
  jumpHintEl.textContent = "上下拖动数字轮盘选择时间；松手后会自动对齐。";
  for (const timer of jumpRecenterTimers.values()) window.clearTimeout(timer);
  jumpRecenterTimers.clear();
  jumpDraggingColumns.clear();
  if (jumpRefreshTimer !== null) window.clearTimeout(jumpRefreshTimer);
  jumpRefreshTimer = null;
  jumpRefreshStart = null;
  jumpDialog.showModal();
  mountJumpWheels();
}

function submitJumpDialog(): void {
  const doc = state.doc;
  if (!doc) return;
  const stamp = normalizeJumpStampForSubmit();
  if (!stamp) {
    jumpErrorEl.textContent = "当前时间格式还不能生成可用的时间轮盘。";
    jumpErrorEl.hidden = false;
    return;
  }
  const time = timeConfigForDoc(doc);
  const axis = createAxis(doc.meta.units, keyframeStamps(doc), { time });
  if (time.mode === "custom" && time.custom) {
    if (!customStampIsValid(stamp, time.custom, time)) {
      jumpErrorEl.textContent = "这个时间不符合当前历法。";
      jumpErrorEl.hidden = false;
      return;
    }
  }
  const semantic = linearIndex(stamp, axis);
  if (
    semantic < axis.minIndex ||
    (axis.maxIndex !== undefined && axis.maxIndex !== null && semantic > axis.maxIndex)
  ) {
    jumpErrorEl.textContent = "这个时间超出了档案允许的范围（开始/结束时间）。";
    jumpErrorEl.hidden = false;
    return;
  }
  if (isHiddenSemanticIndex(semantic, axis)) {
    jumpErrorEl.textContent = "这个时间已经被省略，不能在该区间内定位。";
    jumpErrorEl.hidden = false;
    return;
  }
  jumpDialog.close();
  timeline.goToExact(stamp);
}

/* ---------- 板块 ---------- */

/** 板块不参与时间旅行：名称、标签、备注改了就写进文档。 */
function patchSection(sectionId: string, patch: SectionPatch): void {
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

  // 同一个板块可能同时开在多个分屏；另一个分屏的标题也跟着更新。
  for (const card of boardEl.querySelectorAll<HTMLElement>(
    `.section-card[data-section-id="${sectionId}"]`,
  )) {
    const avatar = card.querySelector<HTMLElement>(".section-card__avatar");
    if (avatar && !avatar.querySelector("img")) {
      avatar.textContent = sectionAvatarInitial(name);
    }
    const field = card.querySelector<HTMLElement>(".section-card__name");
    if (!field) continue;
    if (field instanceof HTMLInputElement) {
      if (field !== document.activeElement) field.value = name;
      field.title = name;
    } else {
      field.textContent = name;
      field.title = name;
    }
  }

  // 地图上的板块物件用目标板块名作标签，重命名时一并刷新。
  const markerLabel = name.trim() || "未命名板块";
  for (const marker of boardEl.querySelectorAll<HTMLElement>(
    ".map-marker[data-target-section-id]",
  )) {
    if (marker.dataset.targetSectionId !== sectionId) continue;
    const label = marker.querySelector<HTMLElement>(".map-marker__label");
    if (label) label.textContent = markerLabel;
  }
}

/**
 * 新建板块不弹窗：直接落一个空白板块（默认名、无标签、默认备注），
 * 建好后把光标放进板块名，想改直接改。
 */
function createSection(kind: "text" | "map"): Section | null {
  const doc = state.doc;
  if (!doc) return null;

  const pane = activePane();

  state.tagFilter = [];
  state.doc = addSection(doc, {
    name: kind === "map" ? NEW_MAP_SECTION_NAME : NEW_SECTION_NAME,
    tags: kind === "map" ? ["地图"] : [],
    ...(kind === "map" ? { kind: "map" as const, map: { background: null } } : {}),
  });

  const created = state.doc.sections[state.doc.sections.length - 1];
  pane.sectionId = created.id;
  pane.scrollTop = 0;
  pane.scrollReset = true;
  state.activePaneId = pane.id;
  state.selectedSectionId = created.id;
  persist();
  renderArchive();

  const card = boardEl.querySelector<HTMLElement>(
    `.pane[data-pane-id="${pane.id}"] .section-card[data-section-id="${created.id}"]`,
  );
  const name = card?.querySelector<HTMLInputElement>(".section-card__name");
  name?.focus();
  name?.select();
  showToast(kind === "map" ? "已新建地图板块，先导入一张底图" : "已新建空板块");
  return created;
}

function createBlankSection(): Section | null {
  return createSection("text");
}

function createMapSection(): Section | null {
  return createSection("map");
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

/** 只显示「属于指定时间点」的新条目草稿；别的时刻的草稿留在缓冲里等保存。 */
function newDraftsFor(sectionId: string, at: Stamp = state.cursor): EntryDraft[] {
  return state.drafts.filter(
    (draft) =>
      draft.entryId === null &&
      draft.sectionId === sectionId &&
      sameStamp(draft.stamp, at),
  );
}

/** 第一次改动某个条目时，从它在指定时间点的版本起一份草稿，并记住这个时间点。 */
function ensureDraftForEntry(entry: ProjectedEntry, at: Stamp = state.cursor): EntryDraft {
  let draft = draftForEntryAt(entry.entryId, at);
  if (!draft) {
    draft = {
      entryId: entry.entryId,
      key: entry.entryId,
      sectionId: entry.sectionId,
      stamp: [...at],
      title: entry.title,
      titleSpans: normalizeSpans(entry.title.length, entry.titleSpans),
      body: entry.body,
      spans: normalizeSpans(entry.body.length, entry.spans),
      images: [...entry.images],
    };
    state.drafts.push(draft);
  }
  return draft;
}

/** 草稿和「它绑定的那个时间点显示的版本」相比是否真的有变化。 */
function imageListsEqual(a: readonly ImageAsset[], b: readonly ImageAsset[]): boolean {
  return a.length === b.length && a.every((image, index) => image.id === b[index]?.id);
}

function entryDraftDiffers(entry: Entry, draft: EntryDraft, at: Stamp = draft.stamp): boolean {
  const revision = revisionAt(entry, at);
  return (
    draft.title !== (revision?.title ?? "") ||
    !spansEqual(draft.titleSpans, revision?.titleSpans ?? []) ||
    draft.body !== (revision?.body ?? "") ||
    !spansEqual(draft.spans, revision?.spans ?? []) ||
    !imageListsEqual(draft.images, revision?.images ?? [])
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

/** 有没有会丢失的改动：条目草稿，或还没写盘的结构性改动（含未命名档案）。 */
function hasUnsavedChanges(): boolean {
  const doc = state.doc;
  if (!doc) return false;
  if (hasUnsavedDrafts()) return true;
  return serializeArchive(doc) !== state.savedSnapshot;
}

/** 切换档案前的确认；true 表示可以继续（没有改动，或用户选择丢弃）。 */
async function confirmDiscardCurrent(action: string): Promise<boolean> {
  if (!hasUnsavedChanges()) return true;
  return askConfirm(`当前档案还有未保存的改动，${action}会丢弃它们。继续？`, "丢弃并继续");
}

function refreshArchiveSaveButton(): void {
  const count = totalChangeCount();
  const pending = count + (state.mapDirty ? 1 : 0);
  if (!state.docPath) {
    btnSaveArchive.textContent = pending > 0 ? `保存 (${pending})` : "保存…";
    btnSaveArchive.title = "第一次保存：选择 .stararchive 的存放位置";
    return;
  }
  btnSaveArchive.textContent = pending > 0 ? `保存 (${pending})` : "保存";
  btnSaveArchive.title =
    pending > 0
      ? `保存 ${count} 条草稿${state.mapDirty ? "和地图板块操作" : ""}并落盘`
      : "立即落盘";
}

/** 改了又改回原样：把当前时间点这份草稿清掉，省得「保存」一直亮着。 */
function pruneDraftIfUnchanged(
  entry: ProjectedEntry,
  card: HTMLElement,
  at: Stamp = state.cursor,
): void {
  const doc = state.doc;
  if (!doc) return;

  const index = draftIndexAt(entry.entryId, at);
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
        titleSpans: draft.titleSpans,
        body: draft.body,
        spans: draft.spans,
        images: draft.images,
      }).doc;
      written += 1;
      continue;
    }

    const entry = findEntry(next, draft.entryId);
    if (!entry || !entryDraftDiffers(entry, draft)) continue;

    next = saveRevision(next, entry.id, draft.stamp, {
      title: draft.title,
      titleSpans: draft.titleSpans,
      body: draft.body,
      spans: draft.spans,
      images: draft.images,
    });
    written += 1;
  }

  state.doc = next;
  state.drafts = [];
  return written;
}

/* ---------- 保存 ---------- */

/** 选择 `.stararchive` 的保存位置；取消返回 null。 */
async function pickSavePath(doc: ArchiveDoc): Promise<string | null> {
  if (!isTauri) {
    await askConfirm("浏览器预览模式不能保存文件，请用桌面版。", "知道了");
    return null;
  }

  const target = await saveFileDialog({
    defaultPath: `${safeFileName(doc.meta.name)}.stararchive`,
    filters: [{ name: "星空档案馆存档", extensions: ["stararchive"] }],
  });
  if (typeof target !== "string" || !target.trim()) return null;
  return target.toLowerCase().endsWith(".stararchive") ? target : `${target}.stararchive`;
}

/** 全局保存（顶栏按钮 / Ctrl+S / 文件 → 立即保存）；返回是否写盘成功。 */
async function saveEverything(): Promise<boolean> {
  const doc = state.doc;
  if (!doc) return false;

  // 未命名档案：第一次保存必须先选位置，和 Word / Excel 一致。
  if (!state.docPath) {
    const path = await pickSavePath(doc);
    if (!path) return false;
    state.docPath = path;
  }

  const written = commitAllDrafts();
  if (written > 0) {
    persist();
    renderArchive();
  }
  refreshArchiveSaveButton();
  updatePathLabel();

  if (!(await flush())) return false;

  const saved = state.doc ?? doc;
  if (state.docPath) await touchRecentArchive(state.docPath, saved);
  if (written > 0) showToast(`已保存 ${written} 条改动`);
  else showToast("已保存");
  return true;
}

/** 另存为：写到新位置，之后自动保存都跟着新文件走。 */
async function saveDocumentAs(): Promise<boolean> {
  const doc = state.doc;
  if (!doc) return false;

  const path = await pickSavePath(doc);
  if (!path) return false;

  const previousPath = state.docPath;
  state.docPath = path;
  const written = commitAllDrafts();
  if (written > 0) {
    persist();
    renderArchive();
  }
  refreshArchiveSaveButton();
  updatePathLabel();

  if (!(await flush())) {
    // 新位置写不进去：退回原来的保存路径，避免之后每次自动保存都失败。
    state.docPath = previousPath;
    updatePathLabel();
    refreshArchiveSaveButton();
    return false;
  }

  const saved = state.doc ?? doc;
  await touchRecentArchive(path, saved);
  await refreshPicker();
  showToast("已另存为");
  return true;
}

async function deleteSection(section: Section): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const ok = await askConfirm(
    `删除板块《${section.name}》？板块里的所有条目和它们的版本历史都会一起删掉；其它板块里指向它的引用会变成断链。`,
    "删除",
  );
  if (!ok) return;

  state.doc = removeSection(doc, section.id);
  state.drafts = state.drafts.filter((draft) => draft.sectionId !== section.id);
  for (const pane of state.panes) {
    if (pane.sectionId === section.id) {
      pane.sectionId = null;
      pane.scrollTop = 0;
      pane.scrollReset = true;
    }
  }
  if (state.selectedSectionId === section.id) state.selectedSectionId = null;
  persist();
  renderArchive();
  refreshArchiveSaveButton();
}

/** 一次性删除该板块所有条目在当前时间点的关键帧。 */
async function clearSectionKeyframes(section: Section, at: Stamp): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const stamp = at;
  const affected = doc.entries.filter(
    (entry) =>
      entry.sectionId === section.id &&
      entry.revisions.some((revision) => sameStamp(revision.stamp, stamp)),
  );
  const hasBackgroundKeyframe =
    section.kind === "map" &&
    (section.map?.backgroundRevisions ?? []).some((revision) =>
      sameStamp(revision.stamp, stamp),
    );

  if (affected.length === 0 && !hasBackgroundKeyframe) {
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
  const stampText = formatDocStamp(doc, stamp, " ");
  const total = affected.length + (hasBackgroundKeyframe ? 1 : 0);
  const ok = await askConfirm(
    `清除《${section.name}》在 ${stampText} 的 ${total} 个关键帧？` +
      (hasBackgroundKeyframe ? "\n其中包含地图底图关键帧。" : "") +
      (only > 0
        ? `\n其中 ${only} 个条目只有这一个版本，清除后条目会从档案中消失。`
        : "") +
      (draftCount > 0
        ? `\n当前时间点还有 ${draftCount} 条未保存草稿，会一起丢弃。`
        : "") +
      "\n之后可以用编辑 → 撤回或 Ctrl+Z 恢复。",
    "清除关键帧",
  );
  if (!ok) return;

  const undoBefore = captureUndoState();
  let next = doc;
  for (const entry of affected) next = deleteRevisionAt(next, entry.id, stamp);
  if (hasBackgroundKeyframe) next = deleteMapBackgroundAt(next, section.id, stamp);

  // 这些条目在当前时间点的草稿会覆盖掉刚刚删除的关键帧，一并丢弃；
  // 条目本身被删空的，连其它时间点的草稿也没有意义了。
  state.drafts = state.drafts.filter((draft) => {
    if (draft.entryId === null || !affectedIds.has(draft.entryId)) return true;
    if (!findEntry(next, draft.entryId)) return false;
    return !sameStamp(draft.stamp, stamp);
  });

  state.doc = next;
  if (section.kind === "map") markMapDirty();
  recordUndo(
    `clear-keyframes:${section.id}:${stamp.join("-")}`,
    "清除板块当前关键帧",
    undoBefore,
    section.kind === "map",
  );
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(`已清除 ${total} 个关键帧`);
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

interface PreparedDocxEntry {
  title: string;
  body: string;
  spans?: TextSpan[];
  images?: ImageAsset[];
}

/**
 * 把 Word 解析结果里的图片 data URL 转成 App 的 WebP 资产和零宽 image span。
 * 同一张媒体在本次导入里共享一个资产；解码失败的图片跳过并计数。
 */
async function prepareDocxEntries(
  content: DocxContent,
): Promise<{ entries: PreparedDocxEntry[]; skippedImages: number }> {
  const media = new Map((content.media ?? []).map((item) => [item.id, item]));
  const assets = new Map<string, ImageAsset | null>();
  let skippedImages = 0;
  const entries: PreparedDocxEntry[] = [];

  for (const entry of content.entries) {
    const spans: TextSpan[] = [];
    const images: ImageAsset[] = [];
    const usedImages = new Set<string>();

    for (const placement of entry.images ?? []) {
      const source = media.get(placement.mediaId);
      if (!source) {
        skippedImages += 1;
        continue;
      }

      let asset = assets.get(source.id);
      if (asset === undefined) {
        try {
          asset = await imageAssetFromDataUrl(source.dataUrl, source.name);
          assets.set(source.id, asset);
        } catch (err) {
          console.error(`Word 图片无法解码：${source.name}`, err);
          asset = null;
          assets.set(source.id, null);
        }
      }
      if (!asset) {
        skippedImages += 1;
        continue;
      }

      const offset = Math.max(
        0,
        Math.min(entry.body.length, Math.trunc(placement.offset)),
      );
      spans.push({ start: offset, end: offset, imageId: asset.id });
      if (!usedImages.has(asset.id)) {
        usedImages.add(asset.id);
        images.push(asset);
      }
    }

    entries.push({
      title: entry.title,
      body: entry.body,
      ...(spans.length > 0 ? { spans } : {}),
      ...(images.length > 0 ? { images } : {}),
    });
  }

  return { entries, skippedImages };
}

function skippedImagesNote(count: number): string {
  return count > 0 ? `（${count} 张图片无法解码，已跳过）` : "";
}

function docxNotice(content: DocxContent): string {
  const notices: string[] = [];
  if (!content.hasHeading) {
    notices.push("没有找到 Heading 1，整篇会作为板块的「不随时间线变化的内容」。");
  }
  if (content.hasTables) {
    notices.push("表格暂不支持，导入时会忽略表格。");
  }
  if ((content.prefaceImages?.length ?? 0) > 0) {
    notices.push("首个标题前的图片无法写入板块备注，导入时会跳过。");
  }
  return notices.length > 0 ? `\n\n${notices.join("\n")}` : "";
}

function docxHeadingImageNotice(content: DocxContent): string {
  const notices: string[] = [];
  if (content.hasTables) notices.push("表格仍会被忽略。");
  if ((content.prefaceImages?.length ?? 0) > 0) {
    notices.push("首个标题前的图片无法写入板块备注，会跳过。");
  }
  return notices.length > 0 ? `\n${notices.join("\n")}` : "";
}

function docxFileName(path: string): string {
  const file = path.split(/[\\/]/).pop() ?? "";
  return file.replace(/\.docx$/i, "").trim() || "导入板块";
}

/** 导入前把当前档案备份成旁边的 .bak 文件；备份失败就取消导入。 */
async function backupBeforeImport(doc: ArchiveDoc): Promise<void> {
  if (!isTauri) return;

  // 还没选保存位置的档案先保存：备份要和档案本身放在同一个位置。
  if (!state.docPath && !(await saveEverything())) {
    throw new Error("导入前需要先保存档案，已取消导入。");
  }
  if (!(await flush())) {
    throw new Error("导入前保存档案失败，已取消导入。");
  }

  const source = state.docPath;
  if (!source) throw new Error("导入前需要先保存档案，已取消导入。");

  try {
    await writeArchiveFile(`${source}.bak`, state.doc ?? doc);
  } catch (err) {
    console.error("导入前备份失败", err);
    throw new Error("导入前备份失败，已取消导入。");
  }
}

/* ---------- Word 匹配导入 ---------- */

const MATCH_HINT =
  "左侧是当前时间点的已有条目，右侧是 Word 的 Heading 1。连接后会把右侧内容写成左侧条目在当前时间点的新关键帧，不会删除原条目。\n" +
  "先点一侧再点另一侧即可连接；点已连接条目上的 ✕ 可解除。";

/** 按左侧顺序给已连接的条目编号，两侧显示同一个编号。 */
function matchPairNumber(match: MatchState, leftKey: string): number {
  let number = 0;
  for (const item of match.left) {
    if (!match.links.has(item.key)) continue;
    number += 1;
    if (item.key === leftKey) return number;
  }
  return 0;
}

function matchRightOwner(match: MatchState, rightKey: string): string | null {
  for (const [leftKey, value] of match.links) {
    if (value === rightKey) return leftKey;
  }
  return null;
}

function matchExcerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 90 ? `${flat.slice(0, 90)}…` : flat;
}

function createMatchRow(
  side: "left" | "right",
  item: MatchLeftItem | MatchRightItem,
  pairNumber: number,
): HTMLLIElement {
  const match = state.match;
  const row = document.createElement("li");
  row.className = "match-row";
  row.tabIndex = 0;

  const blank =
    (side === "left" && item.kind === "new") || (side === "right" && item.kind === "empty");
  if (blank) row.classList.add("is-blank");
  if (pairNumber > 0) row.classList.add("is-linked");
  if (match?.selected && match.selected.side === side && match.selected.key === item.key) {
    row.classList.add("is-selected");
  }

  const head = document.createElement("div");
  head.className = "match-row__head";

  const title = document.createElement("span");
  title.className = "match-row__title";
  if (blank) {
    title.textContent = side === "left" ? "（新条目）" : "（无 Word 内容）";
  } else {
    title.textContent = item.title || "（无标题）";
  }
  head.append(title);

  if (pairNumber > 0) {
    const badge = document.createElement("span");
    badge.className = "match-row__badge";
    badge.textContent = `#${pairNumber}`;
    head.append(badge);

    const unlink = document.createElement("button");
    unlink.type = "button";
    unlink.className = "match-row__unlink";
    unlink.title = "解除连接";
    unlink.textContent = "✕";
    unlink.addEventListener("click", (event) => {
      event.stopPropagation();
      unlinkMatchRow(side, item.key);
    });
    head.append(unlink);
  } else if (blank) {
    const hint = document.createElement("span");
    hint.className = "match-row__badge";
    hint.textContent = side === "left" ? "新建" : "保持";
    head.append(hint);
  }

  const excerpt = document.createElement("p");
  excerpt.className = "match-row__excerpt";
  if (blank) {
    excerpt.textContent =
      side === "left"
        ? "和右侧 Word 条目连接后，会按 Word 内容新建一个条目"
        : "和左侧已有条目连接后，该条目在本次导入中保持原样";
  } else {
    excerpt.textContent = matchExcerpt(item.body) || "（正文为空）";
  }

  row.append(head, excerpt);
  row.addEventListener("click", () => selectMatchRow(side, item.key));
  row.addEventListener("keydown", (event) => {
    if (event.target !== row) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectMatchRow(side, item.key);
    }
  });
  return row;
}

function matchStats(match: MatchState): {
  updates: number;
  additions: number;
  unchanged: number;
  skippedWords: number;
} {
  let updates = 0;
  let additions = 0;
  const linkedWords = new Set<number>();

  for (const [leftKey, rightKey] of match.links) {
    const left = match.left.find((item) => item.key === leftKey);
    const right = match.right.find((item) => item.key === rightKey);
    if (!left || !right || right.kind !== "word" || right.wordIndex === null) continue;
    linkedWords.add(right.wordIndex);
    if (left.kind === "existing") updates += 1;
    else additions += 1;
  }

  const unchanged = match.left.filter((item) => item.kind === "existing").length - updates;
  const skippedWords = match.right.filter(
    (item) => item.kind === "word" && item.wordIndex !== null && !linkedWords.has(item.wordIndex),
  ).length;
  return { updates, additions, unchanged, skippedWords };
}

function renderMatchDialog(): void {
  const match = state.match;
  if (!match) return;

  // 重绘时保留两侧原来的滚动位置，手动连接时列表不会跳回顶部。
  const leftScroll = matchLeftList.scrollTop;
  const rightScroll = matchRightList.scrollTop;
  matchLeftList.replaceChildren();
  matchRightList.replaceChildren();

  for (const item of match.left) {
    matchLeftList.append(createMatchRow("left", item, matchPairNumber(match, item.key)));
  }
  for (const item of match.right) {
    const owner = matchRightOwner(match, item.key);
    matchRightList.append(createMatchRow("right", item, owner ? matchPairNumber(match, owner) : 0));
  }

  const stats = matchStats(match);
  matchLeftCount.textContent = `${match.left.length} 条`;
  matchRightCount.textContent = `${match.right.length} 条`;
  matchSummaryEl.textContent =
    `更新 ${stats.updates} · 新建 ${stats.additions} · 已有条目保持不变 ${stats.unchanged}` +
    (stats.skippedWords > 0 ? ` · 未连接 Word ${stats.skippedWords}` : "");
  matchImportBtn.disabled =
    stats.updates === 0 && stats.additions === 0 && !match.content.preface.trim();

  matchLeftList.scrollTop = leftScroll;
  matchRightList.scrollTop = rightScroll;
}

function selectMatchRow(side: "left" | "right", key: string): void {
  const match = state.match;
  if (!match) return;

  const selected = match.selected;
  if (selected && selected.side !== side) {
    const leftKey = side === "left" ? key : selected.key;
    const rightKey = side === "right" ? key : selected.key;
    if (!linkMatchRows(leftKey, rightKey)) return;
    match.selected = null;
    renderMatchDialog();
    return;
  }

  match.selected = selected && selected.side === side && selected.key === key ? null : { side, key };
  renderMatchDialog();
}

/** 把左右两行连起来；同一行原来连过别的会先断开。 */
function linkMatchRows(leftKey: string, rightKey: string): boolean {
  const match = state.match;
  if (!match) return false;

  const left = match.left.find((item) => item.key === leftKey);
  const right = match.right.find((item) => item.key === rightKey);
  if (!left || !right) return false;

  // 两个空白槽位连起来没有任何意义。
  if (left.kind === "new" && right.kind === "empty") {
    showToast("空白条目之间不需要连接");
    return false;
  }

  for (const [existingLeft, existingRight] of [...match.links]) {
    if (existingLeft === leftKey || existingRight === rightKey) match.links.delete(existingLeft);
  }
  match.links.set(leftKey, rightKey);
  return true;
}

function unlinkMatchRow(side: "left" | "right", key: string): void {
  const match = state.match;
  if (!match) return;

  if (side === "left") {
    match.links.delete(key);
  } else {
    const leftKey = matchRightOwner(match, key);
    if (leftKey) match.links.delete(leftKey);
  }
  match.selected = null;
  renderMatchDialog();
}

function addMatchSlot(side: "left" | "right"): void {
  const match = state.match;
  if (!match) return;

  const selected = match.selected;
  const index = match.nextSlot;
  match.nextSlot += 1;
  let newKey: string;

  if (side === "left") {
    newKey = `new:${index}`;
    match.left.push({
      key: newKey,
      kind: "new",
      entryId: null,
      title: "",
      body: "",
    });
  } else {
    newKey = `empty:${index}`;
    match.right.push({
      key: newKey,
      kind: "empty",
      title: "",
      body: "",
      wordIndex: null,
    });
  }

  // 已经选中另一侧某一行时，加槽位顺手连上：处理「Word 条目比已有条目多」最省事。
  if (selected && selected.side !== side) {
    const leftKey = side === "left" ? newKey : selected.key;
    const rightKey = side === "right" ? newKey : selected.key;
    if (linkMatchRows(leftKey, rightKey)) match.selected = null;
  }

  renderMatchDialog();
  const list = side === "left" ? matchLeftList : matchRightList;
  list.lastElementChild?.scrollIntoView({ block: "nearest" });
}

function autoMatchCurrentDialog(): void {
  const match = state.match;
  if (!match) return;

  const auto = autoMatchTitles(
    match.left.map((item) => item.title),
    match.right.map((item) => item.title),
  );
  match.links = new Map();
  for (const pair of auto) {
    match.links.set(match.left[pair.leftIndex].key, match.right[pair.rightIndex].key);
  }
  match.selected = null;
  match.autoExact = auto.filter((pair) => pair.kind === "exact").length;
  match.autoSimilar = auto.filter((pair) => pair.kind === "similar").length;
  renderMatchDialog();
  showToast(`已重新自动连接 ${auto.length} 对`);
}

function closeMatchDialog(): void {
  state.match = null;
  if (matchDialog.open) matchDialog.close();
}

/** 打开匹配窗口：左侧当前时间点可见条目，右侧 Word 条目，先做强制的自动匹配。 */
function openMatchDialog(section: Section, content: DocxContent, at: Stamp): void {
  const doc = state.doc;
  if (!doc) return;
  if (matchDialog.open) closeMatchDialog();

  const projected = projectSections(doc, at).find(
    (item) => item.section.id === section.id,
  );
  const leftItems: MatchLeftItem[] = (projected?.entries ?? []).map((entry) => ({
    key: `ex:${entry.entryId}`,
    kind: "existing",
    entryId: entry.entryId,
    title: entry.title,
    body: entry.body,
  }));
  const rightItems: MatchRightItem[] = content.entries.map((entry, index) => ({
    key: `w:${index}`,
    kind: "word",
    title: entry.title,
    body: entry.body,
    wordIndex: index,
  }));

  const auto = autoMatchTitles(
    leftItems.map((item) => item.title),
    rightItems.map((item) => item.title),
  );
  const links = new Map<string, string>();
  for (const pair of auto) {
    links.set(leftItems[pair.leftIndex].key, rightItems[pair.rightIndex].key);
  }

  state.match = {
    sectionId: section.id,
    at: [...at],
    content,
    left: leftItems,
    right: rightItems,
    links,
    selected: null,
    nextSlot: 0,
    autoExact: auto.filter((pair) => pair.kind === "exact").length,
    autoSimilar: auto.filter((pair) => pair.kind === "similar").length,
  };

  const draftCount = state.drafts.filter(
    (draft) => draft.sectionId === section.id && sameStamp(draft.stamp, at),
  ).length;

  matchDialogTitle.textContent =
    `匹配 Word 条目 · ${section.name} @ ${formatDocStamp(doc, at, " ")}`;
  matchHintEl.textContent =
    MATCH_HINT +
    `\n已自动连接 ${auto.length} 对（精确 ${state.match.autoExact}，相似 ${state.match.autoSimilar}）。` +
    (draftCount > 0
      ? `\n当前时间点有 ${draftCount} 条未保存草稿：匹配按已保存版本显示，导入时会丢弃这些草稿。`
      : "") +
    docxHeadingImageNotice(content);

  renderMatchDialog();
  matchDialog.showModal();
}

let applyingMatch = false;

/** 应用匹配：已有条目 → 当前时间点写新关键帧；新槽位 → 新建条目；未连接的不动。 */
async function applyMatchImport(): Promise<void> {
  if (applyingMatch) return;
  applyingMatch = true;
  try {
    await applyMatchImportInner();
  } finally {
    applyingMatch = false;
  }
}

async function applyMatchImportInner(): Promise<void> {
  const match = state.match;
  const doc = state.doc;
  if (!match || !doc) return;

  const section = doc.sections.find((item) => item.id === match.sectionId);
  if (!section) return;

  const prepared = await prepareDocxEntries(match.content);
  const updates: {
    entryId: string;
    title: string;
    body: string;
    spans?: TextSpan[];
    images?: ImageAsset[];
  }[] = [];
  const additions: {
    title: string;
    body: string;
    spans?: TextSpan[];
    images?: ImageAsset[];
  }[] = [];
  const linkedWords = new Set<number>();

  for (const [leftKey, rightKey] of match.links) {
    const left = match.left.find((item) => item.key === leftKey);
    const right = match.right.find((item) => item.key === rightKey);
    if (!left || !right || right.kind !== "word" || right.wordIndex === null) continue;
    if (linkedWords.has(right.wordIndex)) continue;

    linkedWords.add(right.wordIndex);
    const word = prepared.entries[right.wordIndex];
    if (!word) continue;
    if (left.kind === "existing" && left.entryId) {
      updates.push({ entryId: left.entryId, title: word.title, body: word.body, spans: word.spans, images: word.images });
    } else if (left.kind === "new") {
      additions.push({ title: word.title, body: word.body, spans: word.spans, images: word.images });
    }
  }

  const stats = matchStats(match);
  const preface = match.content.preface.replace(/\s+$/, "");
  if (updates.length === 0 && additions.length === 0 && !preface) {
    await askConfirm("还没有任何连接，也没有可更新的板块备注。", "知道了");
    return;
  }

  const stampText = formatDocStamp(doc, match.at, " ");
  const draftCount = state.drafts.filter(
    (draft) => draft.sectionId === match.sectionId && sameStamp(draft.stamp, match.at),
  ).length;

  const lines = [
    `把 Word 匹配导入《${section.name}》在 ${stampText} 的当前版本：`,
    `· 更新 ${updates.length} 条已有条目（写入新关键帧，不删除历史）`,
    `· 新建 ${additions.length} 条条目`,
  ];
  if (stats.unchanged > 0) lines.push(`· ${stats.unchanged} 条已有条目保持原样`);
  if (stats.skippedWords > 0) {
    lines.push(`· ${stats.skippedWords} 条未连接的 Word 条目不会导入`);
  }
  if (preface) lines.push("· 板块的「不随时间线变化的内容」会被 Word 首个标题前的文字替换");
  if (draftCount > 0) lines.push(`· 当前时间点有 ${draftCount} 条未保存草稿，会被丢弃`);
  if (prepared.skippedImages > 0) {
    lines.push(`· ${prepared.skippedImages} 张图片无法解码，会跳过`);
  }
  lines.push("", "导入前会自动备份档案。");

  const ok = await askConfirm(lines.join("\n"), "开始导入");
  if (!ok) return;

  try {
    await backupBeforeImport(doc);
  } catch (err) {
    await askConfirm(String(err), "知道了");
    return;
  }

  // 备份过程可能保存了未命名档案/提交草稿，重新取当前文档再改。
  const current = state.doc;
  if (!current) return;

  const next = applyMatchedImport(current, match.sectionId, match.at, {
    ...(preface ? { note: preface } : {}),
    updates,
    additions,
  });

  state.drafts = state.drafts.filter(
    (draft) => !(draft.sectionId === match.sectionId && sameStamp(draft.stamp, match.at)),
  );
  state.doc = next;
  closeMatchDialog();
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(
    `已匹配导入：更新 ${updates.length} 条，新建 ${additions.length} 条${skippedImagesNote(prepared.skippedImages)}`,
  );
}

async function importIntoSection(section: Section, at: Stamp): Promise<void> {
  const doc = state.doc;
  if (!doc) return;
  if (section.kind === "map") {
    showToast("地图板块不支持 Word 导入");
    return;
  }

  const path = await pickDocxFile();
  if (!path) return;

  const content = await readDocxForImport(path);
  if (!content) return;

  if (content.entries.length === 0) {
    if (!content.preface.trim()) {
      await askConfirm(
        (content.prefaceImages?.length ?? 0) > 0
          ? "这个 Word 文档里没有可导入的文字；板块备注暂不支持图片。"
          : "这个 Word 文档里没有可导入的文字。",
        "知道了",
      );
      return;
    }

    const prefaceImages = content.prefaceImages?.length ?? 0;
    const ok = await askConfirm(
      `这个 Word 文档没有 Heading 1。\n要把首个标题前的文字写进《${section.name}》的板块备注吗？\n（已有条目不会改动）` +
        (prefaceImages > 0
          ? `\n首个标题前的 ${prefaceImages} 张图片无法写入板块备注，会被跳过。`
          : ""),
      "更新备注",
    );
    if (!ok) return;

    try {
      await backupBeforeImport(doc);
    } catch (err) {
      await askConfirm(String(err), "知道了");
      return;
    }

    state.doc = updateSection(state.doc ?? doc, section.id, {
      note: content.preface.replace(/\s+$/, ""),
    });
    persist();
    renderArchive();
    refreshArchiveSaveButton();
    showToast("已更新板块备注");
    return;
  }

  const projected = projectSections(doc, at).find(
    (item) => item.section.id === section.id,
  );
  const existing = projected?.entries.length ?? 0;
  if (existing === 0) {
    const ok = await askConfirm(
      `当前时间点《${section.name}》没有已有条目，${content.entries.length} 条 Word 内容会全部作为新条目导入。` +
        (content.preface.trim() ? "\n板块备注会被 Word 首个标题前的文字替换。" : "") +
        "\n导入前会自动备份档案。" +
        docxNotice(content),
      "全部导入",
    );
    if (!ok) return;

    try {
      await backupBeforeImport(doc);
    } catch (err) {
      await askConfirm(String(err), "知道了");
      return;
    }

    const prepared = await prepareDocxEntries(content);
    let next = state.doc ?? doc;
    const preface = content.preface.replace(/\s+$/, "");
    if (preface) next = updateSection(next, section.id, { note: preface });
    for (const entry of prepared.entries) {
      next = addEntry(next, section.id, at, {
        title: entry.title,
        body: entry.body,
        spans: entry.spans,
        images: entry.images,
      }).doc;
    }
    state.doc = next;
    persist();
    renderArchive();
    refreshArchiveSaveButton();
    showToast(
      `已导入 ${prepared.entries.length} 条新条目${skippedImagesNote(prepared.skippedImages)}`,
    );
    return;
  }

  openMatchDialog(section, content, at);
}

async function importNewSection(): Promise<void> {
  const doc = state.doc;
  if (!doc) return;

  const path = await pickDocxFile();
  if (!path) return;

  const content = await readDocxForImport(path);
  if (!content) return;

  if (content.entries.length === 0 && !content.preface.trim()) {
    await askConfirm(
      (content.prefaceImages?.length ?? 0) > 0
        ? "这个 Word 文档里没有可导入的文字；板块内容暂不支持图片。"
        : "这个 Word 文档里没有可导入的文字。",
      "知道了",
    );
    return;
  }

  if (content.hasTables || !content.hasHeading || (content.prefaceImages?.length ?? 0) > 0) {
    const notices: string[] = [];
    if (!content.hasHeading) {
      notices.push("没有找到 Heading 1，整篇会作为板块的「不随时间线变化的内容」，不会生成条目。");
    }
    if (content.hasTables) {
      notices.push("表格暂不支持，导入时会忽略表格。");
    }
    if ((content.prefaceImages?.length ?? 0) > 0) {
      notices.push("首个标题前的图片无法写入板块内容，导入时会跳过。");
    }
    const ok = await askConfirm(`${notices.join("\n")}\n继续导入？`, "继续导入");
    if (!ok) return;
  }

  const prepared = await prepareDocxEntries(content);
  const name = docxFileName(path);
  const preface = content.preface.replace(/\s+$/, "");
  const pane = activePane();
  const at = paneDisplayCursor(pane);
  state.tagFilter = [];
  state.doc = addSection(doc, {
    name,
    tags: [],
    note: preface || undefined,
  });

  const created = state.doc.sections[state.doc.sections.length - 1];
  pane.sectionId = created.id;
  pane.scrollTop = 0;
  pane.scrollReset = true;
  state.activePaneId = pane.id;
  state.selectedSectionId = created.id;
  for (const entry of prepared.entries) {
    state.doc = addEntry(state.doc, created.id, at, {
      title: entry.title,
      body: entry.body,
      spans: entry.spans,
      images: entry.images,
    }).doc;
  }

  persist();
  renderArchive();
  refreshArchiveSaveButton();

  showToast(
    prepared.entries.length > 0
      ? `已导入为新板块：${prepared.entries.length} 条${skippedImagesNote(prepared.skippedImages)}`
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

/** 导出 Word 前把条目里用到的图片统一转成 PNG data URL；同 id 只转一次。 */
async function docxImageDataMap(
  entries: ProjectedEntry[],
): Promise<Map<string, DocxImageData>> {
  const images = new Map<string, ImageAsset>();
  for (const entry of entries) {
    for (const image of entry.images) {
      if (!images.has(image.id)) images.set(image.id, image);
    }
  }

  const result = new Map<string, DocxImageData>();
  await Promise.all(
    [...images.values()].map(async (image) => {
      result.set(image.id, {
        data: await imagePngDataUrl(image),
        width: image.width,
        height: image.height,
        name: image.name,
      });
    }),
  );
  return result;
}

async function exportSection(section: Section, at: Stamp): Promise<void> {
  const doc = state.doc;
  if (!doc) return;
  if (section.kind === "map") {
    showToast("地图板块请用「导出地图 PNG」");
    return;
  }

  if (!isTauri) {
    await askConfirm("浏览器预览模式不能导出本地 Word 文件，请用桌面版。", "知道了");
    return;
  }

  const projected = projectSections(doc, at).find(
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
      "当前档案还有未保存的条目改动，导出的内容不包含这些草稿。继续导出？",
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

  try {
    const imageData = await docxImageDataMap(entries);
    const markerDisplays = evaluateMarkers(doc, {
      at,
      entries: markerEntriesAt(doc, at),
    });
    const markerTexts = new Map(
      [...markerDisplays].map(([id, display]) => [id, display.text] as const),
    );
    const content: DocxExportContent = {
      preface,
      prefaceRuns: textRuns(preface, section.noteSpans),
      entries: entries.map((entry) => ({
        title: textWithMarkerValues(entry.title, entry.titleSpans, markerDisplays),
        body: entry.body,
        runs: textRuns(entry.body, entry.spans, imageData, markerTexts),
      })),
    };
    await exportDocxFile(path, content);
    showToast("已导出 Word");
  } catch (err) {
    console.error("导出 Word 失败", err);
    await askConfirm(`导出 Word 失败：${String(err)}`, "知道了");
  }
}

/* ---------- 条目 ---------- */

/** 新建条目也不弹窗：先放一条「新条目 / 条目内容」的草稿，保存时才落盘。 */
function addDraftEntry(sectionId: string, paneId: string, at: Stamp = state.cursor): void {
  if (!state.doc) return;

  const draft: EntryDraft = {
    entryId: null,
    key: newId("drf"),
    sectionId,
    stamp: [...at],
    title: "新条目",
    titleSpans: [],
    body: "条目内容",
    spans: [],
    images: [],
  };
  state.drafts.push(draft);
  renderView();
  refreshArchiveSaveButton();

  const paneEl = boardEl.querySelector<HTMLElement>(`.pane[data-pane-id="${paneId}"]`);
  const field = paneEl?.querySelector<HTMLElement>(`[data-draft-key="${draft.key}"]`);
  field?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  if (field) {
    const editor = editorFromNode(field);
    if (editor) editor.selectAll();
    else field.focus();
  }
}

/* ---------- 板块模板 ---------- */

let sectionTemplates: SectionTemplate[] = loadTemplates();
let selectedTemplateId: string | null = sectionTemplates[0]?.id ?? null;

function refreshTemplates(): void {
  sectionTemplates = loadTemplates();
  if (!sectionTemplates.some((template) => template.id === selectedTemplateId)) {
    selectedTemplateId = sectionTemplates[0]?.id ?? null;
  }
}

function persistTemplates(): void {
  saveTemplates(sectionTemplates);
}

function renderNewSectionTemplates(): void {
  newSectionTemplatesEl.replaceChildren();
  if (sectionTemplates.length === 0) {
    const empty = document.createElement("div");
    empty.className = "new-section-templates__empty";
    empty.textContent = "还没有模板。可以在编辑 → 管理模板里创建。";
    newSectionTemplatesEl.append(empty);
    return;
  }
  for (const template of sectionTemplates) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.newSectionAction = "template";
    button.dataset.templateId = template.id;
    button.textContent = `${template.name || "未命名模板"}（${template.entries.length} 条）`;
    button.title = "用这个模板新建板块，写入当前分屏的时间点";
    newSectionTemplatesEl.append(button);
  }
}

function openTemplateManager(selectId?: string): void {
  refreshTemplates();
  if (selectId) selectedTemplateId = selectId;
  renderTemplateManager();
  templateStatusEl.textContent = "";
  if (!templateDialog.open) templateDialog.showModal();
}

function showTemplateStatus(message: string): void {
  templateStatusEl.textContent = message;
}

function templateSourceContext(): { section: Section; at: Stamp } | null {
  const doc = state.doc;
  if (!doc || screenArchive.hidden) return null;
  const pane = activePane();
  if (!pane.sectionId) return null;
  const section = doc.sections.find((item) => item.id === pane.sectionId);
  if (!section) return null;
  return { section, at: paneDisplayCursor(pane) };
}

function renderTemplateManager(): void {
  templateListEl.replaceChildren();
  if (sectionTemplates.length === 0) {
    const empty = document.createElement("div");
    empty.className = "template-list__empty";
    empty.textContent = "还没有模板";
    templateListEl.append(empty);
  } else {
    for (const template of sectionTemplates) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "template-list__item";
      if (template.id === selectedTemplateId) button.classList.add("is-active");
      const name = document.createElement("span");
      name.textContent = template.name || "未命名模板";
      const meta = document.createElement("span");
      meta.className = "template-list__meta";
      meta.textContent = `${template.kind === "map" ? "地图" : "文字"} · ${template.entries.length} 条`;
      button.append(name, meta);
      button.addEventListener("click", () => {
        selectedTemplateId = template.id;
        renderTemplateManager();
      });
      templateListEl.append(button);
    }
  }
  renderTemplateDetail();
}

function renderTemplateDetail(): void {
  templateDetailEl.replaceChildren();
  const template = sectionTemplates.find((item) => item.id === selectedTemplateId);
  if (!template) {
    const hint = document.createElement("p");
    hint.className = "template-detail__hint";
    hint.textContent =
      "还没有选中的模板。可以在当前板块的 ⋮ →「保存为模板…」创建，或点左下角的「新建空白模板」。";
    templateDetailEl.append(hint);
    return;
  }

  const nameField = document.createElement("label");
  nameField.className = "template-detail__field";
  nameField.append(document.createTextNode("模板名称"));
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.maxLength = 60;
  nameInput.value = template.name;
  nameField.append(nameInput);

  const tagsField = document.createElement("label");
  tagsField.className = "template-detail__field";
  tagsField.append(document.createTextNode("标签（用逗号分隔）"));
  const tagsInput = document.createElement("input");
  tagsInput.type = "text";
  tagsInput.value = template.tags.join("，");
  tagsField.append(tagsInput);

  const noteField = document.createElement("label");
  noteField.className = "template-detail__field";
  noteField.append(document.createTextNode("板块备注"));
  const noteInput = document.createElement("textarea");
  noteInput.maxLength = 8000;
  noteInput.value = template.note;
  noteField.append(noteInput);

  const summary = document.createElement("div");
  summary.className = "template-detail__summary";
  const entryLines = template.entries
    .slice(0, 4)
    .map((entry) => `· ${entry.title || "（空标题）"}：${templateEntryPreview(entry)}`);
  summary.textContent =
    `内容：${template.kind === "map" ? "地图板块" : "文字板块"}，${template.entries.length} 个条目` +
    (template.background ? "，含底图" : "") +
    (entryLines.length > 0 ? `\n${entryLines.join("\n")}` : "");

  const actions = document.createElement("div");
  actions.className = "template-detail__actions";

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn btn--primary";
  saveBtn.textContent = "保存修改";
  saveBtn.addEventListener("click", () => {
    const name = nameInput.value.trim() || "未命名模板";
    const tags = [
      ...new Set(
        tagsInput.value
          .split(/[,，]/)
          .map((tag) => tag.trim())
          .filter(Boolean),
      ),
    ];
    sectionTemplates = sectionTemplates.map((item) =>
      item.id === template.id
        ? {
            ...item,
            name,
            tags,
            note: noteInput.value,
            noteSpans: noteInput.value === template.note ? template.noteSpans : [],
            updatedAt: Date.now(),
          }
        : item,
    );
    try {
      persistTemplates();
      renderTemplateManager();
      showTemplateStatus("模板信息已保存");
    } catch (err) {
      console.error(err);
      showTemplateStatus("保存模板失败");
    }
  });

  const updateBtn = document.createElement("button");
  updateBtn.type = "button";
  updateBtn.className = "btn";
  updateBtn.textContent = "用当前板块更新内容";
  const source = templateSourceContext();
  updateBtn.disabled = source === null;
  updateBtn.title = source
    ? `用当前打开的板块《${source.section.name}》在 ${formatDocStamp(state.doc!, source.at, " ")} 的内容更新`
    : "先在档案中打开一个板块，再用它更新模板内容";
  updateBtn.addEventListener("click", () => {
    const current = templateSourceContext();
    if (!current) return;
    const captured = captureSectionTemplate(state.doc!, current.section.id, current.at);
    if (!captured) return;
    const updated: SectionTemplate = {
      ...captured,
      id: template.id,
      createdAt: template.createdAt,
      updatedAt: Date.now(),
      name: template.name,
    };
    sectionTemplates = sectionTemplates.map((item) => (item.id === template.id ? updated : item));
    try {
      persistTemplates();
      renderTemplateManager();
      showTemplateStatus("已用当前板块更新模板内容");
    } catch (err) {
      console.error(err);
      showTemplateStatus("保存模板失败");
    }
  });

  const deleteBtn = document.createElement("button");
  deleteBtn.type = "button";
  deleteBtn.className = "btn btn--danger";
  deleteBtn.textContent = "删除模板";
  deleteBtn.addEventListener("click", () => {
    void (async () => {
      const ok = await askConfirm(`删除模板「${template.name}」？`, "删除模板");
      if (!ok) return;
      sectionTemplates = sectionTemplates.filter((item) => item.id !== template.id);
      selectedTemplateId = sectionTemplates[0]?.id ?? null;
      try {
        persistTemplates();
        renderTemplateManager();
        showTemplateStatus("模板已删除");
      } catch (err) {
        console.error(err);
        showTemplateStatus("保存模板失败");
      }
    })();
  });

  actions.append(saveBtn, updateBtn, deleteBtn);

  const hint = document.createElement("p");
  hint.className = "template-detail__hint";
  hint.textContent =
    "模板记录这个板块在当前时间点的内容（含标题、正文、图片、标记和地图物件）。指向板块外的链接会保留为原目标；如果原板块不存在，会显示为断链。";

  templateDetailEl.append(nameField, tagsField, noteField, summary, actions, hint);
}

function createBlankTemplate(): void {
  const now = Date.now();
  const template: SectionTemplate = {
    id: newId("tpl"),
    sourceSectionId: "",
    name: "新模板",
    tags: [],
    note: "",
    noteSpans: [],
    background: null,
    entries: [],
    createdAt: now,
    updatedAt: now,
  };
  sectionTemplates = [...sectionTemplates, template];
  selectedTemplateId = template.id;
  try {
    persistTemplates();
    renderTemplateManager();
    showTemplateStatus("已新建空白模板");
  } catch (err) {
    console.error(err);
    showTemplateStatus("保存模板失败");
  }
}

async function saveCurrentSectionAsTemplate(sectionId: string, at: Stamp): Promise<void> {
  const doc = state.doc;
  if (!doc) return;
  const template = captureSectionTemplate(doc, sectionId, at);
  if (!template) return;
  try {
    refreshTemplates();
    sectionTemplates = [...sectionTemplates, template];
    selectedTemplateId = template.id;
    persistTemplates();
    renderTemplateManager();
    templateStatusEl.textContent = "已保存为模板";
    if (!templateDialog.open) templateDialog.showModal();
    showToast(`已把《${template.name}》保存为模板`);
  } catch (err) {
    console.error(err);
    await askConfirm("保存模板失败，可能是程序内存储空间不足或不可用。", "知道了");
  }
}

function createSectionFromTemplate(templateId: string): void {
  const doc = state.doc;
  if (!doc) return;
  const template = sectionTemplates.find((item) => item.id === templateId);
  if (!template) return;
  const pane = activePane();
  const at = paneDisplayCursor(pane);
  const undoBefore = captureUndoState();
  const result = instantiateTemplate(template, doc, at);
  state.doc = result.doc;
  pane.sectionId = result.sectionId;
  pane.scrollTop = 0;
  pane.scrollReset = true;
  state.activePaneId = pane.id;
  state.selectedSectionId = result.sectionId;
  recordUndo(`template-create:${templateId}:${at.join("-")}`, "从模板创建板块", undoBefore);
  persist();
  renderArchive();
  refreshArchiveSaveButton();
  showToast(`已从模板「${template.name}」创建板块`);
}

/* ---------- 公式用法帮助 ---------- */

const FORMULA_HELP_ENTRIES: readonly { title: string; body: string }[] = [
  {
    title: "= 开头才是公式",
    body: "标记内容直接写固定值（例如 300 或“骑兵”）；以 = 开头才按公式计算，例如 =SUM(\"粮食\")。没有 = 的内容不会当成公式。",
  },
  {
    title: "大写与函数名",
    body: "函数名建议统一大写；输入代码会自动把 sum、round、if 这类函数名转成 SUM、ROUND、IF。字符串、数据名和 @引用 ID 不改写。",
  },
  {
    title: "四则运算与括号",
    body: "支持 + - * / ^ ( )：加减乘除、幂和括号。例如 =(2 + 3) * 4、=2 ^ 3。",
  },
  {
    title: "比较运算与 IF",
    body: "比较运算支持 = <> < <= > >=，得到真假值。IF(条件, 真值, 假值) 按条件分支，未选中的分支不会计算。例如 =IF(SUM(\"粮食\") > 100, 1, 0)。",
  },
  {
    title: "COUNT 统计数量",
    body: "COUNT(\"粮食\") 或 COUNT(粮食) 统计范围内数据名为“粮食”的固定值/公式标记数量；值为空也算 1 个。也可以写 COUNT(@标记ID) 指定某个有数据名的标记。",
  },
  {
    title: "SUM / AVERAGE / MIN / MAX",
    body: "SUM(\"粮食\") 对范围内同名标记的数字求和；AVERAGE（或 AVG）求平均，MIN / MAX 取最小 / 最大。遇到空值、文本或计算失败的公式会报错。",
  },
  {
    title: "ROUND 四舍五入",
    body: "ROUND(数值, 小数位) 按指定小数位四舍五入；小数位省略为 0。小数位范围 -15 到 15。例如 ROUND(10 / 3, 2) 得到 3.33。",
  },
  {
    title: "INT 向下取整",
    body: "INT(数值) 取不大于该数的最大整数。INT(1.9) = 1，INT(-1.1) = -2。和 ROUND 的区别是 INT 永远向下取整。",
  },
  {
    title: "ABS 绝对值",
    body: "ABS(数值) 返回去掉正负号的绝对值，例如 ABS(-3) = 3。",
  },
  {
    title: "previous 取上一期值",
    body: "previous() 取当前标记自己的上一期值；previous(@ID) 或 previous(@ID, 时间跨度) 取指定标记的上一期。时间跨度 1 是最高时间级（上一年），2 是第二级（上一月），留空取最短时间级（上一日）。找不到有效值为 0。",
  },
  {
    title: "引用 @ID 与数据名",
    body: "每个标记都有稳定引用 ID，公式里写作 @ID。编辑公式时单击正文里的其他标记可插入引用；带上可选数据名后，标记结果也能被 COUNT / SUM 按名称统计。",
  },
  {
    title: "范围（Scope）",
    body: "不设置范围时统计当前板块当前时间点的全部可见数据；用公式输入框下方的「范围」可以只选部分条目或整个板块。范围保存在该公式标记上。",
  },
  {
    title: "错误码与缺失引用",
    body: "常见错误：公式语法错误、#REF!（引用不存在）、#VALUE!（类型或数字不匹配）、#DIV/0!（除数 0）、#CYCLE!（循环引用）。输入框会实时把不存在的 @ID 标红并列出。",
  },
];

function renderFormulaHelpList(): void {
  formulaHelpList.replaceChildren();
  const tokens = formulaHelpSearch.value
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const scored: { title: string; body: string; score: number }[] = [];
  for (const entry of FORMULA_HELP_ENTRIES) {
    const haystack = `${entry.title} ${entry.body}`;
    let score = 0;
    let matched = true;
    for (const token of tokens) {
      const part = fuzzyScore(haystack, token);
      if (part === null) {
        matched = false;
        break;
      }
      score += part;
    }
    if (matched) scored.push({ ...entry, score });
  }
  if (tokens.length > 0) scored.sort((a, b) => a.score - b.score);
  if (scored.length === 0) {
    const empty = document.createElement("p");
    empty.className = "formula-help__empty";
    empty.textContent = "没有匹配的公式说明。";
    formulaHelpList.append(empty);
    return;
  }
  for (const entry of scored) {
    const article = document.createElement("article");
    article.className = "formula-help__entry";
    const title = document.createElement("h3");
    title.textContent = entry.title;
    const body = document.createElement("p");
    body.textContent = entry.body;
    article.append(title, body);
    formulaHelpList.append(article);
  }
}

function openFormulaHelpDialog(): void {
  formulaHelpSearch.value = "";
  renderFormulaHelpList();
  if (!formulaDialog.open) formulaDialog.showModal();
  formulaHelpSearch.focus();
}

/* ---------- 菜单 ---------- */

const ARCHIVE_ONLY_ACTIONS = new Set([
  "save-as",
  "save",
  "reveal",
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
    if (action === "reveal") {
      btn.disabled = !hasArchive || state.docPath === null;
      continue;
    }
    btn.disabled = ARCHIVE_ONLY_ACTIONS.has(action) && !hasArchive;
  }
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
    case "save-as":
      await saveDocumentAs();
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
    case "formula-help":
      openFormulaHelpDialog();
      break;
    case "manage-templates":
      openTemplateManager();
      break;
    case "reveal":
      if (state.docPath) {
        try {
          await revealFile(state.docPath);
        } catch (err) {
          console.error(err);
          showToast("打不开文件所在目录");
        }
      }
      break;
    default:
      break;
  }
}

async function backToPicker(): Promise<void> {
  if (!(await confirmDiscardCurrent("返回档案库"))) return;

  clearSuspendedCalendarEdit();
  if (!state.mapDirty) await flush();
  state.doc = null;
  state.docPath = null;
  state.savedSnapshot = "";
  state.mapDirty = false;
  resetPanes();
  state.selectedSectionId = null;
  state.drafts = [];
  state.entryJump = null;
  state.entryMenu = null;
  state.entryPicker = null;
  state.newSectionMenu = null;
  state.linkPicker = null;
  state.linkPickerTags = [];
  state.linkPreview = null;
  state.textMenu = null;
  clearMapSelection();
  clearMapUndoHistory();
  clearMapAnimationState();
  closeMapContextMenu();
  closeMapMarkerMenu();
  closeLinkDialog(false);
  closeTextContextMenu();
  closeTagPicker();
  closeMarkerEditor();
  closeLinkPreview();
  hidePendingJump();
  hideFormatToolbar();
  setScreen("picker");
  await refreshPicker();
}

function goToKeyframe(target: Stamp | undefined): void {
  if (!target) return;
  state.cursor = [...target];
  timeline.goTo(state.cursor);
  renderView();
}

function goFirst(): void {
  const doc = state.doc;
  if (!doc) return;
  goToKeyframe(activeTimelineKeyframes(doc)[0]);
}

function goLatest(): void {
  const doc = state.doc;
  if (!doc) return;
  const keyframes = activeTimelineKeyframes(doc);
  goToKeyframe(keyframes[keyframes.length - 1]);
}

function goAdjacentKeyframe(direction: -1 | 1): void {
  const doc = state.doc;
  if (!doc) return;
  const keyframes = activeTimelineKeyframes(doc);
  const target =
    direction > 0
      ? keyframes.find((stamp) => compareStamps(stamp, state.cursor) > 0)
      : [...keyframes].reverse().find((stamp) => compareStamps(stamp, state.cursor) < 0);
  goToKeyframe(target);
}

function quickNewEntry(): void {
  const doc = state.doc;
  if (!doc) return;

  const pane = activePane();
  const at = paneDisplayCursor(pane);

  state.tagFilter = [];
  if (doc.sections.length === 0) {
    const created = createBlankSection();
    if (created) addDraftEntry(created.id, activePane().id, at);
    return;
  }

  const sectionId =
    pane.sectionId && doc.sections.some((section) => section.id === pane.sectionId)
      ? pane.sectionId
      : doc.sections[0].id;
  if (pane.sectionId !== sectionId) {
    pane.sectionId = sectionId;
    pane.scrollTop = 0;
    pane.scrollReset = true;
  }

  const section = doc.sections.find((item) => item.id === sectionId);
  if (section?.kind === "map") {
    showToast("地图板块请在地图上右键 → 放置板块物件");
    return;
  }
  addDraftEntry(sectionId, pane.id, at);
}

/* ---------- 打开 / 另存为 ---------- */

async function openArchiveFromFile(): Promise<void> {
  if (!(await confirmDiscardCurrent("打开别的存档"))) return;

  const picked = await pickArchiveFile();
  if (!picked) return;

  const doc = await readArchiveFile(picked);
  if (!doc) {
    await askConfirm("这个文件不是有效的星空档案馆存档。", "知道了");
    return;
  }

  await openDocument(doc, picked);
  await touchRecentArchive(picked, doc);
  await refreshPicker();
  showToast("已打开存档");
}

/** 双击关联文件 / 命令行带参数启动时，直接打开那份存档。 */
async function openStartupFile(): Promise<void> {
  if (!isTauri) return;
  const path = await startupArchivePath();
  if (!path) return;

  const doc = await readArchiveFile(path);
  if (!doc) {
    await askConfirm(
      `打不开这个存档：\n${path}\n\n文件可能已被移动，或不是有效的星空档案馆存档。`,
      "知道了",
    );
    return;
  }

  await openDocument(doc, path);
  await touchRecentArchive(path, doc);
  await refreshPicker();
  showToast("已打开启动参数里的存档");
}

/* ---------- 事件 ---------- */

/** 拖进来的是文件？只拦文件拖入，别影响正文里拖文字/侧栏拖板块。 */
function isFileDrag(event: DragEvent): boolean {
  return event.dataTransfer !== null && Array.from(event.dataTransfer.types).includes("Files");
}

function bindEvents(): void {
  window.addEventListener(
    "pointermove",
    (event) => {
      lastPointerPosition.x = event.clientX;
      lastPointerPosition.y = event.clientY;
    },
    { passive: true },
  );

  markerEditorDone.addEventListener("click", () => void finalizeMarkerEditor());
  markerEditorClose.addEventListener("click", () => closeMarkerEditor());
  markerEditorEl
    .querySelector<HTMLElement>(".marker-editor__head")
    ?.addEventListener("pointerdown", beginMarkerEditorDrag);

  markerDataNameInput.addEventListener("focus", showMarkerDataSuggestions);
  markerDataNameInput.addEventListener("input", () => {
    markerEditorStatus.hidden = true;
    showMarkerDataSuggestions();
  });
  markerDataNameInput.addEventListener("blur", () => {
    window.setTimeout(() => {
      if (document.activeElement !== markerDataNameInput) markerDataSuggestions.hidden = true;
    }, 0);
  });
  markerContentInput.addEventListener("input", () => {
    markerEditorStatus.hidden = true;
    const active = state.markerEditor;
    const kind = markerContentIsFormula() ? "calc" : "data";
    if (active && active.kind !== kind) {
      active.kind = kind;
      syncMarkerEditorMode(kind);
    }
    if (kind === "calc") updateMarkerEditorReferenceError();
    else {
      markerEditorReferenceError.hidden = true;
      markerContentInput.classList.remove("has-missing-reference");
    }
  });

  for (const input of [markerDataNameInput, markerContentInput]) {
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      void finalizeMarkerEditor();
    });
  }

  markerScopeBtn.addEventListener("click", () => {
    const active = state.markerEditor;
    if (!active || active.kind !== "calc") return;
    markerScopePanel.hidden = !markerScopePanel.hidden;
    if (!markerScopePanel.hidden) {
      positionMarkerEditor(active.anchor);
    }
  });

  // 编辑公式时，单击正文里的其他标记 = 插入引用 ID；点外面 = 退出并校验。
  document.addEventListener(
    "pointerdown",
    (event) => {
      const active = state.markerEditor;
      if (!active || event.button !== 0) return;
      if (document.querySelector("dialog[open]")) return;

      const target = event.target as Element | null;
      if (!target) return;
      if (markerEditorEl.contains(target) || target.closest("#context-menu")) return;

      const markerChip = target.closest<HTMLElement>(".inline-marker");
      if (markerContentIsFormula() && markerChip) {
        const id = markerChip.dataset.markerId;
        if (id) {
          event.preventDefault();
          event.stopPropagation();
          insertMarkerReference(id);
        }
        return;
      }

      const doc = state.doc;
      let marker: InlineMarker | undefined;
      let error: string | null = "档案不存在";
      if (doc) {
        marker = buildMarkerFromEditor(active);
        error = validateMarkerFormat(marker, markerLevelCount(doc));
      }

      if (!error && marker) {
        // 格式没问题就可以先把结果落到草稿里；点在时间轴/保存按钮等版面外控件时，
        // 这次点击继续生效，不必为了提交标记而多点一次。
        const committed = commitMarkerEditor(active, marker);
        if (target.closest("#board")) {
          event.preventDefault();
          event.stopPropagation();
        }
        if (!committed) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      void finalizeMarkerEditor();
    },
    true,
  );

  boardEl.addEventListener("dblclick", (event) => {
    const target = event.target as Element | null;
    const chip = target?.closest<HTMLElement>(".inline-marker");
    if (!chip) return;
    event.preventDefault();
    event.stopPropagation();
    if (state.markerEditor) return;
    openMarkerEditorForChip(chip);
  });

  btnNewArchive.addEventListener("click", openArchiveDialog);
  btnClearMissing.addEventListener("click", () => void cleanMissingRecent());
  mapEntryReplaceBtn.addEventListener("click", () => void replaceMapEntryImage());
  mapEntryCancelBtn.addEventListener("click", closeMapEntryDialog);
  mapEntrySaveBtn.addEventListener("click", saveMapEntryDialog);
  mapEntryRemoveBtn.addEventListener("click", () => void removeMapEntryAtCursor());
  mapEntryDeleteBtn.addEventListener("click", () => void deleteMapEntryForever());
  mapEntryDialog.addEventListener("close", () => {
    state.mapEntry = null;
  });
  mapEntryDialog.addEventListener("cancel", () => {
    state.mapEntry = null;
  });

  mapContextPlaceBtn.addEventListener("click", () => {
    const target = mapContextTarget;
    if (!target) return;
    closeMapContextMenu();
    openMapPlaceDialog(target.sectionId, target.at, target.x, target.y);
  });

  mapMarkerMenu.addEventListener("click", (event) => {
    const element = event.target as Element | null;
    const toggle = element?.closest<HTMLButtonElement>(
      ".map-marker-menu__item > .map-marker-menu__toggle",
    );
    if (toggle) {
      event.preventDefault();
      event.stopPropagation();
      const item = toggle.parentElement;
      for (const other of mapMarkerMenu.querySelectorAll<HTMLElement>(
        ".map-marker-menu__item.is-open",
      )) {
        if (other !== item) other.classList.remove("is-open");
      }
      item?.classList.toggle("is-open");
      return;
    }

    const layerButton = element?.closest<HTMLButtonElement>("[data-marker-layer]");
    if (layerButton) {
      if (layerButton.disabled) return;
      const target = mapMarkerMenuTarget;
      const action = layerButton.dataset.markerLayer;
      closeMapMarkerMenu();
      if (target && action) adjustMapObjectLayer(target, action);
      return;
    }

    const actionButton = element?.closest<HTMLButtonElement>("[data-marker-action]");
    if (!actionButton || actionButton.disabled) return;
    const target = mapMarkerMenuTarget;
    const action = actionButton.dataset.markerAction;
    closeMapMarkerMenu();
    if (!target || !action) return;
    if (action === "delete-keyframe") void deleteMapObjectKeyframe(target);
    else if (action === "delete") void deleteMapObjectEntry(target);
    else if (action === "toggle-label") toggleMapObjectLabel(target);
  });

  mapMarkerMenu.addEventListener("mouseleave", () => {
    for (const item of mapMarkerMenu.querySelectorAll<HTMLElement>(
      ".map-marker-menu__item.is-open",
    )) {
      item.classList.remove("is-open");
    }
  });

  avatarDialogCancel.addEventListener("click", () => sectionAvatarDialog.close());
  avatarDialogSave.addEventListener("click", () => void saveSectionAvatar());
  avatarClearBtn.addEventListener("click", clearSectionAvatar);
  sectionAvatarDialog.addEventListener("close", () => {
    avatarEditor = null;
    avatarPan = null;
    avatarCropViewport.classList.remove("is-panning");
    avatarCropImg.removeAttribute("src");
    delete avatarCropImg.dataset.sourceId;
  });
  avatarCropViewport.addEventListener(
    "wheel",
    (event) => {
      const editor = avatarEditor;
      const source = editor ? selectedAvatarSource(editor) : null;
      if (!editor || !source) return;
      event.preventDefault();
      event.stopPropagation();

      const rect = avatarCropViewport.getBoundingClientRect();
      if (rect.width <= 0) return;
      const mx = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const my = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
      const minSide = Math.max(1, Math.min(source.image.width, source.image.height));
      const oldSide = editor.crop.size * minSide;
      const sourceX = editor.crop.x * source.image.width - oldSide / 2 + mx * oldSide;
      const sourceY = editor.crop.y * source.image.height - oldSide / 2 + my * oldSide;
      const factor = Math.exp(-event.deltaY * 0.0015);
      const nextSize = Math.min(
        1,
        Math.max(AVATAR_MIN_CROP, editor.crop.size / factor),
      );
      const nextSide = nextSize * minSide;
      editor.crop.size = nextSize;
      editor.crop.x =
        (sourceX + (0.5 - mx) * nextSide) / source.image.width;
      editor.crop.y =
        (sourceY + (0.5 - my) * nextSide) / source.image.height;
      clampAvatarCrop(editor.crop, source.image);
      renderAvatarCrop();
    },
    { passive: false },
  );
  avatarCropViewport.addEventListener("dblclick", (event) => {
    const editor = avatarEditor;
    if (!editor) return;
    event.preventDefault();
    editor.crop = { x: 0.5, y: 0.5, size: 1 };
    renderAvatarCrop();
  });
  avatarCropViewport.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const editor = avatarEditor;
    const source = editor ? selectedAvatarSource(editor) : null;
    if (!editor || !source) return;
    event.preventDefault();

    const minSide = Math.max(1, Math.min(source.image.width, source.image.height));
    avatarPan = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      cropX: editor.crop.x,
      cropY: editor.crop.y,
      sidePx: editor.crop.size * minSide,
      viewportWidth: Math.max(1, avatarCropViewport.clientWidth),
      imageWidth: source.image.width,
      imageHeight: source.image.height,
    };
    avatarCropViewport.classList.add("is-panning");
    try {
      avatarCropViewport.setPointerCapture(event.pointerId);
    } catch {
      // 不支持指针捕获时窗口级监听仍可兜底
    }
  });
  window.addEventListener("pointermove", (event) => {
    const pan = avatarPan;
    const editor = avatarEditor;
    if (!pan || !editor || event.pointerId !== pan.pointerId) return;
    const source = selectedAvatarSource(editor);
    if (!source) return;
    event.preventDefault();
    editor.crop.x =
      pan.cropX -
      ((event.clientX - pan.startX) * (pan.sidePx / pan.viewportWidth)) /
        pan.imageWidth;
    editor.crop.y =
      pan.cropY -
      ((event.clientY - pan.startY) * (pan.sidePx / pan.viewportWidth)) /
        pan.imageHeight;
    clampAvatarCrop(editor.crop, source.image);
    renderAvatarCrop();
  });
  const endAvatarPan = (event: PointerEvent): void => {
    if (!avatarPan || event.pointerId !== avatarPan.pointerId) return;
    avatarPan = null;
    avatarCropViewport.classList.remove("is-panning");
  };
  window.addEventListener("pointerup", endAvatarPan);
  window.addEventListener("pointercancel", endAvatarPan);

  imagePreviewClose.addEventListener("click", () => imagePreviewDialog.close());
  imagePreviewDialog.addEventListener("close", () => {
    imagePreviewImg.removeAttribute("src");
    imagePreviewView = null;
    imagePreviewPan = null;
    imagePreviewViewport.classList.remove("is-panning");
  });
  imagePreviewViewport.addEventListener(
    "wheel",
    (event) => {
      const view = imagePreviewView;
      if (!view) return;
      event.preventDefault();
      event.stopPropagation();

      const rect = imagePreviewViewport.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const imageX = (px - view.x) / view.zoom;
      const imageY = (py - view.y) / view.zoom;

      const fit = Math.min(
        imagePreviewViewport.clientWidth / view.imageWidth,
        imagePreviewViewport.clientHeight / view.imageHeight,
      );
      const minZoom = Math.max(fit * 0.96, 0.01);
      const maxZoom = Math.max(fit * 12, 0.5);
      const factor = Math.exp(-event.deltaY * 0.0015);
      const next = Math.min(maxZoom, Math.max(minZoom, view.zoom * factor));

      view.zoom = next;
      view.x = px - imageX * next;
      view.y = py - imageY * next;
      clampImagePreviewView(view);
      applyImagePreviewView(view);
    },
    { passive: false },
  );
  imagePreviewViewport.addEventListener("dblclick", (event) => {
    event.preventDefault();
    resetImagePreviewView();
  });
  imagePreviewViewport.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const view = imagePreviewView;
    if (!view) return;
    event.preventDefault();
    imagePreviewPan = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: view.x,
      originY: view.y,
    };
    imagePreviewViewport.classList.add("is-panning");
    try {
      imagePreviewViewport.setPointerCapture(event.pointerId);
    } catch {
      // 不支持指针捕获时窗口级监听仍可兜底
    }
  });
  window.addEventListener("pointermove", (event) => {
    const pan = imagePreviewPan;
    const view = imagePreviewView;
    if (!pan || !view || event.pointerId !== pan.pointerId) return;
    event.preventDefault();
    view.x = pan.originX + event.clientX - pan.startX;
    view.y = pan.originY + event.clientY - pan.startY;
    clampImagePreviewView(view);
    applyImagePreviewView(view);
  });
  const endImagePreviewPan = (event: PointerEvent): void => {
    if (!imagePreviewPan || event.pointerId !== imagePreviewPan.pointerId) return;
    imagePreviewPan = null;
    imagePreviewViewport.classList.remove("is-panning");
  };
  window.addEventListener("pointerup", endImagePreviewPan);
  window.addEventListener("pointercancel", endImagePreviewPan);
  window.addEventListener("resize", () => {
    if (!imagePreviewDialog.open || !imagePreviewView) return;
    clampImagePreviewView(imagePreviewView);
    applyImagePreviewView(imagePreviewView);
  });
  frozenTimeCloseBtn.addEventListener("click", closeFrozenTimePopover);
  frozenTimeZoomOut.addEventListener("click", () => frozenTimeline?.zoom(-1));
  frozenTimeZoomIn.addEventListener("click", () => frozenTimeline?.zoom(1));
  frozenTimePopover.addEventListener("toggle", (event) => {
    if (event.newState === "open") return;
    if (frozenTimePopover.matches(":popover-open")) return;
    state.frozenTime = null;
  });
  btnCheckUpdate.addEventListener("click", () => void checkForUpdates());
  btnOpenArchive.addEventListener("click", () => void openArchiveFromFile());
  window.addEventListener("focus", () => {
    if (!screenPicker.hidden) void refreshPicker();
  });
  archiveCancel.addEventListener("click", () => archiveDialog.close());
  archiveDialog.addEventListener("close", () => {
    restoreCalendarEditorBody();
    calendarNewArchive = false;
    calendarDraft = null;
  });
  archiveForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitArchiveForm();
  });

  matchLeftAdd.addEventListener("click", () => addMatchSlot("left"));
  matchRightAdd.addEventListener("click", () => addMatchSlot("right"));
  matchAutoBtn.addEventListener("click", autoMatchCurrentDialog);
  matchClearBtn.addEventListener("click", () => {
    if (!state.match) return;
    state.match.links.clear();
    state.match.selected = null;
    renderMatchDialog();
  });
  matchCancelBtn.addEventListener("click", closeMatchDialog);
  matchImportBtn.addEventListener("click", () => void applyMatchImport());
  // Esc：让原生 dialog 自己关闭，只清状态（close 事件里也会清）。
  matchDialog.addEventListener("cancel", () => {
    state.match = null;
  });
  matchDialog.addEventListener("close", () => {
    state.match = null;
  });
  btnBack.addEventListener("click", () => {
    void backToPicker();
  });

  sectionSearchEl.addEventListener("input", () => {
    state.sectionQuery = sectionSearchEl.value;
    renderSidebarOnly();
  });

  // 右键板块行：选中它并弹出自己的菜单（顺带屏蔽 WebView2 原生菜单）。
  sectionListEl.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    const row = (event.target as HTMLElement).closest<HTMLElement>(".section-link");
    closeTextContextMenu();
    closeSectionMenu();
    closeSectionContextMenu();

    const sectionId = row?.dataset.sectionId;
    if (!row || !sectionId) return;

    state.selectedSectionId = sectionId;
    syncSectionSelectionStyles();
    openSectionContextMenu(sectionId, event.clientX, event.clientY);
  });

  sectionContextMenu.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      "[data-section-context-action]",
    );
    if (!button) return;

    const sectionId = sectionContextId;
    const action = button.dataset.sectionContextAction;
    closeSectionContextMenu();
    if (!sectionId || !action) return;

    if (action === "open") selectSection(sectionId);
    else if (action === "duplicate") copySection(sectionId);
    else if (action === "delete") {
      const section = state.doc?.sections.find((item) => item.id === sectionId);
      if (section) void deleteSection(section);
    }
  });

  window.addEventListener("resize", closeSectionContextMenu);
  window.addEventListener("resize", closeMapContextMenu);
  window.addEventListener("resize", closeMapMarkerMenu);
  window.addEventListener("resize", closeTimelineContextMenu);
  window.addEventListener("blur", () => {
    if (paneSplitDrag) cleanupPaneSplit();
    if (mapMarkerDrag) cleanupMapMarkerDrag();
    if (mapTransformDrag) onMapTransformCancel();
    if (mapPanDrag) endMapPan();
    if (splitDividerDrag) endSplitDividerDrag();
    if (avatarPan) {
      avatarPan = null;
      avatarCropViewport.classList.remove("is-panning");
    }
    closeMapContextMenu();
    closeMapMarkerMenu();
  });

  // tauri.conf.json 关掉了 WebView2 原生拖放处理器，HTML5 拖拽才能用；
  // 对文件拖入做兜底，避免 WebView 直接导航到文件。
  document.addEventListener("dragover", (event) => {
    if (isFileDrag(event)) event.preventDefault();
  });
  document.addEventListener("drop", (event) => {
    if (isFileDrag(event)) event.preventDefault();
  });

  // 把侧栏里的板块拖进某个分屏：松开即在该分屏打开。
  const highlightDropPane = (target: HTMLElement | null): void => {
    for (const paneEl of boardEl.querySelectorAll<HTMLElement>(".pane")) {
      paneEl.classList.toggle("is-section-drop-target", paneEl === target);
    }
  };
  const dropPaneFromEvent = (event: DragEvent): HTMLElement | null => {
    const target = event.target as Element | null;
    return target?.closest<HTMLElement>(".pane") ?? null;
  };

  boardEl.addEventListener("dragenter", (event) => {
    if (!draggingSectionId) return;
    event.preventDefault();
    highlightDropPane(dropPaneFromEvent(event));
  });
  boardEl.addEventListener("dragover", (event) => {
    if (!draggingSectionId) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    highlightDropPane(dropPaneFromEvent(event));
  });
  boardEl.addEventListener("dragleave", (event) => {
    if (!draggingSectionId) return;
    if (event.relatedTarget instanceof Node && boardEl.contains(event.relatedTarget)) return;
    highlightDropPane(null);
  });
  boardEl.addEventListener("drop", (event) => {
    if (!draggingSectionId) return;
    event.preventDefault();
    event.stopPropagation();
    const sectionId = draggingSectionId;
    const paneEl = dropPaneFromEvent(event);
    const paneId = paneEl?.dataset.paneId;
    finishSectionDrag();
    if (paneId) openSectionInPane(paneId, sectionId);
    else selectSection(sectionId);
  });

  btnAddSection.addEventListener("click", (event) => {
    event.stopPropagation();
    openNewSectionMenu(btnAddSection);
  });
  btnSaveArchive.addEventListener("click", () => void saveEverything());

  archiveUnitsEl.addEventListener("click", openCalendarDialog);
  calendarCancelBtn.addEventListener("click", () => calendarDialog.close());
  calendarDialog.addEventListener("close", () => {
    if (calendarSuspended) return;
    calendarDraft = null;
    calendarDeletePlan = null;
  });
  calendarForm.addEventListener("submit", (event) => {
    event.preventDefault();
    applyCalendarSettings();
  });
  calendarDeleteDialog.addEventListener("close", () => {
    if (!calendarSuspended) calendarDeletePlan = null;
  });
  calendarDeleteForm.addEventListener("submit", (event) => {
    event.preventDefault();
    confirmCalendarDeletion();
  });
  calendarDeleteCancelBtn.addEventListener("click", () => calendarDeleteDialog.close());
  calendarResumePrevBtn.addEventListener("click", () => {
    if (!calendarDeletePlan) return;
    jumpToCalendarDeletion(calendarResumeIndex - 1);
  });
  calendarResumeNextBtn.addEventListener("click", () => {
    if (!calendarDeletePlan) return;
    jumpToCalendarDeletion(calendarResumeIndex + 1);
  });
  calendarResumeReturnBtn.addEventListener("click", resumeCalendarSettings);
  calendarResumeDiscardBtn.addEventListener("click", () => {
    void discardSuspendedCalendarEdit();
  });
  hiddenDialog.addEventListener("close", () => {
    calendarDraft = null;
  });
  hiddenForm.addEventListener("submit", (event) => {
    event.preventDefault();
    applyHiddenSettings();
  });
  hiddenCancelBtn.addEventListener("click", () => hiddenDialog.close());
  timelineSectionEl.addEventListener("contextmenu", (event) => {
    if (!state.doc) return;
    event.preventDefault();
    event.stopPropagation();
    openTimelineContextMenu(event.clientX, event.clientY);
  });
  timelineContextHiddenBtn.addEventListener("click", () => {
    closeTimelineContextMenu();
    openHiddenDialog();
  });
  calendarTabBasicEl.addEventListener("click", () => setCalendarTab("basic"));
  calendarTabAdvancedEl.addEventListener("click", () => setCalendarTab("advanced"));
  calendarTabTemplateEl.addEventListener("click", () => setCalendarTab("template"));
  calendarBasicAddUnitEl.addEventListener("click", () => {
    const draft = calendarDraft;
    if (!draft) return;
    draft.units.push({ label: "级", max: null });
    renderCalendarDialog();
  });
  calendarBceEl.addEventListener("change", () => {
    const draft = calendarDraft;
    if (!draft) return;
    draft.time.bce = calendarBceEl.checked;
    updateCalendarErrors();
  });
  calendarStartEl.addEventListener("input", () => {
    const draft = calendarDraft;
    if (!draft) return;
    draft.time.start = parseNullableNumber(calendarStartEl.value);
    updateCalendarErrors();
  });
  calendarEndEnabledEl.addEventListener("change", () => {
    const draft = calendarDraft;
    if (!draft) return;
    draft.endEnabled = calendarEndEnabledEl.checked;
    if (draft.endEnabled) {
      draft.time.end =
        parseNullableNumber(calendarEndEl.value) ?? draft.time.start ?? 1;
    } else {
      draft.time.end = null;
    }
    renderCalendarHeader();
    updateCalendarErrors();
  });
  calendarEndEl.addEventListener("input", () => {
    const draft = calendarDraft;
    if (!draft || !draft.endEnabled) return;
    draft.time.end = parseNullableNumber(calendarEndEl.value);
    updateCalendarErrors();
  });
  calendarAddHiddenEl.addEventListener("click", () => {
    const draft = calendarDraft;
    if (!draft) return;
    const text = formatDraftStamp(calendarDraftUnits(), draft.time, state.cursor, "");
    draft.hiddenDrafts.push({ fromText: text, toText: text });
    renderCalendarHidden();
    updateHiddenErrors();
  });

  timelineCursorEl.addEventListener("click", openJumpDialog);
  jumpCancelBtn.addEventListener("click", () => jumpDialog.close());
  jumpDialog.addEventListener("close", () => {
    jumpErrorEl.hidden = true;
    jumpErrorEl.textContent = "";
    jumpStamp = null;
    jumpColumns = [];
    jumpColumnEls = [];
    jumpWheelsEl.replaceChildren();
    if (jumpRefreshTimer !== null) window.clearTimeout(jumpRefreshTimer);
    jumpRefreshTimer = null;
    jumpRefreshStart = null;
    for (const timer of jumpRecenterTimers.values()) window.clearTimeout(timer);
    jumpRecenterTimers.clear();
    jumpDraggingColumns.clear();
  });
  jumpForm.addEventListener("submit", (event) => {
    event.preventDefault();
    submitJumpDialog();
  });

  btnZoomIn.addEventListener("click", () => timeline.zoom(1));
  btnZoomOut.addEventListener("click", () => timeline.zoom(-1));
  btnFit.addEventListener("click", () => timeline.fit());
  btnNavFirst.addEventListener("click", goFirst);
  btnNavPrev.addEventListener("click", () => goAdjacentKeyframe(-1));
  btnNavNext.addEventListener("click", () => goAdjacentKeyframe(1));
  btnNavLast.addEventListener("click", goLatest);

  aboutClose.addEventListener("click", () => aboutDialog.close());
  formulaHelpClose.addEventListener("click", () => formulaDialog.close());
  formulaHelpSearch.addEventListener("input", renderFormulaHelpList);
  templateNewBtn.addEventListener("click", createBlankTemplate);
  templateCloseBtn.addEventListener("click", () => templateDialog.close());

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
      closeSectionContextMenu();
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
    else if (action === "map") createMapSection();
    else if (action === "import") void importNewSection();
    else if (action === "template") {
      const templateId = button.dataset.templateId;
      if (templateId) createSectionFromTemplate(templateId);
    }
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
    const at = state.entryMenu?.at;
    const action = button.dataset.entryAction;
    closeEntryMenu();
    if (!entryId || !action || !at) return;
    void runEntryMenuAction(entryId, action, [...at]);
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
    const at = state.sectionMenu?.at ?? state.cursor;
    closeSectionMenu();
    if (!section) return;

    switch (button.dataset.sectionAction) {
      case "map-background":
        void importMapBackground(section, [...at]);
        break;
      case "map-keyframe":
        addMapBackgroundKeyframe(section, [...at]);
        break;
      case "map-delete-keyframe":
        deleteMapBackgroundKeyframe(section, [...at]);
        break;
      case "map-export":
        void exportMapPng(section, at);
        break;
      case "import":
        void importIntoSection(section, [...at]);
        break;
      case "export":
        void exportSection(section, [...at]);
        break;
      case "add-keyframe":
        addSectionKeyframes(section.id, [...at]);
        break;
      case "save-template":
        void saveCurrentSectionAsTemplate(section.id, [...at]);
        break;
      case "clear-keyframes":
        void clearSectionKeyframes(section, [...at]);
        break;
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
      closeMapContextMenu();
      closeMapMarkerMenu();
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
    if (frozenTimePopover.matches(":popover-open")) {
      if (state.frozenTime?.trigger.isConnected) positionFrozenTimePopover();
      else closeFrozenTimePopover();
    }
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
  linkOpenBtn.addEventListener("dragstart", (event) => {
    const sectionId = state.linkPreview?.sectionId;
    if (!sectionId) {
      event.preventDefault();
      return;
    }
    linkSectionDrag = true;
    clearLinkPreviewTimer();
    draggingSectionId = sectionId;
    document.body.classList.add("is-section-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", sectionId);
    }
  });
  linkOpenBtn.addEventListener("dragend", () => {
    finishSectionDrag();
    if (!state.linkPreview?.pinned) scheduleLinkPreviewClose();
  });
  linkOpenBtn.addEventListener("click", () => {
    if (Date.now() - lastSectionDragAt < 250) return;
    const preview = state.linkPreview;
    if (preview) jumpToSection(preview.sectionId, paneIdForElement(preview.anchor));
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
    const marker = target?.closest<HTMLElement>(".inline-marker") ?? null;

    openTextContextMenu(event.clientX, event.clientY, {
      editor,
      start: selection?.start ?? length,
      end: selection?.end ?? length,
      link: link && editor.element.contains(link) ? link : null,
      tag: tag && editor.element.contains(tag) ? tag : null,
      marker: marker && editor.element.contains(marker) ? marker : null,
      range: editor.captureSelectionRange(),
    });
  });

  boardEl.addEventListener("contextmenu", (event) => {
    const target = event.target as Element | null;
    const viewport = target?.closest<HTMLElement>(".map-viewport");
    const paneEl = target?.closest<HTMLElement>(".pane");
    const doc = state.doc;
    if (!viewport || !paneEl || !doc) return;

    const pane = state.panes.find((item) => item.id === paneEl.dataset.paneId);
    const section = doc.sections.find((item) => item.id === pane?.sectionId);
    if (!pane || !section || section.kind !== "map") return;

    const marker = target?.closest<HTMLElement>(
      ".map-marker--section[data-entry-id]",
    );
    if (marker) {
      const entryId = marker.dataset.entryId;
      if (!entryId) return;
      event.preventDefault();
      closeTextContextMenu();
      closeSectionContextMenu();
      closeSectionMenu();
      closeNewSectionMenu();
      closeMapContextMenu();
      closeLinkPreview();
      setActivePane(pane.id);
      setMapSelection(pane.id, section.id, entryId);
      viewport.focus({ preventScroll: true });
      openMapMarkerMenu({
        paneId: pane.id,
        sectionId: section.id,
        entryId,
        at: [...paneDisplayCursor(pane)],
        x: event.clientX,
        y: event.clientY,
        targetName:
          marker.querySelector<HTMLElement>(".map-marker__label")?.textContent?.trim() ||
          "板块物件",
      });
      return;
    }

    const world = viewport.querySelector<HTMLElement>(".map-world");
    if (!world) return;

    const rect = world.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    event.preventDefault();
    closeTextContextMenu();
    closeSectionContextMenu();
    closeSectionMenu();
    closeNewSectionMenu();
    closeLinkPreview();
    closeMapMarkerMenu();

    openMapContextMenu(
      {
        sectionId: section.id,
        at: [...paneDisplayCursor(pane)],
        x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
        y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
      },
      event.clientX,
      event.clientY,
    );
  });

  boardEl.addEventListener("mouseover", (event) => {
    if (
      !contextMenu.hidden ||
      !mapContextMenu.hidden ||
      !mapMarkerMenu.hidden ||
      linkDialog.open
    ) {
      return;
    }

    const target = event.target as Element | null;
    const hit = linkPreviewHit(target);
    if (!hit || !boardEl.contains(hit.root)) return;
    if (
      hit.root.classList.contains("map-marker") &&
      (mapMarkerDrag ||
        mapTransformDrag ||
        mapPanDrag ||
        performance.now() < mapPreviewSuppressedUntil)
    ) {
      return;
    }

    clearLinkPreviewTimer();
    if (state.linkPreview?.pinned) return;

    if (state.linkPreview?.sectionId === hit.sectionId) {
      state.linkPreview.anchor = hit.anchor;
      positionLinkPreview(hit.anchor);
      return;
    }

    linkPreviewTimer = window.setTimeout(() => {
      linkPreviewTimer = undefined;
      showLinkPreview(hit.sectionId, hit.anchor);
    }, 250);
  });

  boardEl.addEventListener("mouseout", (event) => {
    const target = event.target as Element | null;
    const hit = linkPreviewHit(target);
    if (!hit) return;

    const related = event.relatedTarget as Node | null;
    if (related && (hit.root.contains(related) || linkPreview.contains(related))) return;
    scheduleLinkPreviewClose();
  });

  boardEl.addEventListener("mousedown", (event) => {
    const target = event.target as Element | null;
    const hit = linkPreviewHit(target);
    if (!hit) return;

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
    jumpToSection(sectionId, paneIdForElement(link));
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
    if (!sectionContextMenu.hidden && !sectionContextMenu.contains(target)) {
      closeSectionContextMenu();
    }
    if (!mapContextMenu.hidden && !mapContextMenu.contains(target)) {
      closeMapContextMenu();
    }
    if (!mapMarkerMenu.hidden && !mapMarkerMenu.contains(target)) {
      closeMapMarkerMenu();
    }
    if (!timelineContextMenu.hidden && !timelineContextMenu.contains(target)) {
      closeTimelineContextMenu();
    }
    if (mapSelection) {
      const targetElement = target instanceof Element ? target : null;
      if (
        !targetElement?.closest(".map-viewport") &&
        !targetElement?.closest(".map-marker-menu") &&
        !targetElement?.closest("dialog")
      ) {
        clearMapSelection();
      }
    }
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
    // 模态对话框打开时，全局快捷键（End/方向键/Ctrl+N…）不要动到后面的版面和游标。
    if (document.querySelector("dialog[open]")) return;
    if (event.isComposing) return;

    if (state.markerEditor) {
      if (event.key === "Escape") {
        event.preventDefault();
        void finalizeMarkerEditor();
        return;
      }
      if (event.ctrlKey && (event.key === "s" || event.key === "S")) {
        event.preventDefault();
        void (async () => {
          if (await finalizeMarkerEditor()) await saveEverything();
        })();
        return;
      }
      // 编辑气泡打开时其余全局快捷键（End/方向键/Ctrl+O/Ctrl+N 等）不碰时间轴和版面。
      return;
    }

    if (event.key === "Escape") {
      closeTextContextMenu();
      closeTagPicker();
      closeLinkPreview();
      closeSectionContextMenu();
      closeMapContextMenu();
      closeMapMarkerMenu();
      closeTimelineContextMenu();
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
    if (event.ctrlKey && event.shiftKey && (event.key === "s" || event.key === "S")) {
      event.preventDefault();
      void saveDocumentAs();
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
    // 全局操作（标记、关键帧、地图物件）的撤回优先于输入框的原生撤销；
    // 一旦之后又输入了普通文字，历史快照不再等于当前状态，Ctrl+Z 会退回原生文字撤销。
    if (
      event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      (event.key === "z" || event.key === "Z") &&
      canUndoGlobalAction()
    ) {
      event.preventDefault();
      undoMapAction();
      return;
    }
    if (typing) return;

    if (
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      event.key.toLowerCase() === "i" &&
      lastPointerPosition.x >= 0 &&
      lastPointerPosition.y >= 0 &&
      !mapMarkerDrag &&
      !mapTransformDrag &&
      !mapPanDrag
    ) {
      event.preventDefault();
      addKeyframeAtPointer(lastPointerPosition.x, lastPointerPosition.y);
      return;
    }

    if (
      event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey &&
      (event.key === "z" || event.key === "Z") &&
      !mapMarkerDrag &&
      !mapTransformDrag &&
      !mapPanDrag
    ) {
      if (undoMapAction()) {
        event.preventDefault();
        return;
      }
    }

    if (
      event.key === "Delete" &&
      mapSelection &&
      state.activePaneId === mapSelection.paneId &&
      !mapMarkerDrag &&
      !mapTransformDrag
    ) {
      event.preventDefault();
      void deleteSelectedMapObject();
      return;
    }

    // 地图视口：WASD 平移当前活动分屏里的地图（不占用时间轴的左右键）。
    if (!event.ctrlKey && !event.altKey && !event.metaKey) {
      const key = event.key.toLowerCase();
      if (key === "w" || key === "a" || key === "s" || key === "d") {
        const step = event.shiftKey ? 180 : 90;
        const dx = key === "a" ? -step : key === "d" ? step : 0;
        const dy = key === "w" ? -step : key === "s" ? step : 0;
        if (panActiveMap(dx, dy)) {
          event.preventDefault();
          return;
        }
      }
    }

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
  refreshTemplates();
  renderUndoMenu();

  await refreshPicker();
  setScreen("picker");

  if (isTauri) {
    void listen<string>("open-file", async (event) => {
      if (!(await confirmDiscardCurrent("打开别的存档"))) return;

      const doc = await readArchiveFile(event.payload);
      if (!doc) {
        await askConfirm("这个文件不是有效的星空档案馆存档。", "知道了");
        return;
      }

      await openDocument(doc, event.payload);
      await touchRecentArchive(event.payload, doc);
      await refreshPicker();
      showToast("已打开存档");
    });

    void getCurrentWindow().onCloseRequested(async (event) => {
      // 已经在退出流程里：放行（正常走不到，退出用的是 destroy）
      if (closing) return;

      // 统一先拦住：退出前把防抖中的改动写完，避免「刚打完字就关」丢掉最后一笔
      event.preventDefault();

      if (state.markerEditor) {
        const closed = await finalizeMarkerEditor();
        if (!closed) return;
      }

      let skipFlush = false;
      if (hasUnsavedChanges()) {
        const choice = await askChoice(
          "当前档案还有未保存的改动，关闭前要保存吗？",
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
          // 未命名档案会先弹保存位置；取消或写盘失败就不关窗
          if (!(await saveEverything())) return;
        } else {
          state.drafts = [];
          state.mapDirty = false;
          skipFlush = true;
        }
      }

      closing = true;

      try {
        // 落盘最多等 1.5 秒：即使写文件卡住，也不能让窗口关不掉
        if (!skipFlush) {
          await Promise.race([
            flush(),
            new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
          ]);
        }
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

  aboutVersions.textContent = `${APP_VERSION} · 存档格式 v8 · Tauri 2 · Vite 8 · TypeScript`;
}

void boot();
