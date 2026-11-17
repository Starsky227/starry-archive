/**
 * 时间轴：固定在窗口底部，播放头永远停在正中，滚动的是下面的刻度条。
 *
 * 刻度按「时间单位层级」生成：每一级从该周期的起点开始，跳一格就是下一个周期。
 *  - 现实时间格式：月长按真实日历（2 月 28/29，闰年规则和公历一致）
 *  - 自定义格式：按混合进制进位
 * 粗刻度先画，细刻度跳过已经占用的位置，所以不会出现「1年、1年1季」这种同一时刻两块钱。
 * 档案起点左侧是「档案之外」的死区，游标拖不进去。
 */

import {
  formatStamp,
  linearIndex,
  nominalStep,
  nextPeriod,
  periodStart,
  stampFromIndex,
  type TimeAxis,
} from "../domain/time.ts";
import type { Stamp, TimeUnit } from "../domain/types.ts";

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

export interface TickTiers {
  /** 主刻度所在的单位层级（0 = 最粗）。 */
  major: number;
  fine: number | null;
  micro: number | null;
}

type TickKind = "major" | "fine" | "minor";

/**
 * 按当前缩放挑三层刻度。
 * 放大到底时最细一级也会成为主刻度（例如「年-季」里的季），这样季才看得到标签。
 */
export function chooseTiers(axis: TimeAxis, px: number): TickTiers {
  const count = axis.units.length;
  if (count === 0) return { major: 0, fine: null, micro: null };

  const spacing = (dim: number): number => nominalStep(axis, dim) * px;

  const fineToCoarse: number[] = [];
  for (let dim = count - 1; dim >= 0; dim -= 1) fineToCoarse.push(dim);

  const major = fineToCoarse.find((dim) => spacing(dim) >= MAJOR_SPACING) ?? 0;

  const fine = major + 1 < count ? major + 1 : null;
  const fineVisible = fine !== null && spacing(fine) >= FINE_SPACING;

  const microCandidate = fineVisible ? major + 2 : major + 1;
  const micro = microCandidate < count ? microCandidate : null;
  const microVisible = micro !== null && spacing(micro) >= MINOR_SPACING;

  return {
    major,
    fine: fineVisible ? fine : null,
    micro: microVisible ? micro : null,
  };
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
  private snapTimer: number | undefined;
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
    const before = `${this.doc.axis.kind}:${this.doc.axis.bases.join(",")}`;
    this.doc = doc;
    if (`${doc.axis.kind}:${doc.axis.bases.join(",")}` !== before) {
      this.centerIndex = linearIndex(this.centerStamp, doc.axis);
    }
    this.centerIndex = this.clampCenter(this.centerIndex);
    this.scheduleRender();
  }

  /** 打开档案时调用：把视野对准指定时间点。 */
  reset(doc: TimelineDocument, cursor: Stamp): void {
    this.doc = doc;
    this.px = this.fitPx() ?? this.px;
    this.centerStamp = [...cursor];
    this.centerIndex = this.clampCenter(linearIndex(cursor, doc.axis));
    this.emittedKey = "";
    this.scheduleRender();
  }

  goTo(stamp: Stamp): void {
    this.centerStamp = [...stamp];
    this.centerIndex = this.clampCenter(linearIndex(stamp, this.doc.axis));
    this.scheduleRender();
  }

  step(delta: number): void {
    this.centerIndex = this.clampCenter(Math.round(this.centerIndex) + delta);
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
        this.scheduleSnap();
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
      if (!this.drag) return;
      this.drag = null;
      // 松手后吸附到最近的一个最小单位（季 / 日 / 秒……）
      this.snapToUnit();
    };
    viewport.addEventListener("pointerup", stop);
    viewport.addEventListener("pointercancel", stop);

    window.addEventListener("resize", () => this.scheduleRender());
  }

  private keyIndexes(): number[] {
    return this.doc.keyframes.map((stamp) => linearIndex(stamp, this.doc.axis));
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

  /**
   * 游标的活动范围：左边界就是档案能表示的最早时间点，右边界给数据外留三屏。
   * 拖不过去 = 不会出现「越往左全是 1」的情况。
   */
  private clampCenter(index: number): number {
    const axis = this.doc.axis;
    const indexes = this.keyIndexes();
    const dataMax = indexes.length > 0 ? Math.max(...indexes) : axis.minIndex;
    const perScreen = this.els.viewport.clientWidth / Math.max(this.px, 1e-9);
    const pad = Math.max(perScreen * 3, 10);
    return Math.min(dataMax + pad, Math.max(axis.minIndex, index));
  }

  /** 把游标吸附到最近的最小时间单位（季 / 日 / 秒……）。 */
  private snapToUnit(): void {
    if (this.snapTimer !== undefined) {
      window.clearTimeout(this.snapTimer);
      this.snapTimer = undefined;
    }
    const snapped = this.clampCenter(Math.round(this.centerIndex));
    if (snapped === this.centerIndex) return;
    this.centerIndex = snapped;
    this.scheduleRender();
  }

  /** 滚轮停下来之后才吸附，滚动途中不打断手感。 */
  private scheduleSnap(): void {
    if (this.snapTimer !== undefined) window.clearTimeout(this.snapTimer);
    this.snapTimer = window.setTimeout(() => {
      this.snapTimer = undefined;
      this.snapToUnit();
    }, 180);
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

    // 档案起点左侧的死区
    const voidWidth = (axis.minIndex - leftIndex) * this.px;
    if (voidWidth > 0) {
      const dead = document.createElement("div");
      dead.className = "timeline__void";
      dead.style.width = `${Math.min(width, voidWidth)}px`;
      if (Math.min(width, voidWidth) > 70) {
        const hint = document.createElement("span");
        hint.className = "timeline__void-label";
        hint.textContent = "档案之外";
        dead.append(hint);
      }
      fragment.append(dead);
    }

    const tiers = chooseTiers(axis, this.px);
    const taken = new Set<number>();

    this.drawTicks(fragment, tiers.major, "major", leftIndex, rightIndex, taken);
    if (tiers.fine !== null) {
      this.drawTicks(fragment, tiers.fine, "fine", leftIndex, rightIndex, taken);
    }
    if (tiers.micro !== null) {
      this.drawTicks(fragment, tiers.micro, "minor", leftIndex, rightIndex, taken);
    }

    for (const stamp of keyframes) {
      const index = linearIndex(stamp, axis);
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
    dim: number,
    kind: TickKind,
    leftIndex: number,
    rightIndex: number,
    taken: Set<number>,
  ): void {
    const { axis, units } = this.doc;

    for (const mark of collectTickMarks(axis, dim, leftIndex, rightIndex, taken)) {
      taken.add(mark.index);

      const tick = document.createElement("div");
      tick.className = `tick tick--${kind}`;
      tick.style.left = `${(mark.index - leftIndex) * this.px}px`;

      if (kind !== "minor") {
        const label = document.createElement("span");
        label.className = "tick__label";
        label.textContent =
          kind === "major" ? majorLabel(mark.stamp, units, dim) : shortLabel(mark.stamp, units, dim);
        tick.append(label);
      }

      fragment.append(tick);
    }
  }
}

export interface TickMark {
  index: number;
  stamp: Stamp;
}

/**
 * 收集 [leftIndex, rightIndex] 范围内的刻度位置。
 *
 * 从「包含左边界的那一刻所在周期的起点」开始逐周期推进，因此起点永远落在左边界左侧，
 * 不会漏掉最左边那几块刻度（早期版本用 step 乘法取起点，遇到 0 号位空洞会跳到右边去）。
 */
export function collectTickMarks(
  axis: TimeAxis,
  dim: number,
  leftIndex: number,
  rightIndex: number,
  skip?: ReadonlySet<number>,
): TickMark[] {
  const units = axis.units;
  const marks: TickMark[] = [];

  let stamp = periodStart(stampFromIndex(Math.floor(leftIndex), axis), dim, units);
  let index = linearIndex(stamp, axis);
  let guard = 0;

  while (index <= rightIndex + 1 && guard < MAX_TICKS) {
    guard += 1;
    if (!skip || !skip.has(index)) marks.push({ index, stamp });

    const next = nextPeriod(stamp, dim, units);
    const nextIndex = linearIndex(next, axis);
    if (nextIndex <= index) break;
    stamp = next;
    index = nextIndex;
  }

  return marks;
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
