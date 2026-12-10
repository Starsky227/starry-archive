/** 领域模型：档案 = 自定义时间轴 + 板块 + 带版本链的条目。 */

/** 时间点：与档案的时间单位等长的整数向量，如 [2010, 11, 1]。 */
export type Stamp = number[];

/**
 * 一个时间维度。
 * `max` 是该维度的上界（含），null 表示无上限（年、页码这类）。
 */
export interface TimeUnit {
  label: string;
  max: number | null;
}

/**
 * 行内格式片段。`start`/`end` 是正文里的 UTF-16 区间 `[start, end)`，
 * 同一段文字可以同时有加粗、斜体等属性；多个片段之间不重叠。
 */
export type InlineTagKind = "temporary" | "pending";

export interface TextSpan {
  start: number;
  end: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  /** 行内链接目标（目前只支持板块）；显示文字就是正文里的这一段。 */
  sectionId?: string;
  /**
   * 原子行内标签。标签不占正文文字：`start === end`，显示为编辑器里的一个 chip。
   * `temporary` 过 `tagAt` 之后派生为「待更新」；`pending` 一直显示「待更新」。
   */
  tag?: InlineTagKind;
  /** 标签写入时的时间点；`temporary` 用它派生待更新，`pending` 不依赖它。 */
  tagAt?: Stamp;
}

export interface ArchiveMeta {
  id: string;
  name: string;
  units: TimeUnit[];
  /** 侧栏置顶的标签，方便一键跳到对应品类。 */
  pinnedTags: string[];
  /**
   * 见过的标签池：包含正在被板块使用的标签，也包含暂时没有任何板块在用的「闲置标签」。
   * 从板块上移除标签只影响板块本身，不会把它从标签池里删掉；要清掉闲置标签得走「清理闲置标签」。
   */
  tagPool: string[];
  /** 现实时间（毫秒），用于列表排序，与时间轴无关。 */
  createdAt: number;
  updatedAt: number;
}

/** 板块只有一种：名称 + 标签 + 备注，不参与时间旅行。 */
export interface Section {
  id: string;
  name: string;
  tags: string[];
  note: string;
  /** 最后一次编辑的现实时间（毫秒），用于侧栏默认按最近编辑排序；旧存档可缺省。 */
  updatedAt?: number;
  /** 板块备注里的行内格式；为空时省略。 */
  noteSpans?: TextSpan[];
}

/** 条目的一次写入，在时间轴的某个点上生效。 */
export interface Revision {
  id: string;
  stamp: Stamp;
  /** 现实时间（毫秒），仅用于显示与排序兜底。 */
  at: number;
  title: string;
  body: string;
  /** 正文里的行内格式；为空时省略。 */
  spans?: TextSpan[];
  /** 该时间点起条目被移除。 */
  removed: boolean;
}

export interface Entry {
  id: string;
  sectionId: string;
  /** 版本链，按 stamp 升序，永不删改既有版本。 */
  revisions: Revision[];
}

export interface ArchiveDoc {
  version: 3;
  meta: ArchiveMeta;
  sections: Section[];
  entries: Entry[];
}

/** 档案库列表用的轻量摘要。 */
export interface ArchiveSummary {
  id: string;
  name: string;
  units: TimeUnit[];
  sectionCount: number;
  entryCount: number;
  updatedAt: number;
}
