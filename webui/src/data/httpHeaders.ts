/**
 * GitHub wants a different media type depending on which endpoint is asked.
 *
 * This is not cosmetic: `/repos/{o}/{r}/actions/artifacts/{id}/zip` answers
 * **415 Unsupported Media Type** to `Accept: application/octet-stream`, and the
 * release-asset endpoint answers 200 with the asset's metadata JSON (a couple of
 * KB, which looks like a truncated download) when the Accept is missing. The two
 * download paths - shell curl and WebView fetch - disagreed about this once
 * already, so the rule lives here and both of them read it.
 */
export const GITHUB_API = "api.github.com";

/** The exact media type the endpoint behind `url` accepts, or null if it is not GitHub's API. */
export function githubAcceptFor(url: string): string | null {
  if (!url.includes(GITHUB_API)) return null;
  // The redirect endpoint: json in, 302 out.
  if (url.includes("/actions/artifacts/")) return "application/vnd.github+json";
  // Asset endpoints: octet-stream turns the API URL into the file itself.
  if (url.includes("/releases/assets/")) return "application/octet-stream";
  return "application/vnd.github+json";
}

/** True when the URL is GitHub's API rather than a plain download or CDN link. */
export function isGithubApiUrl(url: string): boolean {
  return url.includes(GITHUB_API);
}
