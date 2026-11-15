/**
 * 时间轴：固定在窗口底部，播放头永远停在正中，滚动的是下面的刻度条。
 *
 * 交互对齐视频剪辑软件：滚轮/拖动手柄平移时间轴，播放头不动；
 * 刻度按缩放层级自动换档（放大到一定程度才出现「日」这一级刻度）。
 */

import type { Stamp, TimeUnit } from "../domain/types.ts";
import { formatStamp, linearIndex, stampFromIndex, type TimeAxis } from "../domain/time.ts";

const MIN_PX = 0.002;
const MAX_PX = 90;
/** 带文字的刻度之间至少留多少像素，决定换档时机。 */
const LABEL_SPACING = 96;
/** 最细一层无文字刻度之间至少留多少像素。 */
const MINOR_SPACING = 15;
const MAX_TICKS = 400;

export interface TimelineDocument {
  axis: TimeAxis;
  units: TimeUnit[];
  keyframes: Stamp[];
}

interface TimelineElements {
  viewport: HTMLElement;
  ticks: HTMLElement;
  playhead: HTMLElement;
}

interface TickLevel {
  /** 每次跨多少线性坐标。 */
  step: number;
  /** 对应的时间维度下标。 */
  dim: number;
}

export class Timeline {
  private readonly els: TimelineElements;
  private readonly onCursor: (stamp: Stamp) => void;

  private doc: TimelineDocument;
  private centerIndex = 1;
  private px = 14;
  private emittedKey = "";
  private frame = 0;
  private drag: { startX: number; startCenter: number } | null = null;

  constructor(els: TimelineElements, doc: TimelineDocument, onCursor: (stamp: Stamp) => void) {
    this.els = els;
    this.doc = doc;
    this.onCursor = onCursor;
    this.bindEvents();
    this.scheduleRender();
  }

  /* ---------- 对外 ---------- */

  /** 文档变了（新增了版本、改了板块）：保持当前视野中心不变，只重排刻度。 */
  setDocument(doc: TimelineDocument): void {
    this.doc = doc;
    this.scheduleRender();
  }

  /** 打开档案时调用：把视野对准指定时间点。 */
  reset(doc: TimelineDocument, cursor: Stamp): void {
    this.doc = doc;
    this.px = this.fitPx() ?? this.px;
    this.centerIndex = linearIndex(cursor, doc.axis.bases);
    this.scheduleRender();
  }

  goTo(stamp: Stamp): void {
    this.centerIndex = linearIndex(stamp, this.doc.axis.bases);
    this.scheduleRender();
  }

  step(delta: number): void {
    this.centerIndex = Math.round(this.centerIndex) + delta;
    this.scheduleRender();
  }

  zoom(direction: 1 | -1): void {
    const ratio = direction > 0 ? 1.4 : 1 / 1.4;
    this.px = clamp(this.px * ratio, MIN_PX, MAX_PX);
    this.scheduleRender();
  }

  /** 缩放到刚好看到全部关键帧。 */
  fit(): void {
    const next = this.fitPx();
    if (next === null) return;
    this.px = next;
    const indexes = this.keyIndexes();
    this.centerIndex = (Math.min(...indexes) + Math.max(...indexes)) / 2;
    this.scheduleRender();
  }

  /* ---------- 内部 ---------- */

  private bindEvents(): void {
    const viewport = this.els.viewport;

    viewport.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        // 向下滚 = 往未来走
        this.centerIndex = this.clampCenter(this.centerIndex + (event.deltaY + event.deltaX) / this.px);
        this.scheduleRender();
      },
      { passive: false },
    );

    viewport.addEventListener("pointerdown", (event) => {
      viewport.setPointerCapture(event.pointerId);
      this.drag = { startX: event.clientX, startCenter: this.centerIndex };
    });

    viewport.addEventListener("pointermove", (event) => {
      if (!this.drag) return;
      const moved = (event.clientX - this.drag.startX) / this.px;
      this.centerIndex = this.clampCenter(this.drag.startCenter - moved);
      this.scheduleRender();
    });

    const stop = () => {
      this.drag = null;
    };
    viewport.addEventListener("pointerup", stop);
    viewport.addEventListener("pointercancel", stop);

    window.addEventListener("resize", () => this.scheduleRender());
  }

  private keyIndexes(): number[] {
    return this.doc.keyframes.map((stamp) => linearIndex(stamp, this.doc.axis.bases));
  }

  /** 关键帧跨度刚好铺满视口所需的缩放；关键帧少于两个时返回 null。 */
  private fitPx(): number | null {
    const indexes = this.keyIndexes();
    if (indexes.length < 2) return null;

    const width = this.els.viewport.clientWidth;
    if (width <= 0) return null;

    const span = Math.max(1, Math.max(...indexes) - Math.min(...indexes));
    return clamp(width / span / 1.15, MIN_PX, MAX_PX);
  }

  private clampCenter(index: number): number {
    const indexes = this.keyIndexes();
    if (indexes.length === 0) return index;

    const min = Math.min(...indexes);
    const max = Math.max(...indexes);
    const pad = Math.max(24, (max - min) * 2);
    return Math.min(max + pad, Math.max(min - pad, index));
  }

  private scheduleRender(): void {
    if (this.frame !== 0) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  private render(): void {
    const width = this.els.viewport.clientWidth;
    if (width <= 0) return;

    const { axis, units, keyframes } = this.doc;
    const half = width / 2;
    const leftIndex = this.centerIndex - half / this.px;
    const rightIndex = this.centerIndex + half / this.px;

    const fragment = document.createDocumentFragment();

    const levels = buildLevels(axis.bases);
    const labeled = levels.find((level) => level.step * this.px >= LABEL_SPACING) ?? levels[levels.length - 1];
    const minor = levels
      .filter((level) => level.step < labeled.step && level.step * this.px >= MINOR_SPACING)
      .pop();

    if (minor) this.drawTicks(fragment, minor, leftIndex, rightIndex, false);
    this.drawTicks(fragment, labeled, leftIndex, rightIndex, true);

    for (const stamp of keyframes) {
      const index = linearIndex(stamp, axis.bases);
      if (index < leftIndex - 1 || index > rightIndex + 1) continue;

      const key = document.createElement("button");
      key.type = "button";
      key.className = "keyframe";
      key.style.left = `${(index - leftIndex) * this.px}px`;
      key.title = formatStamp(stamp, units);

      const dot = document.createElement("span");
      dot.className = "keyframe__dot";
      key.append(dot);

      key.addEventListener("pointerdown", (event) => {
        event.stopPropagation();
        this.drag = null;
        this.goTo(stamp);
      });

      fragment.append(key);
    }

    this.els.ticks.replaceChildren(fragment);
    this.emitCursor();
  }

  private drawTicks(
    fragment: DocumentFragment,
    level: TickLevel,
    leftIndex: number,
    rightIndex: number,
    withLabel: boolean,
  ): void {
    const start = Math.ceil(leftIndex / level.step) * level.step;
    const count = Math.floor((rightIndex - start) / level.step) + 1;
    if (count <= 0 || count > MAX_TICKS) return;

    for (let i = 0; i < count; i += 1) {
      const index = start + i * level.step;
      const tick = document.createElement("div");
      tick.className = withLabel ? "tick tick--major" : "tick tick--minor";
      tick.style.left = `${(index - leftIndex) * this.px}px`;

      if (withLabel) {
        const label = document.createElement("span");
        label.className = "tick__label";
        label.textContent = tickLabel(stampFromIndex(index, this.doc.axis), this.doc.units, level.dim);
        tick.append(label);
      }

      fragment.append(tick);
    }
  }

  private emitCursor(): void {
    const stamp = stampFromIndex(Math.round(this.centerIndex), this.doc.axis);
    const key = stamp.join("-");
    if (key === this.emittedKey) return;
    this.emittedKey = key;
    this.onCursor(stamp);
  }
}

/** 从最细到最粗，每一级「走一格」对应的线性步长。 */
function buildLevels(bases: readonly number[]): TickLevel[] {
  const levels: TickLevel[] = [];
  let step = 1;
  for (let dim = bases.length - 1; dim >= 0; dim -= 1) {
    levels.push({ step, dim });
    step *= bases[dim];
  }
  return levels;
}

/** 刻度文字：显示该维度本身和它的上一级，避免「11月」脱离年份。 */
function tickLabel(stamp: Stamp, units: readonly TimeUnit[], dim: number): string {
  if (units.length === 1) return `${stamp[0]}${units[0].label}`;

  const from = Math.max(0, dim - 1);
  return units
    .slice(from, Math.min(units.length, dim + 1))
    .map((unit, offset) => `${stamp[from + offset]}${unit.label}`)
    .join("");
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
