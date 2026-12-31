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
 * 某一层的取值方式。文字值按列表索引写入 Stamp，显示时再映射回文字。
 * 顶层数字有限范围是循环相位；低层数字有限范围是该上级值下的有限枚举。
 */
export type TimeValueSpec =
  | {
      kind: "number";
      min: number;
      /** null = 无限；顶层数字上限留空表示不循环、按绝对年份增长。 */
      max: number | null;
    }
  | { kind: "text"; values: string[] };

/** 某一层的特殊值规则：命中这些值时，下一层改用 child。 */
export interface CalendarSpecialSpec {
  /** 顶层数字循环时是相位值；顶层数字无限/文字时是实际值/索引；低层是实际值/索引。 */
  values: number[];
  child: CalendarLevelSpec;
}

/**
 * 通用历法层。层数不固定；每个节点都可以有自己的下一层，并可为指定值覆盖下一层规则。
 * `label` 是单位名（年/月/日/季/…），用于界面、特殊规则标题、显示和省略区间。
 */
export interface CalendarLevelSpec {
  label: string;
  values: TimeValueSpec;
  child?: CalendarLevelSpec;
  specials?: CalendarSpecialSpec[];
}

/** 用户可以完全自定义历法。顶层是“年/纪元”，往下可以添加任意多层。 */
export interface CustomCalendarSpec {
  root: CalendarLevelSpec;
}

/**
 * 档案级时间轴设置。旧的 v4 档案没有这个字段，读取时按原来的 units 推断。
 * start/end 都是顶层值；文字顶层时起点/终点由历法结构固定，这两个字段会被忽略。
 */
export interface ArchiveTimeConfig {
  mode: "calendar" | "custom" | "radix";
  /** 公元前开关；开启后年份不允许 0，-1 的下一格是 1。 */
  bce?: boolean;
  start?: number | null;
  end?: number | null;
  /** 省略区间（两端都包含，完整时间点）。显示时压缩，不删除语义日期。 */
  hidden?: { from: Stamp; to: Stamp }[];
  custom?: CustomCalendarSpec;
}

/** 行内格式片段。`start`/`end` 是正文里的 UTF-16 区间 `[start, end)`，
 * 同一段文字可以同时有加粗、斜体等属性；多个片段之间不重叠。
 */
export type InlineTagKind = "temporary" | "pending";

/** 计算标记的数据范围；缺省 = 当前标记所在板块的全部可见条目。 */
export interface MarkerScope {
  /** 明确只取这些条目里的数据。 */
  entries: string[];
  /** 明确取这些板块里的全部可见条目。 */
  sections: string[];
}

/** 行内数据标记：类型就是数据名；数据可以是数字、文本或留空。 */
export interface DataMarker {
  id: string;
  kind: "data";
  /** 数据名（可选）；留空时只是普通的固定值标记，不参与按名称统计。 */
  name: string;
  /** 原始输入值（字符串）；数字是否合法只在参与计算时判断。 */
  value: string;
}

/** 行内计算标记：公式文本；结果永远派生，不写存档。 */
export interface CalcMarker {
  id: string;
  kind: "calc";
  /** 可选数据名；有名称的公式结果也能被 COUNT/SUM 等按名称聚合。 */
  name: string;
  formula: string;
  /** 缺省 = 当前所在板块的全部可见数据；显式给出时只取这些条目/板块。 */
  scope?: MarkerScope;
}

export type InlineMarker = DataMarker | CalcMarker;

/**
 * 一张图片。图片以 data URL 直接存进 `.stararchive`，保证单文件可移动。
 * `width` / `height` 是像素尺寸，用来在地图/画廊里预留比例。
 */
export interface ImageAsset {
  id: string;
  /** `data:image/...;base64,...` */
  data: string;
  width: number;
  height: number;
  /** 原始文件名，仅用于 alt / 提示。 */
  name: string;
}

/** 地图上的归一化坐标：0,0 是左上角，1,1 是右下角。 */
export interface MapPosition {
  x: number;
  y: number;
}

export type SectionKind = "text" | "map";

/** 地图底图的一次关键帧；从该时间点起改用这张底图。 */
export interface MapBackgroundRevision {
  id: string;
  stamp: Stamp;
  /** 现实时间（毫秒），用于显示和排序兜底。 */
  at: number;
  image: ImageAsset;
}

/** 地图板块的底图历史；缺省或为空时兼容 v8 的静态 background。 */
export interface SectionMap {
  /** v8 及更早的静态底图；仅作为读档兼容时的历史回退，不再写入新的底图修改。 */
  background?: ImageAsset | null;
  /** v9 起按时间点生效的底图关键帧。 */
  backgroundRevisions?: MapBackgroundRevision[];
}

/** 板块头像：显示用的小方形缩略图 + 来源图片/裁剪信息（便于之后重新调整）。 */
export interface SectionAvatar {
  /** 来源图片在板块条目版本或地图底图里的 ImageAsset.id；仅用于再次编辑定位。 */
  sourceImageId: string;
  /** 裁剪中心在原图里的归一化位置（0~1）。 */
  x: number;
  y: number;
  /** 裁剪正方形边长占原图短边的比例（0.05~1）。 */
  size: number;
  /** 实际显示用的方形缩略图（通常是 WebP data URL）。 */
  data: string;
  width: number;
  height: number;
  name: string;
}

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
  /**
   * 原子行内图片：引用 `Revision.images` 里的图片 id。图片不占正文文字，
   * 和标签一样是零宽片段（`start === end`），位置就是插入位置。
   */
  imageId?: string;
  /**
   * 原子行内数据/计算标记。和标签/图片一样不占正文文字，`start === end`；
   * 可见文字由标记本身和当前时间点派生，不写进 `body`。
   */
  marker?: InlineMarker;
}

export interface ArchiveMeta {
  id: string;
  name: string;
  units: TimeUnit[];
  /** 自定义历法、开始/结束时间、省略时间等；旧档案可缺省。 */
  time?: ArchiveTimeConfig;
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

/** 板块：文字板块（`kind` 缺省）或地图板块；名称/标签/备注不参与时间旅行。 */
export interface Section {
  id: string;
  name: string;
  tags: string[];
  note: string;
  /** 缺省为普通文字板块；`map` 是地图板块。 */
  kind?: SectionKind;
  /** 地图板块的底图；普通板块没有这个字段。 */
  map?: SectionMap;
  /** 最后一次编辑的现实时间（毫秒），用于侧栏默认按最近编辑排序；旧存档可缺省。 */
  updatedAt?: number;
  /** 板块备注里的行内格式；为空时省略。 */
  noteSpans?: TextSpan[];
  /** 板块头像；不参与时间旅行，也不显示在侧栏列表。 */
  avatar?: SectionAvatar;
}

/** 条目的一次写入，在时间轴的某个点上生效。 */
export interface Revision {
  id: string;
  stamp: Stamp;
  /** 现实时间（毫秒），仅用于显示与排序兜底。 */
  at: number;
  title: string;
  /** 标题里的行内标记/引用等；为空时省略。标题仍以 title 的纯文字为准。 */
  titleSpans?: TextSpan[];
  body: string;
  /** 正文里的行内格式；为空时省略。 */
  spans?: TextSpan[];
  /** 条目附带的图片；普通板块按 `spans[].imageId` 内联在正文里，地图板块取第一张作为标记。 */
  images?: ImageAsset[];
  /** 地图板块里的归一化位置；普通条目没有这个字段。 */
  mapPos?: MapPosition;
  /** 地图板块物件指向的板块 id；有值时是板块物件，没有时按旧版图片条目处理。 */
  mapTargetSectionId?: string;
  /** 地图板块物件的旋转角度（0~360，顺时针，默认 0）。 */
  mapRotation?: number;
  /** 地图板块物件的缩放倍数（0.25~3，默认 1）。 */
  mapScale?: number;
  /** 地图板块物件的图层顺序；数字越大越靠上，默认 0。 */
  mapLayer?: number;
  /** 地图板块物件下方是否显示标题；缺省 true。 */
  mapShowLabel?: boolean;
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
  /** v9 起支持底图关键帧和带数据名的公式标记；旧版 v2~v8 读档时自动升级。 */
  version: 9;
  meta: ArchiveMeta;
  sections: Section[];
  entries: Entry[];
}
