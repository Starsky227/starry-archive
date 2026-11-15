/**
 * 时间轴：固定在窗口底部，播放头永远停在正中，滚动的是下面的刻度条。
 *
 * 刻度分三层，按缩放自动显隐：
 *   1. 主刻度（带完整标签，如「2010年11月」）
 *   2. 细刻度（带短标签，如「3季」「14日」）——放大到一定程度才出现
 *   3. 微刻度（只有短线）——再放大才出现
 * 每一层跳过与上一层重合的位置，避免两个标签叠在一起。
 */

import type { Stamp, TimeUnit } from "../domain/types.ts";
import { formatStamp, linearIndex, stampFromIndex, type TimeAxis } from "../domain/time.ts";

const MIN_PX = 0.002;
const MAX_PX = 200;
/** 主刻度之间至少留多少像素。 */
const MAJOR_SPACING = 88;
/** 细刻度（带短标签）之间至少留多少像素。 */
const FINE_SPACING = 46;
/** 微刻度（只有短线）之间至少留多少像素。 */
const MINOR_SPACING = 14;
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

export interface TickTiers {
  major: TickLevel;
  fine: TickLevel | null;
  micro: TickLevel | null;
}

type TickKind = "major" | "fine" | "minor";

/**
 * 按当前缩放挑三层刻度。
 * 放大到最大时最细一级也会成为主刻度（例如「年-季」格式里的季），
 * 只有这样才能看到季的标签。
 */
export function chooseTiers(bases: readonly number[], px: number): TickTiers {
  const levels = buildLevels(bases);
  if (levels.length === 0) {
    return { major: { step: 1, dim: 0 }, fine: null, micro: null };
  }

  let majorIdx = levels.findIndex((level) => level.step * px >= MAJOR_SPACING);
  if (majorIdx < 0) majorIdx = levels.length - 1;

  const fine = majorIdx > 0 ? levels[majorIdx - 1] : null;
  const fineVisible = fine !== null && fine.step * px >= FINE_SPACING;

  const microIdx = majorIdx - (fineVisible ? 2 : 1);
  const micro = microIdx >= 0 ? levels[microIdx] : null;
  const microVisible = micro !== null && micro.step * px >= MINOR_SPACING;

  return { major: levels[majorIdx], fine: fineVisible ? fine : null, micro: microVisible ? micro : null };
}

export class Timeline {
  private readonly els: TimelineElements;
  private readonly onCursor: (stamp: Stamp) => void;

  private doc: TimelineDocument;
  private centerIndex = 1;
  /** 视野中心对应的时间点，用于进制变化（新增关键帧）后重新定位。 */
  private centerStamp: Stamp = [1];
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

  /** 文档变了：若进制（bases）变化就按时间点重新定位，避免视野乱跳。 */
  setDocument(doc: TimelineDocument): void {
    const before = this.doc.axis.bases.join(",");
    this.doc = doc;
    if (doc.axis.bases.join(",") !== before) {
      this.centerIndex = linearIndex(this.centerStamp, doc.axis.bases);
    }
    this.scheduleRender();
  }

  /** 打开档案时调用：把视野对准指定时间点。 */
  reset(doc: TimelineDocument, cursor: Stamp): void {
    this.doc = doc;
    this.px = this.fitPx() ?? this.px;
    this.centerStamp = [...cursor];
    this.centerIndex = linearIndex(cursor, doc.axis.bases);
    this.emittedKey = "";
    this.scheduleRender();
  }

  goTo(stamp: Stamp): void {
    this.centerStamp = [...stamp];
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
        this.centerIndex = this.clampCenter(
          this.centerIndex + (event.deltaY + event.deltaX) / this.px,
        );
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

  /** 允许滚出数据范围，但别让用户无限漂走。 */
  private clampCenter(index: number): number {
    const indexes = this.keyIndexes();
    if (indexes.length === 0) return index;

    const min = Math.min(...indexes);
    const max = Math.max(...indexes);
    const span = Math.max(1, max - min);
    const perScreen = this.els.viewport.clientWidth / Math.max(this.px, 1e-9);
    const pad = Math.max(span * 1.5, perScreen * 3);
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
    const tiers = chooseTiers(axis.bases, this.px);

    if (tiers.micro) {
      const skip = tiers.fine ? tiers.fine.step : tiers.major.step;
      this.drawTicks(fragment, tiers.micro, "minor", leftIndex, rightIndex, skip);
    }
    if (tiers.fine) {
      this.drawTicks(fragment, tiers.fine, "fine", leftIndex, rightIndex, tiers.major.step);
    }
    this.drawTicks(fragment, tiers.major, "major", leftIndex, rightIndex, 0);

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

    this.centerStamp = stampFromIndex(Math.round(this.centerIndex), axis);
    const key = this.centerStamp.join("-");
    if (key !== this.emittedKey) {
      this.emittedKey = key;
      this.onCursor(this.centerStamp);
    }
  }

  private drawTicks(
    fragment: DocumentFragment,
    level: TickLevel,
    kind: TickKind,
    leftIndex: number,
    rightIndex: number,
    skipStep: number,
  ): void {
    const start = Math.ceil(leftIndex / level.step) * level.step;
    const count = Math.floor((rightIndex - start) / level.step) + 1;
    if (count <= 0 || count > MAX_TICKS) return;

    for (let i = 0; i < count; i += 1) {
      const index = start + i * level.step;
      if (skipStep > 0 && index % skipStep === 0) continue;

      const tick = document.createElement("div");
      tick.className = `tick tick--${kind}`;
      tick.style.left = `${(index - leftIndex) * this.px}px`;

      if (kind !== "minor") {
        const stamp = stampFromIndex(index, this.doc.axis);
        const label = document.createElement("span");
        label.className = "tick__label";
        label.textContent =
          kind === "major"
            ? majorLabel(stamp, this.doc.units, level.dim)
            : shortLabel(stamp, this.doc.units, level.dim);
        tick.append(label);
      }

      fragment.append(tick);
    }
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

/** 主刻度：带上「上一级」，避免「11月」脱离年份。 */
export function majorLabel(stamp: Stamp, units: readonly TimeUnit[], dim: number): string {
  if (units.length === 1) return `${stamp[0]}${units[0].label}`;

  const from = Math.max(0, dim - 1);
  return units
    .slice(from, Math.min(units.length, dim + 1))
    .map((unit, offset) => `${stamp[from + offset]}${unit.label}`)
    .join("");
}

/** 细刻度：只写自己这一级，短一些。 */
export function shortLabel(stamp: Stamp, units: readonly TimeUnit[], dim: number): string {
  return `${stamp[dim]}${units[dim].label}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
