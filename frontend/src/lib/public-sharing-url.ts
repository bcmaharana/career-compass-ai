/**
 * Builds the pretty public-sharing URL for a Showcase Page or Article.
 *
 * The `:handle`/`:roleTag` path segments are purely cosmetic — the
 * backend's anonymous endpoints (`GET /api/v1/public/showcase-pages/{key}`
 * / `GET /api/v1/public/articles/{key}`) only ever look at the trailing
 * `:key` segment (see PublicShowcaseService's own docstring: "the
 * pretty URL and the API are decoupled"). `handle`/`roleTag` fall back
 * to a plain placeholder when not yet known (e.g. the viewer's handle
 * hasn't loaded yet) — the link still resolves correctly either way,
 * it just won't look as polished until the real values are available.
 */
const PUBLIC_APP_BASE_URL = import.meta.env.PROD
  ? "https://career.simpleleanagile.com"
  : (import.meta.env.VITE_PUBLIC_APP_BASE_URL?.replace(/\/+$/, "") || window.location.origin);

export function publicShowcasePageUrl(
  handle: string | null | undefined,
  roleTag: string,
  shareKey: string,
): string {
  return `${PUBLIC_APP_BASE_URL}/${handle || "me"}/${roleTag}/${shareKey}`;
}

export function publicArticleUrl(handle: string | null | undefined, shareKey: string): string {
  return `${PUBLIC_APP_BASE_URL}/${handle || "me"}/article/${shareKey}`;
}

export function publicCertificateUrl(shareKey: string): string {
  return `${PUBLIC_APP_BASE_URL}/certificate/${shareKey}`;
}

export function publicProfileSkillUrl(shareKey: string): string {
  return `${PUBLIC_APP_BASE_URL}/skill/${shareKey}`;
}
