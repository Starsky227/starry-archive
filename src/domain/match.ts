/**
 * Word 匹配导入用的标题匹配。
 *
 * 两轮 1:1 匹配：
 *  1. 精确：NFKC + 合并空白 + 小写后完全相等；
 *  2. 相似：字符二元组 Dice 系数（包含关系直接给高分），按分数从高到低贪心。
 * 只在两边都还没被占用时连接，保证一条对一条。
 */

/** 相似匹配阈值：低于它不自动连接，交给用户手动连。 */
export const TITLE_MATCH_THRESHOLD = 0.72;

export interface TitleMatch {
  leftIndex: number;
  rightIndex: number;
  score: number;
  kind: "exact" | "similar";
}

/** 精确匹配用的归一化：全角转半角、裁首尾、合并空白、小写。 */
export function normalizeTitle(title: string): string {
  return title.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

/** 相似度用的紧凑形式：去掉空白、标点和符号，只比文字本身。 */
function compactTitle(title: string): string {
  return normalizeTitle(title).replace(/[\s\p{P}\p{S}]/gu, "");
}

function bigrams(text: string): string[] {
  const chars = Array.from(text);
  if (chars.length < 2) return chars;
  const grams: string[] = [];
  for (let index = 0; index < chars.length - 1; index += 1) {
    grams.push(chars[index] + chars[index + 1]);
  }
  return grams;
}

/** 0~1 的标题相似度。 */
export function titleSimilarity(a: string, b: string): number {
  const left = compactTitle(a);
  const right = compactTitle(b);
  if (!left || !right) return 0;
  if (left === right) return 1;

  // 包含关系（如「山铜城」与「山铜城（首都）」）视为非常相似。
  // 较短的一侧至少 3 个字才启用，避免「山铜」和「山铜城」这种泛词被误连。
  if (left.length >= 3 && right.length >= 3 && (left.includes(right) || right.includes(left))) {
    return 0.9;
  }

  const leftGrams = bigrams(left);
  const rightGrams = bigrams(right);
  if (leftGrams.length === 0 || rightGrams.length === 0) return 0;

  const counts = new Map<string, number>();
  for (const gram of leftGrams) counts.set(gram, (counts.get(gram) ?? 0) + 1);

  let overlap = 0;
  for (const gram of rightGrams) {
    const count = counts.get(gram) ?? 0;
    if (count > 0) {
      overlap += 1;
      counts.set(gram, count - 1);
    }
  }
  return (2 * overlap) / (leftGrams.length + rightGrams.length);
}

function titleAt(titles: readonly string[], index: number): string {
  return titles[index] ?? "";
}

/** 把左右两组标题按「精确 → 相似」做 1:1 自动匹配。 */
export function autoMatchTitles(
  left: readonly string[],
  right: readonly string[],
  threshold = TITLE_MATCH_THRESHOLD,
): TitleMatch[] {
  const usedLeft = new Set<number>();
  const usedRight = new Set<number>();
  const matches: TitleMatch[] = [];

  // 第一轮：精确匹配，先到先得。
  for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
    if (usedRight.has(rightIndex)) continue;
    const target = normalizeTitle(titleAt(right, rightIndex));
    if (!target) continue;

    for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
      if (usedLeft.has(leftIndex)) continue;
      if (normalizeTitle(titleAt(left, leftIndex)) !== target) continue;
      usedLeft.add(leftIndex);
      usedRight.add(rightIndex);
      matches.push({ leftIndex, rightIndex, score: 1, kind: "exact" });
      break;
    }
  }

  // 第二轮：相似匹配，分数高的先连。
  const candidates: TitleMatch[] = [];
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    if (usedLeft.has(leftIndex)) continue;
    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      if (usedRight.has(rightIndex)) continue;
      const score = titleSimilarity(titleAt(left, leftIndex), titleAt(right, rightIndex));
      if (score >= threshold) {
        candidates.push({ leftIndex, rightIndex, score, kind: "similar" });
      }
    }
  }

  candidates.sort(
    (a, b) => b.score - a.score || a.leftIndex - b.leftIndex || a.rightIndex - b.rightIndex,
  );
  for (const candidate of candidates) {
    if (usedLeft.has(candidate.leftIndex) || usedRight.has(candidate.rightIndex)) continue;
    usedLeft.add(candidate.leftIndex);
    usedRight.add(candidate.rightIndex);
    matches.push(candidate);
  }

  return matches;
}
