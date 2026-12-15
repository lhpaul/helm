/**
 * GitHub calls behind the server-owned approval marker (#175): commit status,
 * label, marker comments and the two PR reads the gate needs.
 */
export type CommitStatusState = 'pending' | 'success' | 'failure';

export type ReviewGitHubClient = {
  setCommitStatus(input: {
    owner: string;
    repo: string;
    sha: string;
    state: CommitStatusState;
    description: string;
  }): Promise<void>;
  addLabel(owner: string, repo: string, prNumber: number, label: string): Promise<void>;
  /** Removing a label that is not there is a success. */
  removeLabel(owner: string, repo: string, prNumber: number, label: string): Promise<void>;
  /** The token's own login. */
  helmLogin(): Promise<string>;
  /**
   * Creates or updates the comment carrying `marker` that Helm itself wrote.
   * `render` gets the current body (or null) and returns the new one, or null
   * to leave things as they are. Returns the comment id, if any.
   */
  upsertMarkerComment(input: {
    owner: string;
    repo: string;
    prNumber: number;
    marker: string;
    render: (current: string | null) => string | null;
  }): Promise<number | null>;
  getPullRequestHead(owner: string, repo: string, prNumber: number): Promise<string>;
  findOpenPullRequest(
    owner: string,
    repo: string,
    branch: string,
  ): Promise<{ prNumber: number; headSha: string } | null>;
};

export const HELM_STATUS_CONTEXT = 'helm/review';
export const READY_LABEL = 'ready-for-human-review';

const GITHUB_API_TIMEOUT_MS = 10_000;
const MAX_COMMENT_PAGES = 30;

export class GitHubReviewError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GitHubReviewError';
  }
}

export function createReviewGitHubClient(
  readToken: () => string | undefined,
  fetchFn: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
): ReviewGitHubClient {
  let cachedLogin: { token: string; login: string } | null = null;

  async function request(
    method: string,
    path: string,
    body?: unknown,
    allowStatus: readonly number[] = [],
  ): Promise<{ status: number; data: unknown }> {
    const token = readToken();
    if (!token) throw new GitHubReviewError('GitHub token is not configured');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GITHUB_API_TIMEOUT_MS);
    try {
      const res = await fetchFn(`https://api.github.com${path}`, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'user-agent': 'helm-api',
          'x-github-api-version': '2022-11-28',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      if (!res.ok) {
        if (allowStatus.includes(res.status)) return { status: res.status, data: null };
        throw new GitHubReviewError(
          `GitHub ${method} failed with status ${res.status}`,
          res.status,
        );
      }
      const text = res.status === 204 ? '' : await res.text();
      return { status: res.status, data: text ? (JSON.parse(text) as unknown) : null };
    } catch (err) {
      if (err instanceof GitHubReviewError) throw err;
      throw new GitHubReviewError(
        err instanceof Error && err.name === 'AbortError'
          ? `GitHub ${method} timed out`
          : `GitHub ${method} failed`,
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  const client: ReviewGitHubClient = {
    async setCommitStatus({ owner, repo, sha, state, description }) {
      // No target_url on purpose: no instance host leaks onto public repos.
      await request('POST', `/repos/${owner}/${repo}/statuses/${sha}`, {
        state,
        description: description.slice(0, 140),
        context: HELM_STATUS_CONTEXT,
      });
    },

    async addLabel(owner, repo, prNumber, label) {
      await request('POST', `/repos/${owner}/${repo}/issues/${prNumber}/labels`, {
        labels: [label],
      });
    },

    async removeLabel(owner, repo, prNumber, label) {
      await request(
        'DELETE',
        `/repos/${owner}/${repo}/issues/${prNumber}/labels/${encodeURIComponent(label)}`,
        undefined,
        [404],
      );
    },

    async helmLogin() {
      const token = readToken();
      if (!token) throw new GitHubReviewError('GitHub token is not configured');
      if (cachedLogin?.token === token) return cachedLogin.login;
      const { data } = await request('GET', '/user');
      const login = (data as { login?: string } | null)?.login?.trim();
      if (!login) throw new GitHubReviewError('GitHub identity is unavailable');
      cachedLogin = { token, login };
      return login;
    },

    async upsertMarkerComment({ owner, repo, prNumber, marker, render }) {
      // Ownership first: the marker is public, anyone can paste it (#93).
      const own = (await client.helmLogin()).toLowerCase();
      let existing: { id: number; body: string } | null = null;
      for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
        const { data } = await request(
          'GET',
          `/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
        );
        const comments = Array.isArray(data)
          ? (data as Array<{ id: number; body?: string | null; user?: { login?: string } | null }>)
          : [];
        for (const comment of comments) {
          if (comment.body?.includes(marker) && comment.user?.login?.toLowerCase() === own) {
            existing = { id: comment.id, body: comment.body };
          }
        }
        if (comments.length < 100) break;
      }

      const next = render(existing?.body ?? null);
      if (next === null || next === existing?.body) return existing?.id ?? null;
      if (existing) {
        await request('PATCH', `/repos/${owner}/${repo}/issues/comments/${existing.id}`, {
          body: next,
        });
        return existing.id;
      }
      const { data } = await request(
        'POST',
        `/repos/${owner}/${repo}/issues/${prNumber}/comments`,
        {
          body: next,
        },
      );
      return (data as { id?: number } | null)?.id ?? null;
    },

    async getPullRequestHead(owner, repo, prNumber) {
      const { data } = await request('GET', `/repos/${owner}/${repo}/pulls/${prNumber}`);
      const sha = (data as { head?: { sha?: string } } | null)?.head?.sha;
      if (!sha) throw new GitHubReviewError('Pull request head is unavailable');
      return sha;
    },

    async findOpenPullRequest(owner, repo, branch) {
      const head = encodeURIComponent(`${owner}:${branch}`);
      const { data } = await request(
        'GET',
        `/repos/${owner}/${repo}/pulls?state=open&head=${head}&per_page=1`,
      );
      const pr = Array.isArray(data)
        ? (data[0] as { number?: number; head?: { sha?: string } } | undefined)
        : undefined;
      if (!pr) return null;
      if (!pr.number || !pr.head?.sha) {
        throw new GitHubReviewError('Pull request metadata is incomplete');
      }
      return { prNumber: pr.number, headSha: pr.head.sha };
    },
  };

  return client;
}
