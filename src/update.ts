/**
 * 检查更新：读取 GitHub 最新 release，和应用内版本号比较。
 *
 * 仓库是公开的，所以前端可以直接 fetch GitHub API（WebView2 里 CSP 为 null）；
 * 不引入自动下载/安装，只在有新版本时打开发布页。
 */

export const APP_VERSION = "0.5.0-beta.1";
export const RELEASES_PAGE = "https://github.com/Starsky227/starry-archive/releases";

/** 某个版本对应的 GitHub release 标签页地址。 */
export function releaseTagUrl(version: string): string {
  const normalized = version.trim().replace(/^v/i, "");
  return `${RELEASES_PAGE}/tag/v${normalized}`;
}

const LATEST_RELEASE_API =
  "https://api.github.com/repos/Starsky227/starry-archive/releases/latest";

export interface LatestRelease {
  /** 如 `v0.3.0`。 */
  tag: string;
  /** release 标题（如「星空档案馆 0.3.0」）。 */
  name: string;
  /** 发布页地址。 */
  url: string;
}

/** 拉取最新 release；网络失败会抛错，HTTP/结构不对返回 null。 */
export async function fetchLatestRelease(): Promise<LatestRelease | null> {
  // 手动超时：WebView2 的默认网络超时可能让「检查中…」转很久。
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(LATEST_RELEASE_API, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return null;

    const data = (await response.json()) as Record<string, unknown>;
    const tag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
    const url = typeof data.html_url === "string" ? data.html_url.trim() : "";
    if (!tag || !url) return null;

    const name = typeof data.name === "string" ? data.name.trim() : "";
    return { tag, url, name: name || tag };
  } finally {
    window.clearTimeout(timer);
  }
}
