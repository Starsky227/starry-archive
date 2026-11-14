/**
 * 时间轴：关键帧条 + 可拖动的播放头。
 *
 * 滚轮左右平移、缩放按钮缩放、点击/拖动切换时间点。
 * 播放头可以停在两个关键帧之间 —— 那一刻显示的就是「上一个关键帧的状态」，
 * 停在第一个关键帧之前则是空版面，符合规划里的「更新制」。
 */

import type { Stamp, TimeUnit } from "../domain/types.ts";
import { formatStamp, linearIndex, stampFromIndex, type TimeAxis } from "../domain/time.ts";

const MIN_PX = 0.008;
const MAX_PX = 80;
const PAD = 48;

export interface TimelineData {
  axis: TimeAxis;
  units: TimeUnit[];
  keyframes: Stamp[];
  cursor: Stamp;
}

export interface TimelineElements {
  scroll: HTMLElement;
  track: HTMLElement;
  keys: HTMLElement;
  playhead: HTMLElement;
}

export class Timeline {
  private readonly els: TimelineElements;
  private readonly onCursor: (stamp: Stamp) => void;

  private data: TimelineData;
  private pxPerIndex = 6;
  private origin = 0;
  private dragging = false;

  constructor(els: TimelineElements, initial: TimelineData, onCursor: (stamp: Stamp) => void) {
    this.els = els;
    this.data = initial;
    this.onCursor = onCursor;

    this.els.scroll.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        this.els.scroll.scrollLeft += event.deltaY + event.deltaX;
      },
      { passive: false },
    );

    this.els.track.addEventListener("pointerdown", (event) => {
      this.dragging = true;
      this.els.track.setPointerCapture(event.pointerId);
      this.pointToCursor(event.clientX);
    });

    this.els.track.addEventListener("pointermove", (event) => {
      if (!this.dragging) return;
      this.pointToCursor(event.clientX);
    });

    const stop = () => {
      this.dragging = false;
    };
    this.els.track.addEventListener("pointerup", stop);
    this.els.track.addEventListener("pointercancel", stop);
  }

  setData(next: TimelineData): void {
    this.data = next;
    this.render();
  }

  zoom(direction: 1 | -1): void {
    const ratio = direction > 0 ? 1.35 : 1 / 1.35;
    const next = clamp(this.pxPerIndex * ratio, MIN_PX, MAX_PX);
    if (next === this.pxPerIndex) return;

    const cursorX = this.cursorOffset();
    const viewportCenter = this.els.scroll.clientWidth / 2;

    this.pxPerIndex = next;
    this.render();
    this.els.scroll.scrollLeft = cursorX - viewportCenter;
  }

  /** 缩放到刚好能看到全部关键帧。 */
  fit(): void {
    const { axis, keyframes } = this.data;
    if (keyframes.length === 0) return;

    const indices = keyframes.map((stamp) => linearIndex(stamp, axis.bases));
    const span = Math.max(1, Math.max(...indices) - Math.min(...indices) + 1);
    const width = Math.max(240, this.els.scroll.clientWidth - PAD);
    this.pxPerIndex = clamp(width / span, MIN_PX, MAX_PX);
    this.render();
  }

  /** 把播放头滚到视野中间。 */
  revealCursor(): void {
    const cursorX = this.cursorOffset();
    this.els.scroll.scrollLeft = cursorX - this.els.scroll.clientWidth / 2;
  }

  private cursorOffset(): number {
    const { axis, cursor } = this.data;
    return (linearIndex(cursor, axis.bases) - this.origin) * this.pxPerIndex;
  }

  private pointToCursor(clientX: number): void {
    const rect = this.els.track.getBoundingClientRect();
    const offset = clientX - rect.left;
    const index = this.origin + offset / this.pxPerIndex;
    const stamp = stampFromIndex(Math.round(index), this.data.axis);
    this.onCursor(stamp);
  }

  private render(): void {
    const { axis, units, keyframes, cursor } = this.data;

    const indices = keyframes.map((stamp) => linearIndex(stamp, axis.bases));
    const cursorIndex = linearIndex(cursor, axis.bases);

    const lowest = Math.min(cursorIndex, ...(indices.length > 0 ? indices : [cursorIndex]));
    const highest = Math.max(cursorIndex, ...(indices.length > 0 ? indices : [cursorIndex]));

    const nextOrigin = lowest - 1;
    if (nextOrigin !== this.origin) {
      // 起点变了就让滚动位置同步补回去，避免画面突然跳一下
      this.els.scroll.scrollLeft += (this.origin - nextOrigin) * this.pxPerIndex;
      this.origin = nextOrigin;
    }

    const width = Math.max(240, (highest - this.origin + 2) * this.pxPerIndex + PAD * 2);
    this.els.track.style.width = `${width}px`;

    this.els.keys.replaceChildren();
    let previousX = -Infinity;

    keyframes.forEach((stamp, i) => {
      const x = (indices[i] - this.origin) * this.pxPerIndex;

      const key = document.createElement("button");
      key.type = "button";
      key.className = "keyframe";
      key.style.left = `${x}px`;
      key.dataset.stamp = stamp.join("-");
      key.title = formatStamp(stamp, units);

      const dot = document.createElement("span");
      dot.className = "keyframe__dot";
      key.append(dot);

      if (x - previousX >= 62) {
        const label = document.createElement("span");
        label.className = "keyframe__label";
        label.textContent = formatStamp(stamp, units);
        key.append(label);
        previousX = x;
      }

      key.addEventListener("pointerdown", (event) => {
        event.stopPropagation();
        this.dragging = false;
        this.onCursor(stamp);
      });
      key.addEventListener("click", (event) => {
        event.stopPropagation();
      });

      this.els.keys.append(key);
    });

    this.els.playhead.style.left = `${(cursorIndex - this.origin) * this.pxPerIndex}px`;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
