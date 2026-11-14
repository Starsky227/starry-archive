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

/** 板块类型：普通板块；实体板块是「人物/物品」这类固定条目的板块。 */
export type SectionKind = "normal" | "entity";

export interface ArchiveMeta {
  id: string;
  name: string;
  units: TimeUnit[];
  /** 侧栏置顶的标签，方便一键跳到对应品类。 */
  pinnedTags: string[];
  /** 现实时间（毫秒），用于列表排序，与时间轴无关。 */
  createdAt: number;
  updatedAt: number;
}

export interface Section {
  id: string;
  name: string;
  kind: SectionKind;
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
  /** 条目自身的标签（实体的 性别/种族 等）。 */
  tags: string[];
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
