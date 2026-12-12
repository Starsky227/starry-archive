/**
 * 版本号比较：只比较主.次.修订三段数字，忽略前缀 `v` 和预发布/构建后缀。
 * 用于「检查更新」：线上 release 的 tag（如 `v0.3.0`）与当前版本比较。
 */

function parseVersion(raw: string): [number, number, number] {
  const core = raw.trim().replace(/^v/i, "").split(/[-+]/)[0];
  const parts = core.split(".");
  const numberAt = (index: number): number => {
    const value = Number.parseInt(parts[index] ?? "0", 10);
    return Number.isFinite(value) && value >= 0 ? value : 0;
  };
  return [numberAt(0), numberAt(1), numberAt(2)];
}

/** a > b 返回正数，a < b 返回负数，相等返回 0。 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}
