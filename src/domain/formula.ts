/**
 * 行内数据/计算标记的公式解析与求值。
 *
 * 这一层不碰 DOM：数据范围、条目的当前投影和公式结果都在这里算成纯数据。
 * 计算标记的结果永远是派生的，不写回存档。
 */

import type {
  ArchiveDoc,
  CalcMarker,
  DataMarker,
  InlineMarker,
  MarkerScope,
  Stamp,
  TextSpan,
} from "./types.ts";
import { createAxis, compareStamps, periodStartForAxis, stampKey } from "./time.ts";
import { keyframeStamps, projectSections } from "./project.ts";
import { isMarkerId } from "./marks.ts";

/** 某个时间点实际可见的条目；草稿可以在交给公式引擎前替换/追加到这里。 */
export interface MarkerSnapshotEntry {
  entryId: string | null;
  sectionId: string;
  /** 正文里的标记区间。 */
  spans: readonly TextSpan[];
  /** 标题里的标记区间；标题和正文同属一个条目，一起参与计数/引用。 */
  titleSpans?: readonly TextSpan[];
}

export interface MarkerEvalOptions {
  /** 当前分屏的显示时间；previous() 的时间跨度以它为基准。 */
  at: Stamp;
  /** 当前显示快照里的可见条目（含未保存草稿）。 */
  entries: readonly MarkerSnapshotEntry[];
}

export interface FormulaErrorInfo {
  code: string;
  message: string;
}

/** 渲染一个行内标记需要的全部信息。 */
export interface MarkerDisplay {
  text: string;
  /** 格式不合规（空数据名/公式语法错误等），界面据此显示感叹号。 */
  invalid?: boolean;
  /** 运行时的具体错误；即使 invalid 为空也可能有 error（如 #DIV/0!）。 */
  error?: FormulaErrorInfo;
}

export const MARKER_REF_PREFIX = "@";

export function markerReference(id: string): string {
  return `${MARKER_REF_PREFIX}${id}`;
}

export function formatMarkerNumber(value: number): string {
  if (!Number.isFinite(value)) return "#NUM!";
  if (value === 0 || Object.is(value, -0) || Math.abs(value) < 1e-12) return "0";
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
  const rounded = Number(value.toFixed(10));
  if (Number.isInteger(rounded)) return String(rounded);
  return rounded.toFixed(10).replace(/\.?0+$/, "");
}

export function parseNumericText(raw: string): number | null {
  const text = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** 数据名是否有效（数据值可以是数字、文本或空）。 */
export function dataMarkerName(marker: DataMarker): string {
  return marker.name.trim();
}

/** 任何标记（固定值或公式）的可选数据名；空名称不参与按名称聚合。 */
export function markerName(marker: InlineMarker): string {
  return marker.name.trim();
}

/** 数据标记作为普通显示文字；数据为空时显示数据名。 */
export function dataMarkerText(marker: DataMarker): string {
  const value = marker.value.trim();
  if (value) return value;
  const name = marker.name.trim();
  return name || "固定值";
}

/** 纯显示兜底：即使还没算到结果，也能把标记画出来。 */
export function fallbackMarkerDisplay(marker: InlineMarker): MarkerDisplay {
  if (marker.kind === "data") {
    return { text: dataMarkerText(marker) };
  }
  return {
    text: "#ERROR!",
    error: { code: "#ERROR!", message: "公式尚未计算" },
  };
}

/* ---------- 公式词法与语法 ---------- */

type Token =
  | { type: "number"; value: number; at: number }
  | { type: "string"; value: string; at: number }
  | { type: "ref"; id: string; at: number }
  | { type: "name"; value: string; at: number }
  | { type: "op"; value: string; at: number }
  | { type: "eof"; at: number };

export type FormulaExpr =
  | { type: "number"; value: number }
  | { type: "string"; value: string }
  | { type: "ref"; id: string }
  | { type: "name"; value: string }
  | { type: "unary"; op: "+" | "-"; expr: FormulaExpr }
  | {
      type: "binary";
      op: "+" | "-" | "*" | "/" | "^" | "=" | "<>" | "<" | "<=" | ">" | ">=";
      left: FormulaExpr;
      right: FormulaExpr;
    }
  | { type: "call"; name: string; args: FormulaExpr[] };

const FUNCTIONS = new Set([
  "COUNT",
  "SUM",
  "AVERAGE",
  "AVG",
  "MIN",
  "MAX",
  "ROUND",
  "INT",
  "ABS",
  "IF",
  "PREVIOUS",
]);
const SINGLE_OPERATORS = new Set(["+", "-", "*", "/", "^", "(", ")", ",", "=", "<", ">"]);
const TWO_CHAR_OPERATORS = new Set(["<=", ">=", "<>"]);

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_\u0080-\uffff]/.test(ch);
}

function isIdentChar(ch: string): boolean {
  return /[A-Za-z0-9_\u0080-\uffff]/.test(ch);
}

function tokenizeFormula(source: string): { tokens: Token[] } | { error: string } {
  let text = source.trim();
  if (text.startsWith("=")) text = text.slice(1).trim();
  if (!text) return { error: "公式不能为空" };

  const tokens: Token[] = [];
  let index = 0;

  while (index < text.length) {
    const ch = text[index];

    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = index;
      index += 1;
      let value = "";
      let closed = false;
      while (index < text.length) {
        const current = text[index];
        if (current === "\\") {
          const next = text[index + 1];
          if (next === undefined) return { error: "字符串没有闭合" };
          if (next === "n") value += "\n";
          else if (next === "t") value += "\t";
          else value += next;
          index += 2;
          continue;
        }
        if (current === quote) {
          index += 1;
          closed = true;
          break;
        }
        value += current;
        index += 1;
      }
      if (!closed) return { error: "字符串没有闭合" };
      tokens.push({ type: "string", value, at: start });
      continue;
    }

    if (ch === MARKER_REF_PREFIX) {
      const start = index;
      index += 1;
      const idStart = index;
      while (index < text.length && /[A-Za-z0-9_]/.test(text[index])) index += 1;
      const id = text.slice(idStart, index);
      if (!id) return { error: "@ 后面必须跟引用 ID" };
      if (!isMarkerId(id)) return { error: "标记引用 ID 含非法字符" };
      tokens.push({ type: "ref", id, at: start });
      continue;
    }

    if (/\d/.test(ch) || (ch === "." && /\d/.test(text[index + 1] ?? ""))) {
      const start = index;
      const match = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(index));
      if (!match) return { error: "数字格式不正确" };
      const value = Number(match[0]);
      if (!Number.isFinite(value)) return { error: "数字超出范围" };
      tokens.push({ type: "number", value, at: start });
      index += match[0].length;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = index;
      while (index < text.length && isIdentChar(text[index])) index += 1;
      tokens.push({ type: "name", value: text.slice(start, index), at: start });
      continue;
    }

    const two = text.slice(index, index + 2);
    if (TWO_CHAR_OPERATORS.has(two)) {
      tokens.push({ type: "op", value: two, at: index });
      index += 2;
      continue;
    }
    if (SINGLE_OPERATORS.has(ch)) {
      tokens.push({ type: "op", value: ch, at: index });
      index += 1;
      continue;
    }

    return { error: `无法识别的字符「${ch}」` };
  }

  tokens.push({ type: "eof", at: text.length });
  return { tokens };
}

interface ParseState {
  tokens: Token[];
  index: number;
}

function peek(state: ParseState): Token {
  return state.tokens[state.index];
}

function isOp(token: Token, value: string): boolean {
  return token.type === "op" && token.value === value;
}

function parseExpression(state: ParseState): FormulaExpr {
  return parseComparison(state);
}

function isComparisonOp(token: Token): boolean {
  return (
    token.type === "op" &&
    (token.value === "=" ||
      token.value === "<>" ||
      token.value === "<" ||
      token.value === "<=" ||
      token.value === ">" ||
      token.value === ">=")
  );
}

function parseComparison(state: ParseState): FormulaExpr {
  let left = parseAdditive(state);
  while (isComparisonOp(peek(state))) {
    const op = (peek(state) as { type: "op"; value: string }).value as
      | "="
      | "<>"
      | "<"
      | "<="
      | ">"
      | ">=";
    state.index += 1;
    left = { type: "binary", op, left, right: parseAdditive(state) };
  }
  return left;
}

function parseAdditive(state: ParseState): FormulaExpr {
  let left = parseMultiplicative(state);
  while (isOp(peek(state), "+") || isOp(peek(state), "-")) {
    const op = (peek(state) as { type: "op"; value: string }).value as "+" | "-";
    state.index += 1;
    left = { type: "binary", op, left, right: parseMultiplicative(state) };
  }
  return left;
}

function parseMultiplicative(state: ParseState): FormulaExpr {
  let left = parseUnary(state);
  while (isOp(peek(state), "*") || isOp(peek(state), "/")) {
    const op = (peek(state) as { type: "op"; value: string }).value as "*" | "/";
    state.index += 1;
    left = { type: "binary", op, left, right: parseUnary(state) };
  }
  return left;
}

function parseUnary(state: ParseState): FormulaExpr {
  if (isOp(peek(state), "+") || isOp(peek(state), "-")) {
    const op = (peek(state) as { type: "op"; value: string }).value as "+" | "-";
    state.index += 1;
    return { type: "unary", op, expr: parseUnary(state) };
  }
  return parsePower(state);
}

function parsePower(state: ParseState): FormulaExpr {
  const base = parsePrimary(state);
  if (isOp(peek(state), "^")) {
    state.index += 1;
    // 数学惯例：^ 右结合，且一元负号在幂的外面（-2^2 = -4）。
    return { type: "binary", op: "^", left: base, right: parseUnary(state) };
  }
  return base;
}

function parsePrimary(state: ParseState): FormulaExpr {
  const token = peek(state);

  if (token.type === "number") {
    state.index += 1;
    return { type: "number", value: token.value };
  }
  if (token.type === "string") {
    state.index += 1;
    return { type: "string", value: token.value };
  }
  if (token.type === "ref") {
    state.index += 1;
    return { type: "ref", id: token.id };
  }
  if (token.type === "name") {
    state.index += 1;
    if (isOp(peek(state), "(")) {
      state.index += 1;
      const args: FormulaExpr[] = [];
      if (!isOp(peek(state), ")")) {
        while (true) {
          args.push(parseExpression(state));
          if (isOp(peek(state), ",")) {
            state.index += 1;
            continue;
          }
          break;
        }
      }
      if (!isOp(peek(state), ")")) throw new Error("缺少右括号");
      state.index += 1;
      return { type: "call", name: token.value.toUpperCase(), args };
    }
    return { type: "name", value: token.value };
  }
  if (isOp(token, "(")) {
    state.index += 1;
    const inner = parseExpression(state);
    if (!isOp(peek(state), ")")) throw new Error("缺少右括号");
    state.index += 1;
    return inner;
  }
  throw new Error("公式不完整");
}

export function parseFormula(source: string): { expr: FormulaExpr } | { error: string } {
  const lexed = tokenizeFormula(source);
  if ("error" in lexed) return lexed;
  const state: ParseState = { tokens: lexed.tokens, index: 0 };
  try {
    const expr = parseExpression(state);
    if (peek(state).type !== "eof") throw new Error("公式末尾有多余内容");
    return { expr };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "公式语法错误" };
  }
}

function isIntegerLiteral(expr: FormulaExpr): expr is { type: "number"; value: number } {
  return expr.type === "number" && Number.isInteger(expr.value);
}

function validateCall(node: Extract<FormulaExpr, { type: "call" }>): string | null {
  const name = node.name;
  if (!FUNCTIONS.has(name)) return `不支持的函数：${name}`;

  if (name === "PREVIOUS") {
    if (node.args.length > 2) return "previous 最多接受两个参数：previous(ID, 时间跨度)";
    if (node.args.length >= 1) {
      const first = node.args[0];
      const firstIsRef = first.type === "ref";
      const firstIsSpan = isIntegerLiteral(first);
      if (!firstIsRef && !firstIsSpan) {
        return "previous 的第一个参数必须是标记引用或时间跨度数字";
      }
      if (node.args.length === 2) {
        if (!firstIsRef || !isIntegerLiteral(node.args[1])) {
          return "previous(ID, 时间跨度) 的 ID 必须是标记引用，时间跨度必须是正整数";
        }
      }
    }
    return null;
  }

  if (name === "COUNT" || name === "SUM" || name === "AVERAGE" || name === "AVG" || name === "MIN" || name === "MAX") {
    if (node.args.length !== 1) return `${name} 需要且只能接收一个数据类型参数`;
    const arg = node.args[0];
    if (arg.type !== "string" && arg.type !== "name" && arg.type !== "ref") {
      return `${name} 的参数必须是数据名或数据标记引用`;
    }
    return null;
  }

  if (name === "ROUND") {
    if (node.args.length < 1 || node.args.length > 2) return "ROUND 接受 1 到 2 个参数";
    return null;
  }

  if (name === "INT") {
    if (node.args.length !== 1) return "INT 只接受一个参数";
    return null;
  }

  if (name === "ABS") {
    if (node.args.length !== 1) return "ABS 只接受一个参数";
    return null;
  }

  if (name === "IF") {
    if (node.args.length < 2 || node.args.length > 3) {
      return "IF 接受 2 到 3 个参数：IF(条件, 真, 假)";
    }
    return null;
  }

  return null;
}

function validateExpr(expr: FormulaExpr): string | null {
  switch (expr.type) {
    case "name":
      return `未知名称「${expr.value}」；数据名请写成字符串，例如 "粮食"`;
    case "unary":
      return validateExpr(expr.expr);
    case "binary":
      return validateExpr(expr.left) ?? validateExpr(expr.right);
    case "call": {
      const own = validateCall(expr);
      if (own) return own;
      for (const arg of expr.args) {
        const error = validateArg(expr.name, arg);
        if (error) return error;
      }
      return null;
    }
    default:
      return null;
  }
}

function validateArg(functionName: string, arg: FormulaExpr): string | null {
  if (
    functionName === "COUNT" ||
    functionName === "SUM" ||
    functionName === "AVERAGE" ||
    functionName === "AVG" ||
    functionName === "MIN" ||
    functionName === "MAX" ||
    functionName === "PREVIOUS"
  ) {
    // 这些函数的参数会被特殊解释（类型名 / 引用 ID / 时间跨度），不再按普通数值参数校验。
    return null;
  }
  return validateExpr(arg);
}

/** 公式本身的结构/函数/参数个数是否合规；不检查引用目标是否存在。 */
export function validateFormulaSyntax(source: string, levelCount?: number): string | null {
  const parsed = parseFormula(source);
  if ("error" in parsed) return parsed.error;
  const error = validateExpr(parsed.expr);
  if (error) return error;

  if (levelCount !== undefined) {
    const spanError = validatePreviousSpans(parsed.expr, levelCount);
    if (spanError) return spanError;
  }
  return null;
}

function validatePreviousSpans(expr: FormulaExpr, levelCount: number): string | null {
  switch (expr.type) {
    case "unary":
      return validatePreviousSpans(expr.expr, levelCount);
    case "binary":
      return validatePreviousSpans(expr.left, levelCount) ?? validatePreviousSpans(expr.right, levelCount);
    case "call": {
      if (expr.name === "PREVIOUS") {
        let spanExpr: FormulaExpr | undefined;
        if (expr.args.length === 2) spanExpr = expr.args[1];
        else if (expr.args.length === 1 && expr.args[0].type === "number") spanExpr = expr.args[0];
        if (spanExpr) {
          if (spanExpr.type !== "number" || !Number.isInteger(spanExpr.value)) {
            return "previous 的时间跨度必须是正整数";
          }
          if (spanExpr.value < 1 || spanExpr.value > levelCount) {
            return `previous 的时间跨度必须在 1 到 ${levelCount} 之间`;
          }
        }
      }
      for (const arg of expr.args) {
        const error = validatePreviousSpans(arg, levelCount);
        if (error) return error;
      }
      return null;
    }
    default:
      return null;
  }
}

export function validateMarkerFormat(
  marker: InlineMarker,
  levelCount?: number,
): string | null {
  if (marker.kind === "data") return null;
  return validateFormulaSyntax(marker.formula, levelCount);
}

/* ---------- 求值 ---------- */

interface EvalResult {
  ok: boolean;
  value: number;
  error?: FormulaErrorInfo;
}

function ok(value: number): EvalResult {
  return { ok: true, value };
}

function failed(code: string, message: string): EvalResult {
  return { ok: false, value: 0, error: { code, message } };
}

function isFormulaFailure(value: unknown): value is { ok: false; error: FormulaErrorInfo } {
  return typeof value === "object" && value !== null && (value as { ok?: unknown }).ok === false;
}

interface MarkerLocation {
  marker: InlineMarker;
  sectionId: string;
  entryId: string | null;
}

interface MarkerContext {
  at: Stamp;
  locations: MarkerLocation[];
  byId: Map<string, MarkerLocation[]>;
  results: Map<string, EvalResult>;
  visiting: Set<string>;
}

type FormulaValue = number | string | boolean;

type ValueResult =
  | { ok: true; value: FormulaValue }
  | { ok: false; error: FormulaErrorInfo };

function valueNumber(value: ValueResult, context: string): EvalResult {
  if (!value.ok) return { ok: false, value: 0, error: value.error };
  if (typeof value.value !== "number") {
    return failed("#VALUE!", `${context} 需要数字`);
  }
  return ok(value.value);
}

function isTruthy(value: FormulaValue): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  return value.length > 0;
}

function entriesFromDoc(doc: ArchiveDoc, at: Stamp): MarkerSnapshotEntry[] {
  const result: MarkerSnapshotEntry[] = [];
  for (const projected of projectSections(doc, at)) {
    for (const entry of projected.entries) {
      result.push({
        entryId: entry.entryId,
        sectionId: sectionIdOf(projected),
        spans: entry.spans,
        titleSpans: entry.titleSpans,
      });
    }
  }
  return result;
}

function sectionIdOf(projected: ReturnType<typeof projectSections>[number]): string {
  return projected.section.id;
}

function buildLocations(entries: readonly MarkerSnapshotEntry[]): MarkerLocation[] {
  const locations: MarkerLocation[] = [];
  for (const entry of entries) {
    for (const span of [...entry.spans, ...(entry.titleSpans ?? [])]) {
      if (!span.marker) continue;
      locations.push({
        marker: span.marker,
        sectionId: entry.sectionId,
        entryId: entry.entryId,
      });
    }
  }
  return locations;
}

function buildContext(at: Stamp, entries: readonly MarkerSnapshotEntry[]): MarkerContext {
  const locations = buildLocations(entries);
  const byId = new Map<string, MarkerLocation[]>();
  for (const location of locations) {
    const list = byId.get(location.marker.id);
    if (list) list.push(location);
    else byId.set(location.marker.id, [location]);
  }
  return {
    at,
    locations,
    byId,
    results: new Map(),
    visiting: new Set(),
  };
}

function scopeMarkerScope(marker: CalcMarker): MarkerScope | undefined {
  const scope = marker.scope;
  if (!scope) return undefined;
  if (scope.entries.length === 0 && scope.sections.length === 0) return undefined;
  return scope;
}

/** 标记所在条目可见时，按当前作用域挑出参与聚合的具名标记（固定值和公式都可）。 */
function markersInScope(context: MarkerContext, location: MarkerLocation): MarkerLocation[] {
  const marker = location.marker;
  const scope = marker.kind === "calc" ? scopeMarkerScope(marker) : undefined;

  return context.locations.filter((item) => {
    // 聚合参数所在的标记自身不进入参数集合，避免 SUM("总量") 自己引用自己。
    if (item === location) return false;
    if (!markerName(item.marker)) return false;
    if (scope) {
      if (item.entryId && scope.entries.includes(item.entryId)) return true;
      if (scope.sections.includes(item.sectionId)) return true;
      return false;
    }
    return item.sectionId === location.sectionId;
  });
}

interface MarkerEngineOptions {
  doc: ArchiveDoc;
  current: MarkerContext;
}

class MarkerEngine {
  private readonly doc: ArchiveDoc;
  private readonly current: MarkerContext;
  private readonly keyframes: Stamp[];
  private readonly axis: ReturnType<typeof createAxis>;
  private readonly historical = new Map<string, MarkerContext>();

  constructor(options: MarkerEngineOptions) {
    this.doc = options.doc;
    this.current = options.current;
    this.keyframes = keyframeStamps(this.doc);
    this.axis = createAxis(this.doc.meta.units, this.keyframes, {
      time: this.doc.meta.time,
    });
  }

  /** 取一个标记在当前上下文的结果；给公式里的直接引用用。 */
  evaluateLocation(context: MarkerContext, location: MarkerLocation): EvalResult {
    const id = location.marker.id;
    const duplicates = context.byId.get(id)?.length ?? 0;
    if (duplicates > 1) {
      return failed("#REF!", `标记引用 ID 重复：${id}`);
    }

    const cached = context.results.get(id);
    if (cached) return cached;

    if (context.visiting.has(id)) {
      return failed("#CYCLE!", `标记「${id}」循环引用`);
    }

    context.visiting.add(id);
    let result: EvalResult;
    if (location.marker.kind === "data") {
      const numeric = parseNumericText(location.marker.value);
      const name = markerName(location.marker);
      result =
        numeric === null
          ? failed("#VALUE!", `${name ? `数据标记「${name}」` : "固定值标记"}没有数字数据`)
          : ok(numeric);
    } else {
      result = this.evaluateCalc(context, location, location.marker);
    }
    context.visiting.delete(id);
    context.results.set(id, result);
    return result;
  }

  private evaluateCalc(
    context: MarkerContext,
    location: MarkerLocation,
    marker: CalcMarker,
  ): EvalResult {
    const parsed = parseFormula(marker.formula);
    if ("error" in parsed) {
      return failed("#ERROR!", parsed.error);
    }
    const structural = validateExpr(parsed.expr);
    if (structural) return failed("#ERROR!", structural);

    const evaluated = this.evalExpr(parsed.expr, context, location);
    const numeric = valueNumber(evaluated, "公式结果");
    if (!numeric.ok) return numeric;
    if (!Number.isFinite(numeric.value)) {
      return failed("#NUM!", "公式结果不是有限数字");
    }
    return numeric;
  }

  private evalExpr(expr: FormulaExpr, context: MarkerContext, owner: MarkerLocation): ValueResult {
    switch (expr.type) {
      case "number":
        return { ok: true, value: expr.value };
      case "string":
        return { ok: true, value: expr.value };
      case "name":
        return { ok: false, error: { code: "#NAME?", message: `未知名称：${expr.value}` } };
      case "ref": {
        const target =
          context.byId.get(expr.id)?.length === 1 ? context.byId.get(expr.id)?.[0] : undefined;
        if (!target) {
          return { ok: false, error: { code: "#REF!", message: `找不到标记引用：${expr.id}` } };
        }
        const result = this.evaluateLocation(context, target);
        if (!result.ok) {
          return { ok: false, error: result.error ?? { code: "#ERROR!", message: "标记计算失败" } };
        }
        return { ok: true, value: result.value };
      }
      case "unary": {
        const inner = valueNumber(this.evalExpr(expr.expr, context, owner), "一元运算");
        if (!inner.ok) return { ok: false, error: inner.error ?? { code: "#VALUE!", message: "一元运算失败" } };
        return { ok: true, value: expr.op === "-" ? -inner.value : inner.value };
      }
      case "binary": {
        if (
          expr.op === "=" ||
          expr.op === "<>" ||
          expr.op === "<" ||
          expr.op === "<=" ||
          expr.op === ">" ||
          expr.op === ">="
        ) {
          const left = this.evalExpr(expr.left, context, owner);
          if (!left.ok) return left;
          const right = this.evalExpr(expr.right, context, owner);
          if (!right.ok) return right;
          return this.compare(expr.op, left.value, right.value);
        }
        const left = valueNumber(this.evalExpr(expr.left, context, owner), "运算");
        if (!left.ok) return { ok: false, error: left.error ?? { code: "#VALUE!", message: "运算失败" } };
        const right = valueNumber(this.evalExpr(expr.right, context, owner), "运算");
        if (!right.ok) return { ok: false, error: right.error ?? { code: "#VALUE!", message: "运算失败" } };
        return this.binary(expr.op, left.value, right.value);
      }
      case "call":
        return this.evalCall(expr, context, owner);
    }
  }

  private compare(
    op: "=" | "<>" | "<" | "<=" | ">" | ">=",
    left: FormulaValue,
    right: FormulaValue,
  ): ValueResult {
    if (op === "=" || op === "<>") {
      const equal =
        typeof left === typeof right &&
        (left as string | number | boolean) === (right as string | number | boolean);
      return { ok: true, value: op === "=" ? equal : !equal };
    }

    const bothNumbers = typeof left === "number" && typeof right === "number";
    const bothStrings = typeof left === "string" && typeof right === "string";
    if (!bothNumbers && !bothStrings) {
      return {
        ok: false,
        error: { code: "#VALUE!", message: "大小比较需要两边同为数字或同为文本" },
      };
    }
    let result = false;
    if (bothNumbers) {
      const a = left as number;
      const b = right as number;
      if (op === "<") result = a < b;
      else if (op === "<=") result = a <= b;
      else if (op === ">") result = a > b;
      else if (op === ">=") result = a >= b;
    } else {
      const a = left as string;
      const b = right as string;
      if (op === "<") result = a < b;
      else if (op === "<=") result = a <= b;
      else if (op === ">") result = a > b;
      else if (op === ">=") result = a >= b;
    }
    return { ok: true, value: result };
  }

  private binary(op: "+" | "-" | "*" | "/" | "^", left: number, right: number): ValueResult {
    let value: number;
    switch (op) {
      case "+":
        value = left + right;
        break;
      case "-":
        value = left - right;
        break;
      case "*":
        value = left * right;
        break;
      case "/":
        if (right === 0) {
          return { ok: false, error: { code: "#DIV/0!", message: "除数不能为 0" } };
        }
        value = left / right;
        break;
      case "^":
        value = left ** right;
        break;
    }
    if (!Number.isFinite(value)) {
      return { ok: false, error: { code: "#NUM!", message: "运算结果不是有限数字" } };
    }
    return { ok: true, value };
  }

  private evalCall(
    call: Extract<FormulaExpr, { type: "call" }>,
    context: MarkerContext,
    owner: MarkerLocation,
  ): ValueResult {
    if (call.name === "PREVIOUS") {
      return this.evalPrevious(call.args, context, owner);
    }

    if (call.name === "IF") {
      if (call.args.length < 2 || call.args.length > 3) {
        return {
          ok: false,
          error: { code: "#VALUE!", message: "IF 接受 2 到 3 个参数：IF(条件, 真, 假)" },
        };
      }
      const condition = this.evalExpr(call.args[0], context, owner);
      if (!condition.ok) return condition;
      const branch = isTruthy(condition.value) ? call.args[1] : call.args[2];
      return branch
        ? this.evalExpr(branch, context, owner)
        : { ok: true, value: false };
    }

    if (
      call.name === "COUNT" ||
      call.name === "SUM" ||
      call.name === "AVERAGE" ||
      call.name === "AVG" ||
      call.name === "MIN" ||
      call.name === "MAX"
    ) {
      const typeResult = this.typeNameFromArg(call.args[0], context);
      if (isFormulaFailure(typeResult)) return typeResult;
      const typeName = typeResult.value;
      const matching = markersInScope(context, owner).filter(
        (item) => markerName(item.marker) === typeName,
      );

      if (call.name === "COUNT") return { ok: true, value: matching.length };

      const numbers: number[] = [];
      for (const item of matching) {
        if (item.marker.kind === "data") {
          const numeric = parseNumericText(item.marker.value);
          if (numeric === null) {
            return {
              ok: false,
              error: {
                code: "#VALUE!",
                message: `数据标记「${typeName}」中有空数据或文本，不能用 ${call.name}`,
              },
            };
          }
          numbers.push(numeric);
        } else {
          const evaluated = this.evaluateLocation(context, item);
          if (!evaluated.ok) {
            return {
              ok: false,
              error: evaluated.error ?? {
                code: "#VALUE!",
                message: `公式标记「${typeName}」不能用于 ${call.name}`,
              },
            };
          }
          numbers.push(evaluated.value);
        }
      }

      if (call.name === "SUM") {
        return { ok: true, value: numbers.reduce((sum, value) => sum + value, 0) };
      }
      if (numbers.length === 0) {
        return {
          ok: false,
          error: {
            code: call.name === "AVERAGE" || call.name === "AVG" ? "#DIV/0!" : "#VALUE!",
            message: `没有可用于 ${call.name} 的数字数据`,
          },
        };
      }
      if (call.name === "AVERAGE" || call.name === "AVG") {
        return { ok: true, value: numbers.reduce((sum, value) => sum + value, 0) / numbers.length };
      }
      if (call.name === "MIN") return { ok: true, value: Math.min(...numbers) };
      return { ok: true, value: Math.max(...numbers) };
    }

    if (call.name === "ROUND") {
      if (call.args.length < 1 || call.args.length > 2) {
        return { ok: false, error: { code: "#VALUE!", message: "ROUND 接受 1 到 2 个参数" } };
      }
      const number = valueNumber(this.evalExpr(call.args[0], context, owner), "ROUND");
      if (!number.ok) return { ok: false, error: number.error ?? { code: "#VALUE!", message: "ROUND 参数错误" } };
      let digits = 0;
      if (call.args.length === 2) {
        const rawDigits = valueNumber(this.evalExpr(call.args[1], context, owner), "ROUND");
        if (!rawDigits.ok) return { ok: false, error: rawDigits.error ?? { code: "#VALUE!", message: "ROUND 参数错误" } };
        digits = Math.trunc(rawDigits.value);
      }
      if (!Number.isInteger(digits) || Math.abs(digits) > 15) {
        return { ok: false, error: { code: "#VALUE!", message: "ROUND 的小数位数必须是 -15 到 15 的整数" } };
      }
      const factor = 10 ** digits;
      return { ok: true, value: Math.round(number.value * factor) / factor };
    }

    if (call.name === "INT") {
      if (call.args.length !== 1) {
        return { ok: false, error: { code: "#VALUE!", message: "INT 只接受一个参数" } };
      }
      const number = valueNumber(this.evalExpr(call.args[0], context, owner), "INT");
      if (!number.ok) {
        return {
          ok: false,
          error: number.error ?? { code: "#VALUE!", message: "INT 参数错误" },
        };
      }
      return { ok: true, value: Math.floor(number.value) };
    }

    if (call.name === "ABS") {
      if (call.args.length !== 1) {
        return { ok: false, error: { code: "#VALUE!", message: "ABS 只接受一个参数" } };
      }
      const number = valueNumber(this.evalExpr(call.args[0], context, owner), "ABS");
      if (!number.ok) return { ok: false, error: number.error ?? { code: "#VALUE!", message: "ABS 参数错误" } };
      return { ok: true, value: Math.abs(number.value) };
    }

    return { ok: false, error: { code: "#NAME?", message: `不支持的函数：${call.name}` } };
  }

  private typeNameFromArg(expr: FormulaExpr, context: MarkerContext): { ok: true; value: string } | { ok: false; error: FormulaErrorInfo } {
    if (expr.type === "string") {
      const name = expr.value.trim();
      return name
        ? { ok: true, value: name }
        : { ok: false, error: { code: "#VALUE!", message: "数据名不能为空" } };
    }
    if (expr.type === "name") {
      const name = expr.value.trim();
      return name
        ? { ok: true, value: name }
        : { ok: false, error: { code: "#VALUE!", message: "数据名不能为空" } };
    }
    if (expr.type === "ref") {
      const target = context.byId.get(expr.id)?.length === 1 ? context.byId.get(expr.id)?.[0] : undefined;
      if (!target) return { ok: false, error: { code: "#REF!", message: `找不到标记引用：${expr.id}` } };
      if (!markerName(target.marker)) {
        return { ok: false, error: { code: "#VALUE!", message: "数据标记缺少数据名" } };
      }
      return { ok: true, value: markerName(target.marker) };
    }
    return {
      ok: false,
      error: { code: "#VALUE!", message: "聚合函数的参数必须是数据名或数据标记引用" },
    };
  }

  private evalPrevious(args: FormulaExpr[], context: MarkerContext, owner: MarkerLocation): ValueResult {
    let targetId = owner.marker.id;
    let span: number | undefined;

    if (args.length >= 1) {
      const first = args[0];
      if (first.type === "ref") {
        targetId = first.id;
      } else if (isIntegerLiteral(first)) {
        span = first.value;
      } else {
        return { ok: false, error: { code: "#VALUE!", message: "previous 的第一个参数必须是标记引用或时间跨度" } };
      }
    }

    if (args.length === 2) {
      if (args[0].type !== "ref" || !isIntegerLiteral(args[1])) {
        return { ok: false, error: { code: "#VALUE!", message: "previous(ID, 时间跨度) 的参数格式不正确" } };
      }
      span = args[1].value;
    }
    if (args.length > 2) {
      return { ok: false, error: { code: "#VALUE!", message: "previous 最多接受两个参数" } };
    }

    const count = this.axis.units.length;
    const dimension = span === undefined ? count - 1 : span - 1;
    if (dimension < 0 || dimension >= count) {
      return {
        ok: false,
        error: {
          code: "#VALUE!",
          message: `previous 的时间跨度必须在 1 到 ${Math.max(1, count)} 之间`,
        },
      };
    }

    const cutoff = periodStartForAxis(context.at, dimension, this.axis);
    for (let index = this.keyframes.length - 1; index >= 0; index -= 1) {
      const stamp = this.keyframes[index];
      if (compareStamps(stamp, cutoff) >= 0) continue;
      const previousContext = this.historicalContext(stamp);
      const target = previousContext.byId.get(targetId);
      if (!target || target.length !== 1) continue;
      const result = this.evaluateLocation(previousContext, target[0]);
      if (result.ok && Number.isFinite(result.value)) {
        return { ok: true, value: result.value };
      }
    }
    return { ok: true, value: 0 };
  }

  private historicalContext(stamp: Stamp): MarkerContext {
    const key = stampKey(stamp);
    const cached = this.historical.get(key);
    if (cached) return cached;
    const context = buildContext(stamp, entriesFromDoc(this.doc, stamp));
    this.historical.set(key, context);
    return context;
  }

  displayMap(): Map<string, MarkerDisplay> {
    const map = new Map<string, MarkerDisplay>();
    for (const location of this.current.locations) {
      const id = location.marker.id;
      const locations = this.current.byId.get(id) ?? [];
      if (locations.length > 1) {
        map.set(id, {
          text: "#REF!",
          invalid: true,
          error: { code: "#REF!", message: `标记引用 ID 重复：${id}` },
        });
        continue;
      }
      if (location.marker.kind === "data") {
        map.set(id, this.dataDisplay(location.marker));
      } else if (map.has(id)) {
        continue;
      } else {
        const result = this.evaluateLocation(this.current, location);
        if (result.ok) {
          map.set(id, { text: formatMarkerNumber(result.value) });
        } else {
          const error = result.error ?? { code: "#ERROR!", message: "标记计算失败" };
          map.set(id, {
            text: error.code,
            invalid: error.code === "#ERROR!",
            error,
          });
        }
      }
    }
    return map;
  }

  private dataDisplay(marker: DataMarker): MarkerDisplay {
    const name = markerName(marker);
    const value = marker.value.trim();
    return { text: value || name || "固定值" };
  }
}

/** 求当前显示快照里所有标记的显示值；找不到的标记不会自动补，交给界面兜底。 */
export function evaluateMarkers(
  doc: ArchiveDoc,
  options: MarkerEvalOptions,
): Map<string, MarkerDisplay> {
  const current = buildContext(options.at, options.entries);
  if (current.locations.length === 0) return new Map();
  const engine = new MarkerEngine({ doc, current });
  return engine.displayMap();
}

/** 按现在的显示游标生成一份不带草稿的当前显示条目（导出/预览用）。 */
export function markerEntriesAt(doc: ArchiveDoc, at: Stamp): MarkerSnapshotEntry[] {
  return entriesFromDoc(doc, at);
}

/** 把公式里的标记引用 ID 按映射重写；字符串字面量里的内容不动。 */
export function rewriteMarkerReferences(
  formula: string,
  mapping: ReadonlyMap<string, string>,
): string {
  if (mapping.size === 0) return formula;
  let result = "";
  let index = 0;
  while (index < formula.length) {
    const ch = formula[index];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      result += ch;
      index += 1;
      while (index < formula.length) {
        const current = formula[index];
        result += current;
        index += 1;
        if (current === "\\" && index < formula.length) {
          result += formula[index];
          index += 1;
          continue;
        }
        if (current === quote) break;
      }
      continue;
    }
    if (ch === MARKER_REF_PREFIX) {
      let end = index + 1;
      while (end < formula.length && /[A-Za-z0-9_]/.test(formula[end])) end += 1;
      const id = formula.slice(index + 1, end);
      const replacement = mapping.get(id);
      if (replacement) {
        result += markerReference(replacement);
        index = end;
        continue;
      }
    }
    result += ch;
    index += 1;
  }
  return result;
}

/** 列出公式字符串字面量之外出现的全部 `@ID`（按出现顺序去重）。 */
export function markerReferencesInFormula(formula: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  let index = 0;
  while (index < formula.length) {
    const ch = formula[index];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      index += 1;
      while (index < formula.length) {
        const current = formula[index];
        index += 1;
        if (current === "\\" && index < formula.length) {
          index += 1;
          continue;
        }
        if (current === quote) break;
      }
      continue;
    }
    if (ch === MARKER_REF_PREFIX) {
      let end = index + 1;
      while (end < formula.length && /[A-Za-z0-9_]/.test(formula[end])) end += 1;
      const id = formula.slice(index + 1, end);
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
      index = end;
      continue;
    }
    index += 1;
  }
  return ids;
}

/**
 * 把公式里的函数名统一成大写（`sum("粮食")` → `SUM("粮食")`）。
 * 字符串字面量、@ID 引用、普通名称/数据名保持原样，避免改写用户数据。
 */
export function normalizeFormulaFunctionCase(formula: string): string {
  let result = "";
  let index = 0;
  while (index < formula.length) {
    const ch = formula[index];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      result += ch;
      index += 1;
      while (index < formula.length) {
        const current = formula[index];
        result += current;
        index += 1;
        if (current === "\\" && index < formula.length) {
          result += formula[index];
          index += 1;
          continue;
        }
        if (current === quote) break;
      }
      continue;
    }
    if (ch === MARKER_REF_PREFIX) {
      let end = index + 1;
      while (end < formula.length && /[A-Za-z0-9_]/.test(formula[end])) end += 1;
      result += formula.slice(index, end);
      index = end;
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      let end = index + 1;
      while (end < formula.length && /[A-Za-z0-9_\u0080-\uffff]/.test(formula[end])) {
        end += 1;
      }
      const name = formula.slice(index, end);
      let look = end;
      while (look < formula.length && /\s/.test(formula[look])) look += 1;
      result += formula[look] === "(" ? name.toUpperCase() : name;
      index = end;
      continue;
    }
    result += ch;
    index += 1;
  }
  return result;
}

/** 入口给界面用：这个错误对象对应什么中文说明。 */
export function markerErrorMessage(error: FormulaErrorInfo | undefined): string {
  return error ? `${error.code} ${error.message}` : "";
}
