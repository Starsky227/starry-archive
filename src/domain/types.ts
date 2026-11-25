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
}

/** 条目的一次写入，在时间轴的某个点上生效。 */
export interface Revision {
  id: string;
  stamp: Stamp;
  /** 现实时间（毫秒），仅用于显示与排序兜底。 */
  at: number;
  title: string;
  body: string;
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
  version: 2;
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
