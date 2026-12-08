import "server-only";
import type { RepoMeta, RawFile, GithubErrorCode } from "@/types";
import { detectLanguage } from "./utils";

// ─── Error ────────────────────────────────────────────────────────────────────

export class GithubError extends Error {
  constructor(
    message: string,
    public code: GithubErrorCode,
    public retryAfter?: number
  ) {
    super(message);
    this.name = "GithubError";
  }
}

// ─── Internals ────────────────────────────────────────────────────────────────

const BASE = "https://api.github.com";

function getTokens(): string[] {
  return [
    process.env.GITHUB_TOKEN,
    process.env.GITHUB_TOKEN_2,
  ].filter((t): t is string => typeof t === "string" && t.length > 0);
}

// GitHub also answers 403 when an org's token policy blocks a token, so a 403
// only counts as a rate limit when the quota headers say so.
function isRateLimited(res: Response): boolean {
  return (
    res.status === 429 ||
    res.headers.get("x-ratelimit-remaining") === "0" ||
    res.headers.has("retry-after")
  );
}

function retryAfterSeconds(res: Response): number {
  const retry = res.headers.get("retry-after");
  if (retry) return Number(retry) || 60;
  const reset = res.headers.get("x-ratelimit-reset");
  return reset ? Math.max(0, Number(reset) - Math.floor(Date.now() / 1000)) : 60;
}

async function ghFetch(url: string): Promise<Response> {
  // Each token in order, then unauthenticated as a last resort: public repos
  // stay readable when an org forbids our tokens.
  const attempts: (string | undefined)[] = [...getTokens(), undefined];
  let lastError: GithubError | null = null;

  for (const token of attempts) {
    const headers: HeadersInit = token
      ? { Authorization: `Bearer ${token}`, "User-Agent": "graphhub" }
      : { "User-Agent": "graphhub" };

    let res: Response;
    try {
      res = await fetch(url, { headers, next: { revalidate: 0 } });
    } catch {
      throw new GithubError("GitHub unreachable", "unreachable");
    }

    if (res.status === 404) throw new GithubError("Not found", "not_found");

    if (res.status === 401 || res.status === 403 || res.status === 429) {
      lastError = isRateLimited(res)
        ? new GithubError("Rate limited", "rate_limited", retryAfterSeconds(res))
        : new GithubError(`GitHub denied access (${res.status})`, "forbidden");
      continue;
    }

    if (!res.ok) throw new GithubError(`GitHub error ${res.status}`, "unknown");

    return res;
  }

  throw lastError ?? new GithubError("No tokens available", "unknown");
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function getLatestSHA(owner: string, repo: string): Promise<string> {
  const res = await ghFetch(`${BASE}/repos/${owner}/${repo}/commits/HEAD`);
  const data = await res.json();
  const sha = typeof data?.sha === "string" ? data.sha : null;
  if (!sha) throw new GithubError("Could not resolve HEAD sha", "unknown");
  return sha;
}

export async function getRepoMeta(owner: string, repo: string): Promise<RepoMeta> {
  const [metaRes, shaRes] = await Promise.all([
    ghFetch(`${BASE}/repos/${owner}/${repo}`),
    ghFetch(`${BASE}/repos/${owner}/${repo}/commits/HEAD`),
  ]);
  const [meta, commit] = await Promise.all([metaRes.json(), shaRes.json()]);
  const sha = typeof commit?.sha === "string" ? commit.sha : null;
  if (!sha) throw new GithubError("Could not resolve HEAD sha", "unknown");
  return {
    sha,
    defaultBranch: meta.default_branch as string,
    stars: meta.stargazers_count as number,
    language: meta.language as string | null,
  };
}

export async function getFileTree(
  owner: string,
  repo: string,
  sha: string
): Promise<{ path: string; size: number }[]> {
  const res = await ghFetch(
    `${BASE}/repos/${owner}/${repo}/git/trees/${sha}?recursive=1`
  );
  const data = await res.json();
  if (!Array.isArray(data?.tree)) {
    // truncated flag means tree exceeded GitHub's 100k-entry limit — partial result
    if (data?.truncated) {
      console.warn(`[graphhub] tree truncated for ${owner}/${repo}`);
    } else {
      throw new GithubError("Unexpected tree response from GitHub", "unknown");
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((data.tree ?? []) as any[])
    .filter((item) => item?.type === "blob")
    .map((item) => ({ path: item.path as string, size: (item.size ?? 0) as number }));
}

// ─── GraphQL file fetching ────────────────────────────────────────────────────
// Uses the GraphQL API which has a separate 5000-point/hr quota from REST.
// Batches all files into a single query using field aliases — far more efficient
// than one REST request per file.

const GRAPHQL_URL = "https://api.github.com/graphql";
const GRAPHQL_BATCH = 80; // aliases per query, well within GitHub's complexity limit

async function ghGraphQL(query: string): Promise<unknown> {
  // GraphQL has no unauthenticated access, so callers fall back to raw
  // content when every token is rate limited or forbidden.
  const tokens = getTokens();
  let lastError: GithubError = new GithubError("No tokens available", "forbidden");

  for (const token of tokens) {
    const headers: HeadersInit = {
      "Content-Type": "application/json",
      "User-Agent": "graphhub",
      Authorization: `Bearer ${token}`,
    };

    let res: Response;
    try {
      res = await fetch(GRAPHQL_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({ query }),
        next: { revalidate: 0 },
      });
    } catch {
      throw new GithubError("GitHub unreachable", "unreachable");
    }

    if (res.status === 401 || res.status === 403 || res.status === 429) {
      lastError = isRateLimited(res)
        ? new GithubError("Rate limited", "rate_limited", retryAfterSeconds(res))
        : new GithubError(`GitHub denied access (${res.status})`, "forbidden");
      continue;
    }

    if (!res.ok) throw new GithubError(`GitHub GraphQL error ${res.status}`, "unknown");

    const json = await res.json() as { data?: unknown; errors?: { type?: string; message: string }[] };

    if (json.errors?.length) {
      const first = json.errors[0];
      if (first.type === "RATE_LIMITED") {
        lastError = new GithubError("Rate limited", "rate_limited");
        continue;
      }
      if (first.type === "FORBIDDEN") {
        lastError = new GithubError(first.message, "forbidden");
        continue;
      }
      throw new GithubError(first.message, "unknown");
    }

    return json.data;
  }

  throw lastError;
}

const RAW_CONCURRENCY = 20;

// raw.githubusercontent.com is not counted against the API quota and needs no
// token, so it covers public repos when GraphQL is unavailable.
async function getFileContentsRaw(
  owner: string,
  repo: string,
  paths: string[],
  sha: string
): Promise<{ files: RawFile[]; failed: string[] }> {
  const files: RawFile[] = [];
  const failed: string[] = [];
  let next = 0;

  async function worker() {
    while (next < paths.length) {
      const p = paths[next++];
      const encoded = p.split("/").map(encodeURIComponent).join("/");
      try {
        const res = await fetch(
          `https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${encoded}`,
          { headers: { "User-Agent": "graphhub" }, next: { revalidate: 0 } }
        );
        const text = res.ok ? await res.text() : null;
        if (text == null || text.includes("\u0000")) failed.push(p);
        else files.push({ path: p, content: text, language: detectLanguage(p) ?? "unknown" });
      } catch {
        failed.push(p);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(RAW_CONCURRENCY, paths.length) }, worker));
  return { files, failed };
}

export async function getFileContentsBatch(
  owner: string,
  repo: string,
  paths: string[],
  sha: string
): Promise<{ files: RawFile[]; failed: string[]; rateLimited: boolean }> {
  const files: RawFile[] = [];
  const failed: string[] = [];

  for (let i = 0; i < paths.length; i += GRAPHQL_BATCH) {
    const batch = paths.slice(i, i + GRAPHQL_BATCH);

    // Build a query with one alias per file: f0, f1, ...
    const aliases = batch
      .map((p, idx) => {
        const expr = `${sha}:${p}`.replace(/\\/g, "/").replace(/"/g, '\\"');
        return `f${idx}: object(expression: "${expr}") { ... on Blob { text isBinary } }`;
      })
      .join("\n    ");

    const query = `{ repository(owner: "${owner}", name: "${repo}") { ${aliases} } }`;

    let data: Record<string, { text: string | null; isBinary: boolean } | null>;
    try {
      const result = await ghGraphQL(query) as { repository: Record<string, unknown> };
      data = result.repository as typeof data;
    } catch (err) {
      if (err instanceof GithubError && (err.code === "rate_limited" || err.code === "forbidden")) {
        const rest = paths.slice(i);
        const raw = await getFileContentsRaw(owner, repo, rest, sha);
        files.push(...raw.files);
        failed.push(...raw.failed);
        return { files, failed, rateLimited: err.code === "rate_limited" && raw.files.length === 0 };
      }
      // Non-rate-limit error — mark batch as failed and continue
      failed.push(...batch);
      continue;
    }

    batch.forEach((p, idx) => {
      const blob = data[`f${idx}`];
      if (!blob || blob.isBinary || blob.text == null) {
        failed.push(p);
      } else {
        files.push({ path: p, content: blob.text, language: detectLanguage(p) ?? "unknown" });
      }
    });
  }

  return { files, failed, rateLimited: false };
}
