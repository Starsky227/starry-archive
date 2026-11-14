/**
 * 应用主控：档案库 ↔ 档案主页，时间轴游标驱动整个版面。
 *
 * 数据流：任何改动 → 不可变的 ArchiveDoc → 立刻投影出「当前时间点的版面」→ 渲染；
 * 落盘是防抖的，界面不等 IO。
 */

import {
  addEntry,
  addSection,
  findEntry,
  newArchive,
  removeEntryAt,
  removeSection,
  saveRevision,
  togglePinnedTag,
  updateSection,
} from "./domain/mutations.ts";
import {
  collectTags,
  entryHistory,
  keyframeStamps,
  projectSections,
  revisionAt,
  type ProjectedEntry,
  type ProjectedSection,
} from "./domain/project.ts";
import {
  UNIT_PRESETS,
  compareStamps,
  createAxis,
  defaultUnits,
  formatStamp,
  stepStamp,
  type TimeAxis,
} from "./domain/time.ts";
import type { ArchiveDoc, Section, SectionKind, Stamp, TimeUnit } from "./domain/types.ts";
import { Timeline } from "./ui/timeline.ts";
import {
  archiveStorageDir,
  listStoredArchives,
  readArchiveDoc,
  removeArchiveDoc,
  writeArchiveDoc,
  type StoredArchive,
} from "./storage.ts";

/* ---------- 取元素 ---------- */

function must<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`页面缺少元素：${selector}`);
  return el;
}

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
const btnAddEntry = must<HTMLButtonElement>("#btn-add-entry");

const timelineCursorEl = must<HTMLElement>("#timeline-cursor");
const timelineModeEl = must<HTMLElement>("#timeline-mode");
const btnLatest = must<HTMLButtonElement>("#btn-latest");
const btnZoomIn = must<HTMLButtonElement>("#btn-zoom-in");
const btnZoomOut = must<HTMLButtonElement>("#btn-zoom-out");

const pinnedTagsEl = must<HTMLElement>("#pinned-tags");
const allTagsEl = must<HTMLElement>("#all-tags");
const sectionListEl = must<HTMLUListElement>("#section-list");
const boardEl = must<HTMLElement>("#board");

const archiveDialog = must<HTMLDialogElement>("#archive-dialog");
const archiveForm = must<HTMLFormElement>("#archive-form");
const archiveNameEl = must<HTMLInputElement>("#archive-name");
const archiveCancel = must<HTMLButtonElement>("#archive-cancel");
const unitRowsEl = must<HTMLElement>("#unit-rows");
const btnAddUnit = must<HTMLButtonElement>("#btn-add-unit");
const unitPreviewEl = must<HTMLElement>("#unit-preview");
const unitPresetsEl = must<HTMLElement>("#unit-presets");

const sectionDialog = must<HTMLDialogElement>("#section-dialog");
const sectionForm = must<HTMLFormElement>("#section-form");
const sectionDialogTitle = must<HTMLElement>("#section-dialog-title");
const sectionNameEl = must<HTMLInputElement>("#section-name");
const sectionTagsEl = must<HTMLInputElement>("#section-tags");
const sectionNoteEl = must<HTMLTextAreaElement>("#section-note");
const sectionDeleteBtn = must<HTMLButtonElement>("#section-delete");
const sectionCancel = must<HTMLButtonElement>("#section-cancel");

const entryDialog = must<HTMLDialogElement>("#entry-dialog");
const entryForm = must<HTMLFormElement>("#entry-form");
const entryDialogTitle = must<HTMLElement>("#entry-dialog-title");
const entryStampEl = must<HTMLElement>("#entry-stamp");
const entryTitleEl = must<HTMLInputElement>("#entry-title");
const entryTagsEl = must<HTMLInputElement>("#entry-tags");
const entryBodyEl = must<HTMLTextAreaElement>("#entry-body");
const entryHistoryList = must<HTMLUListElement>("#entry-history-list");
const entryHistoryCount = must<HTMLElement>("#entry-history-count");
const entryDeleteBtn = must<HTMLButtonElement>("#entry-delete");
const entryCancel = must<HTMLButtonElement>("#entry-cancel");

const confirmDialog = must<HTMLDialogElement>("#confirm-dialog");
const confirmTextEl = must<HTMLElement>("#confirm-text");
const confirmOk = must<HTMLButtonElement>("#confirm-ok");
const confirmCancel = must<HTMLButtonElement>("#confirm-cancel");

/* ---------- 状态 ---------- */

interface EntryDialogState {
  sectionId: string;
  entryId: string | null;
}

interface State {
  archives: StoredArchive[];
  doc: ArchiveDoc | null;
  cursor: Stamp;
  tagFilter: string | null;
  unitDraft: TimeUnit[];
  sectionDraftId: string | null;
  entryDraft: EntryDialogState | null;
}

const state: State = {
  archives: [],
  doc: null,
  cursor: [1, 1, 1],
  tagFilter: null,
  unitDraft: defaultUnits(),
  sectionDraftId: null,
  entryDraft: null,
};

const timeline = new Timeline(
  {
    scroll: must<HTMLElement>("#timeline-scroll"),
    track: must<HTMLElement>("#timeline-track"),
    keys: must<HTMLElement>("#timeline-keys"),
    playhead: must<HTMLElement>("#timeline-playhead"),
  },
  { axis: createAxis(defaultUnits()), units: defaultUnits(), keyframes: [], cursor: [1, 1, 1] },
  (stamp) => {
    state.cursor = stamp;
    renderArchive();
  },
);

/* ---------- 小工具 ---------- */

function parseTags(raw: string): string[] {
  return raw
    .split(/[,，、\s]+/)
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0)
    .slice(0, 12);
}

function unitsLabel(units: readonly TimeUnit[]): string {
  return units.map((unit) => unit.label).join("-");
}

function snippet(text: string, limit = 180): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

function formatWallTime(ms: number): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

function askConfirm(text: string, okLabel = "确定"): Promise<boolean> {
  confirmTextEl.textContent = text;
  confirmOk.textContent = okLabel;
  confirmDialog.showModal();

  return new Promise((resolve) => {
    const finish = (value: boolean) => {
      confirmOk.removeEventListener("click", onOk);
      confirmCancel.removeEventListener("click", onCancel);
      confirmDialog.removeEventListener("cancel", onCancel);
      if (confirmDialog.open) confirmDialog.close();
      resolve(value);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);

    confirmOk.addEventListener("click", onOk);
    confirmCancel.addEventListener("click", onCancel);
    confirmDialog.addEventListener("cancel", onCancel);
  });
}

function setScreen(name: "picker" | "archive"): void {
  screenPicker.hidden = name !== "picker";
  screenArchive.hidden = name !== "archive";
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
  if (!state.doc) return;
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
    await writeArchiveDoc(state.doc);
  } catch (err) {
    console.error("保存档案失败", err);
    await askConfirm("档案保存失败，可能是存档目录没有写权限。", "知道了");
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
      void openArchive(item.id);
    });
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void openArchive(item.id);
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

async function openArchive(id: string): Promise<void> {
  const doc = await readArchiveDoc(id);
  if (!doc) {
    await askConfirm("档案读取失败，文件可能已损坏。", "知道了");
    return;
  }

  state.doc = doc;
  state.tagFilter = null;
  state.cursor = initialCursor(doc);
  setScreen("archive");
  renderArchive();
  timeline.fit();
  timeline.revealCursor();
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

/* ---------- 档案主页渲染 ---------- */

function axisFor(doc: ArchiveDoc, cursor: Stamp): TimeAxis {
  return createAxis(doc.meta.units, [...keyframeStamps(doc), cursor]);
}

function renderArchive(): void {
  const doc = state.doc;
  if (!doc) return;

  const axis = axisFor(doc, state.cursor);
  const projected = projectSections(doc, state.cursor);

  renderHeader(doc);
  renderSidebar(doc, projected);
  renderBoard(doc, projected);
  renderTimeline(doc, axis);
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

function renderTimeline(doc: ArchiveDoc, axis: TimeAxis): void {
  timeline.setData({
    axis,
    units: doc.meta.units,
    keyframes: keyframeStamps(doc),
    cursor: state.cursor,
  });
}

function matchesFilter(section: Section, entries: ProjectedEntry[]): boolean {
  const filter = state.tagFilter;
  if (!filter) return true;
  if (section.tags.includes(filter)) return true;
  return entries.some((entry) => entry.tags.includes(filter));
}

function renderSidebar(doc: ArchiveDoc, projected: ProjectedSection[]): void {
  pinnedTagsEl.replaceChildren();
  const pinned = doc.meta.pinnedTags;

  if (pinned.length === 0) {
    const hint = document.createElement("span");
    hint.className = "muted";
    hint.textContent = "在板块标签上点 ☆ 可以置顶到这里";
    pinnedTagsEl.append(hint);
  }

  if (state.tagFilter) {
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "chip chip--active";
    clear.textContent = `筛选：${state.tagFilter} ✕`;
    clear.addEventListener("click", () => {
      state.tagFilter = null;
      renderArchive();
    });
    pinnedTagsEl.append(clear);
  }

  for (const tag of pinned) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    if (state.tagFilter === tag) chip.classList.add("chip--active");
    chip.textContent = tag;
    chip.title = "点击筛选，再点一次取消";
    chip.addEventListener("click", () => {
      state.tagFilter = state.tagFilter === tag ? null : tag;
      renderArchive();
    });
    pinnedTagsEl.append(chip);
  }

  allTagsEl.replaceChildren();
  const allTags = collectTags(doc);
  if (allTags.length === 0) {
    const hint = document.createElement("span");
    hint.className = "muted";
    hint.textContent = "还没有标签";
    allTagsEl.append(hint);
  }
  for (const { tag, count } of allTags) {
    const wrap = tagChip(doc, tag);
    const counter = document.createElement("span");
    counter.className = "tag__count";
    counter.textContent = String(count);
    wrap.append(counter);
    allTagsEl.append(wrap);
  }

  sectionListEl.replaceChildren();
  if (projected.length === 0) {
    const item = document.createElement("li");
    item.className = "muted";
    item.textContent = "还没有板块";
    sectionListEl.append(item);
    return;
  }

  for (const item of projected) {
    const li = document.createElement("li");
    li.className = "section-link";
    if (state.tagFilter && matchesFilter(item.section, item.entries)) {
      li.classList.add("is-matched");
    }

    const name = document.createElement("span");
    name.className = "section-link__name";
    name.textContent = item.section.name;

    const count = document.createElement("span");
    count.className = "section-link__count";
    count.textContent = String(item.entries.length);

    li.append(name, count);
    li.addEventListener("click", () => {
      const target = document.getElementById(`section-${item.section.id}`);
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    sectionListEl.append(li);
  }
}

function renderBoard(doc: ArchiveDoc, projected: ProjectedSection[]): void {
  boardEl.replaceChildren();

  const visible = projected.filter((item) => matchesFilter(item.section, item.entries));

  if (projected.length === 0) {
    boardEl.append(boardEmpty("还没有板块。先建一个「头条」或「人物」，再往里填条目。", "＋ 新建板块", () => openSectionDialog(null)));
    return;
  }

  if (visible.length === 0) {
    boardEl.append(boardEmpty(`没有带「${state.tagFilter}」标签的板块。`, "清除筛选", () => {
      state.tagFilter = null;
      renderArchive();
    }));
    return;
  }

  for (const item of visible) boardEl.append(sectionCard(doc, item));
}

function boardEmpty(text: string, actionLabel: string, action: () => void): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "board__empty";

  const p = document.createElement("p");
  p.textContent = text;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn--primary";
  btn.textContent = actionLabel;
  btn.addEventListener("click", action);

  wrap.append(p, btn);
  return wrap;
}

function sectionCard(doc: ArchiveDoc, projected: ProjectedSection): HTMLElement {
  const section = projected.section;

  const card = document.createElement("article");
  card.className = "section-card";
  card.id = `section-${section.id}`;

  /* 头部 */
  const head = document.createElement("header");
  head.className = "section-card__head";

  const name = document.createElement("h2");
  name.className = "section-card__name";
  name.textContent = section.name;
  head.append(name);

  if (section.kind === "entity") {
    const badge = document.createElement("span");
    badge.className = "badge badge--entity";
    badge.textContent = "实体";
    head.append(badge);
  }

  const tagWrap = document.createElement("div");
  tagWrap.className = "section-card__tags";
  for (const tag of section.tags) tagWrap.append(tagChip(doc, tag));
  head.append(tagWrap);

  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "icon-btn";
  edit.title = "编辑板块";
  edit.textContent = "✎";
  edit.addEventListener("click", () => openSectionDialog(section.id));
  head.append(edit);

  card.append(head);

  if (section.note.trim()) {
    const note = document.createElement("p");
    note.className = "section-card__note";
    note.textContent = section.note;
    card.append(note);
  }

  /* 条目 */
  const list = document.createElement("ul");
  list.className = "entry-list";

  if (projected.entries.length === 0) {
    const li = document.createElement("li");
    li.className = "entry-list__empty";
    li.textContent = "这个时间点还没有内容";
    list.append(li);
  }

  for (const entry of projected.entries) list.append(entryCard(entry));
  card.append(list);

  /* 底部 */
  const foot = document.createElement("footer");
  foot.className = "section-card__foot";

  const add = document.createElement("button");
  add.type = "button";
  add.className = "btn btn--ghost";
  add.textContent = "＋ 条目";
  add.title = `在 ${formatStamp(state.cursor, doc.meta.units, " ")} 写入`;
  add.addEventListener("click", () => openEntryDialog(section.id, null));
  foot.append(add);

  card.append(foot);
  return card;
}

function tagChip(doc: ArchiveDoc, tag: string): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "tag";

  const label = document.createElement("button");
  label.type = "button";
  label.className = "tag__label";
  label.textContent = tag;
  label.title = "按这个标签筛选";
  label.addEventListener("click", () => {
    state.tagFilter = state.tagFilter === tag ? null : tag;
    renderArchive();
  });

  const pin = document.createElement("button");
  pin.type = "button";
  pin.className = "tag__pin";
  const pinned = doc.meta.pinnedTags.includes(tag);
  pin.textContent = pinned ? "★" : "☆";
  pin.title = pinned ? "取消置顶" : "置顶到侧栏";
  pin.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!state.doc) return;
    state.doc = togglePinnedTag(state.doc, tag);
    persist();
    renderArchive();
  });

  wrap.append(label, pin);
  return wrap;
}

function entryCard(entry: ProjectedEntry): HTMLElement {
  const li = document.createElement("li");
  li.className = "entry-card";
  li.tabIndex = 0;

  const head = document.createElement("div");
  head.className = "entry-card__head";

  const title = document.createElement("h3");
  title.className = "entry-card__title";
  title.textContent = entry.title.trim() || "（无标题）";

  const stamp = document.createElement("span");
  stamp.className = "entry-card__stamp";
  stamp.textContent = formatStamp(entry.stamp, state.doc?.meta.units ?? defaultUnits(), " ");

  head.append(title, stamp);
  li.append(head);

  if (entry.body.trim()) {
    const body = document.createElement("p");
    body.className = "entry-card__body";
    body.textContent = snippet(entry.body);
    li.append(body);
  }

  const foot = document.createElement("div");
  foot.className = "entry-card__foot";

  if (entry.tags.length > 0) {
    const tags = document.createElement("div");
    tags.className = "entry-card__tags";
    for (const tag of entry.tags) {
      const chip = document.createElement("span");
      chip.className = "tag tag--plain";
      chip.textContent = tag;
      tags.append(chip);
    }
    foot.append(tags);
  }

  if (entry.revisionCount > 1) {
    const versions = document.createElement("span");
    versions.className = "muted";
    versions.textContent = `${entry.revisionCount} 个版本`;
    foot.append(versions);
  }

  if (entry.hasNewer) {
    const newer = document.createElement("span");
    newer.className = "badge badge--warn";
    newer.textContent = "之后有更新";
    foot.append(newer);
  }

  li.append(foot);

  const open = () => openEntryDialog(entry.sectionId, entry.entryId);
  li.addEventListener("click", open);
  li.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    }
  });

  return li;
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
  const sample = usable.map((unit) => `${1}${unit.label.trim()}`).join(" ");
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

  const doc = newArchive(name, units);
  await writeArchiveDoc(doc);
  archiveDialog.close();
  await refreshPicker();
  await openArchive(doc.meta.id);
}

/* ---------- 板块对话框 ---------- */

function openSectionDialog(sectionId: string | null): void {
  const doc = state.doc;
  if (!doc) return;

  state.sectionDraftId = sectionId;
  sectionDeleteBtn.hidden = sectionId === null;

  if (sectionId) {
    const section = doc.sections.find((item) => item.id === sectionId);
    if (!section) return;
    sectionDialogTitle.textContent = "编辑板块";
    sectionNameEl.value = section.name;
    sectionTagsEl.value = section.tags.join(", ");
    sectionNoteEl.value = section.note;
    const radio = sectionForm.querySelector<HTMLInputElement>(
      `input[name="section-kind"][value="${section.kind}"]`,
    );
    if (radio) radio.checked = true;
  } else {
    sectionDialogTitle.textContent = "新建板块";
    sectionNameEl.value = "";
    sectionTagsEl.value = "";
    sectionNoteEl.value = "";
    const radio = sectionForm.querySelector<HTMLInputElement>('input[name="section-kind"][value="normal"]');
    if (radio) radio.checked = true;
  }

  sectionDialog.showModal();
  sectionNameEl.focus();
}

function submitSectionForm(): void {
  const doc = state.doc;
  if (!doc) return;

  const name = sectionNameEl.value.trim();
  if (!name) {
    sectionNameEl.focus();
    return;
  }

  const kindRadio = sectionForm.querySelector<HTMLInputElement>('input[name="section-kind"]:checked');
  const kind: SectionKind = kindRadio?.value === "entity" ? "entity" : "normal";
  const tags = parseTags(sectionTagsEl.value);
  const note = sectionNoteEl.value.trim();

  if (state.sectionDraftId) {
    state.doc = updateSection(doc, state.sectionDraftId, { name, tags, note });
  } else {
    state.doc = addSection(doc, { name, kind, tags, note });
  }

  sectionDialog.close();
  persist();
  renderArchive();
}

async function deleteSectionFromDialog(): Promise<void> {
  const doc = state.doc;
  const sectionId = state.sectionDraftId;
  if (!doc || !sectionId) return;

  const section = doc.sections.find((item) => item.id === sectionId);
  const ok = await askConfirm(
    `删除板块《${section?.name ?? ""}》？板块里的所有条目和它们的版本历史都会一起删掉。`,
    "删除",
  );
  if (!ok) return;

  state.doc = removeSection(doc, sectionId);
  sectionDialog.close();
  persist();
  renderArchive();
}

/* ---------- 条目对话框 ---------- */

function openEntryDialog(sectionId: string, entryId: string | null): void {
  const doc = state.doc;
  if (!doc) return;

  state.entryDraft = { sectionId, entryId };
  const stampLabel = formatStamp(state.cursor, doc.meta.units, " ");
  entryStampEl.textContent = `写入 ${stampLabel}`;

  entryHistoryList.replaceChildren();
  entryDeleteBtn.hidden = entryId === null;

  if (entryId) {
    const entry = findEntry(doc, entryId);
    if (!entry) return;
    const current = revisionAt(entry, state.cursor) ?? entry.revisions[entry.revisions.length - 1];

    entryDialogTitle.textContent = "编辑条目";
    entryTitleEl.value = current.title;
    entryBodyEl.value = current.body;
    entryTagsEl.value = entry.tags.join(", ");

    const history = entryHistory(entry);
    entryHistoryCount.textContent = `共 ${history.length} 个版本`;
    for (const revision of history) {
      const li = document.createElement("li");
      li.className = "history__item";
      if (revision.id === current.id) li.classList.add("is-current");

      const stamp = document.createElement("span");
      stamp.className = "history__stamp";
      stamp.textContent = formatStamp(revision.stamp, doc.meta.units, " ");

      const title = document.createElement("span");
      title.className = "history__title";
      title.textContent = revision.removed ? "（在此时间点移除）" : revision.title.trim() || "（无标题）";

      const load = document.createElement("button");
      load.type = "button";
      load.className = "chip";
      load.textContent = "载入";
      load.title = "把这个版本填进表单，再写入别的时间点";
      load.addEventListener("click", () => {
        if (revision.removed) return;
        entryTitleEl.value = revision.title;
        entryBodyEl.value = revision.body;
      });

      li.append(stamp, title, load);
      entryHistoryList.append(li);
    }
  } else {
    entryDialogTitle.textContent = "新建条目";
    entryTitleEl.value = "";
    entryBodyEl.value = "";
    entryTagsEl.value = "";
    entryHistoryCount.textContent = "";
  }

  entryDialog.showModal();
  entryTitleEl.focus();
}

function submitEntryForm(): void {
  const doc = state.doc;
  const draft = state.entryDraft;
  if (!doc || !draft) return;

  const title = entryTitleEl.value.trim();
  const body = entryBodyEl.value;
  const tags = parseTags(entryTagsEl.value);

  if (draft.entryId === null && title.length === 0 && body.trim().length === 0) {
    entryTitleEl.focus();
    return;
  }

  if (draft.entryId) {
    state.doc = saveRevision(doc, draft.entryId, state.cursor, { title, body, tags });
  } else {
    state.doc = addEntry(doc, draft.sectionId, state.cursor, { title, body, tags }).doc;
  }

  entryDialog.close();
  persist();
  renderArchive();
}

async function deleteEntryFromDialog(): Promise<void> {
  const doc = state.doc;
  const draft = state.entryDraft;
  if (!doc || !draft || !draft.entryId) return;

  const ok = await askConfirm(
    `从 ${formatStamp(state.cursor, doc.meta.units, " ")} 起移除这个条目？之前的版本仍保留在历史里。`,
    "移除",
  );
  if (!ok) return;

  state.doc = removeEntryAt(doc, draft.entryId, state.cursor);
  entryDialog.close();
  persist();
  renderArchive();
}

/* ---------- 事件 ---------- */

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
    void flush();
    state.doc = null;
    setScreen("picker");
    void refreshPicker();
  });

  btnAddSection.addEventListener("click", () => openSectionDialog(null));
  btnAddEntry.addEventListener("click", () => {
    const first = state.doc?.sections[0];
    if (!first) {
      openSectionDialog(null);
      return;
    }
    openEntryDialog(first.id, null);
  });

  btnZoomIn.addEventListener("click", () => timeline.zoom(1));
  btnZoomOut.addEventListener("click", () => timeline.zoom(-1));
  btnLatest.addEventListener("click", () => {
    const doc = state.doc;
    if (!doc) return;
    const keyframes = keyframeStamps(doc);
    const latest = keyframes[keyframes.length - 1];
    if (!latest) return;
    state.cursor = [...latest];
    renderArchive();
    timeline.revealCursor();
  });

  sectionCancel.addEventListener("click", () => sectionDialog.close());
  sectionForm.addEventListener("submit", (event) => {
    event.preventDefault();
    submitSectionForm();
  });
  sectionDeleteBtn.addEventListener("click", () => {
    void deleteSectionFromDialog();
  });

  entryCancel.addEventListener("click", () => entryDialog.close());
  entryForm.addEventListener("submit", (event) => {
    event.preventDefault();
    submitEntryForm();
  });
  entryDeleteBtn.addEventListener("click", () => {
    void deleteEntryFromDialog();
  });

  window.addEventListener("keydown", (event) => {
    if (!state.doc || screenArchive.hidden) return;

    const target = event.target as HTMLElement | null;
    const typing = target !== null && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName);
    if (typing) return;

    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const delta = event.key === "ArrowRight" ? 1 : -1;
      state.cursor = stepStamp(state.cursor, state.doc.meta.units, delta);
      renderArchive();
    } else if (event.key.toLowerCase() === "n" && event.ctrlKey) {
      event.preventDefault();
      const first = state.doc.sections[0];
      if (first) openEntryDialog(first.id, null);
    }
  });
}

/* ---------- 启动 ---------- */

async function boot(): Promise<void> {
  bindEvents();
  storagePathEl.textContent = `存档：${await archiveStorageDir()}`;
  await refreshPicker();
  setScreen("picker");
}

void boot();
