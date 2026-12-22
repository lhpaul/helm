/**
 * GitHub calls behind the server-owned approval marker (#175): commit status,
 * label, marker comments and the two PR reads the gate needs. Review items
 * (#174) add the reads their grants and state rule depend on.
 */
import { withTimeout } from '../lib/with-timeout.js';
import { getRepoPermission, GitHubPrError } from './github-pr.js';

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

export type PullRequestState = {
  prNumber: number;
  open: boolean;
  title: string;
  body: string;
  htmlUrl: string;
  headRef: string;
  headSha: string;
  /** `owner/repo` of the head, or `null` when that repo is gone. */
  headRepo: string | null;
  baseRef: string;
  baseSha: string;
  baseRepo: string;
  labels: string[];
  updatedAt: string;
};

/** One `labeled` or `unlabeled` issue event. */
export type LabelEvent = {
  eventId: number;
  action: 'labeled' | 'unlabeled';
  actor: string | null;
  createdAt: string;
};

export type LabelApplication = {
  eventId: number;
  actor: string | null;
  createdAt: string;
  /** An `unlabeled` event came after it: it is not the current one. */
  removed: boolean;
};

export type ReviewItemGitHubClient = ReviewGitHubClient & {
  /** `admin`, `write`, `read` or `none`; throws when it cannot be read. */
  getPermission(owner: string, repo: string, login: string): Promise<string>;
  getPullRequestState(owner: string, repo: string, prNumber: number): Promise<PullRequestState>;
  /** Every event of one label on the PR, oldest first. */
  listLabelEvents(
    owner: string,
    repo: string,
    prNumber: number,
    label: string,
  ): Promise<LabelEvent[]>;
  latestLabelApplication(
    owner: string,
    repo: string,
    prNumber: number,
    label: string,
  ): Promise<LabelApplication | null>;
  listIssueCommentBodies(owner: string, repo: string, prNumber: number): Promise<string[]>;
};

export const HELM_STATUS_CONTEXT = 'helm/review';
export const READY_LABEL = 'ready-for-human-review';

const GITHUB_API_TIMEOUT_MS = 10_000;
const MAX_COMMENT_PAGES = 30;
/** Beyond this a list is refused, never cut: the newest entries come last. */
const MAX_LIST_PAGES = 50;
const API_ORIGIN = 'https://api.github.com';

export class GitHubReviewError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GitHubReviewError';
  }
}

/**
 * The most recent application of a label. Event ids grow with time; when they
 * disagree with the timestamps the order is not reliable, so this throws.
 */
export function latestApplication(events: readonly LabelEvent[]): LabelApplication | null {
  const ordered = [...events].sort((a, b) => a.eventId - b.eventId);
  for (let i = 1; i < ordered.length; i += 1) {
    if (Date.parse(ordered[i]!.createdAt) < Date.parse(ordered[i - 1]!.createdAt)) {
      throw new GitHubReviewError('Label events have no reliable order');
    }
  }
  const at = ordered.map((event) => event.action).lastIndexOf('labeled');
  if (at < 0) return null;
  const { eventId, actor, createdAt } = ordered[at]!;
  return { eventId, actor, createdAt, removed: at < ordered.length - 1 };
}

/** Path of the `rel="next"` page. The token never follows a link off the API. */
function nextPagePath(link: string | null): string | null {
  const next = link
    ?.split(',')
    .map((part) => /^\s*<([^>]+)>\s*;.*\brel="next"/.exec(part)?.[1])
    .find((url) => url !== undefined);
  if (!next) return null;
  if (!next.startsWith(`${API_ORIGIN}/`)) {
    throw new GitHubReviewError('Unexpected pagination link');
  }
  return next.slice(API_ORIGIN.length);
}

export function createReviewGitHubClient(
  readToken: () => string | undefined,
  fetchFn: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
): ReviewItemGitHubClient {
  let cachedLogin: { token: string; login: string } | null = null;

  async function request(
    method: string,
    path: string,
    body?: unknown,
    allowStatus: readonly number[] = [],
  ): Promise<{ status: number; data: unknown; link: string | null }> {
    const token = readToken();
    if (!token) throw new GitHubReviewError('GitHub token is not configured');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GITHUB_API_TIMEOUT_MS);
    try {
      const res = await fetchFn(`${API_ORIGIN}${path}`, {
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
        if (allowStatus.includes(res.status)) {
          return { status: res.status, data: null, link: null };
        }
        throw new GitHubReviewError(
          `GitHub ${method} failed with status ${res.status}`,
          res.status,
        );
      }
      const text = res.status === 204 ? '' : await res.text();
      return {
        status: res.status,
        data: text ? (JSON.parse(text) as unknown) : null,
        link: res.headers.get('link'),
      };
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

  async function listAll(firstPath: string): Promise<unknown[]> {
    const all: unknown[] = [];
    let path: string | null = firstPath;
    for (let page = 0; path !== null; page += 1) {
      if (page === MAX_LIST_PAGES) throw new GitHubReviewError('GitHub list is too long');
      const { data, link } = await request('GET', path);
      if (!Array.isArray(data)) throw new GitHubReviewError('Unexpected GitHub list response');
      all.push(...(data as unknown[]));
      path = nextPagePath(link);
    }
    return all;
  }

  const client: ReviewItemGitHubClient = {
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

    async getPermission(owner, repo, login) {
      const githubToken = readToken();
      if (!githubToken) throw new GitHubReviewError('GitHub token is not configured');
      try {
        return await withTimeout(
          getRepoPermission({ repo: { owner, repo }, login, githubToken, fetchFn }),
          GITHUB_API_TIMEOUT_MS,
          'permission lookup',
        );
      } catch (err) {
        throw new GitHubReviewError(
          err instanceof GitHubPrError ? err.message : 'GitHub permission lookup failed',
        );
      }
    },

    async getPullRequestState(owner, repo, prNumber) {
      const { data } = await request('GET', `/repos/${owner}/${repo}/pulls/${prNumber}`);
      const pr = data as {
        state?: string;
        title?: string;
        body?: string | null;
        html_url?: string;
        head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
        base?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
        labels?: Array<{ name?: string }>;
        updated_at?: string;
      } | null;
      const { head, base } = pr ?? {};
      if (
        !pr ||
        (pr.state !== 'open' && pr.state !== 'closed') ||
        !head?.ref ||
        !head.sha ||
        !base?.ref ||
        !base.sha ||
        !base.repo?.full_name ||
        !Array.isArray(pr.labels) ||
        !pr.updated_at
      ) {
        throw new GitHubReviewError('Pull request metadata is incomplete');
      }
      return {
        prNumber,
        open: pr.state === 'open',
        title: pr.title ?? '',
        body: pr.body ?? '',
        htmlUrl: pr.html_url ?? `https://github.com/${owner}/${repo}/pull/${prNumber}`,
        headRef: head.ref,
        headSha: head.sha,
        headRepo: head.repo?.full_name ?? null,
        baseRef: base.ref,
        baseSha: base.sha,
        baseRepo: base.repo.full_name,
        labels: pr.labels.flatMap((label) => (label.name ? [label.name] : [])),
        updatedAt: pr.updated_at,
      };
    },

    async listLabelEvents(owner, repo, prNumber, label) {
      const events = await listAll(
        `/repos/${owner}/${repo}/issues/${prNumber}/events?per_page=100`,
      );
      const wanted = label.toLowerCase();
      return events.flatMap((raw): LabelEvent[] => {
        const event = raw as {
          id?: number;
          event?: string;
          actor?: { login?: string } | null;
          created_at?: string;
          label?: { name?: string };
        };
        if (event.event !== 'labeled' && event.event !== 'unlabeled') return [];
        if (event.label?.name?.toLowerCase() !== wanted) return [];
        if (
          !Number.isSafeInteger(event.id) ||
          !event.created_at ||
          Number.isNaN(Date.parse(event.created_at))
        ) {
          throw new GitHubReviewError('Label event is incomplete');
        }
        return [
          {
            eventId: event.id!,
            action: event.event,
            actor: event.actor?.login ?? null,
            createdAt: event.created_at,
          },
        ];
      });
    },

    async latestLabelApplication(owner, repo, prNumber, label) {
      return latestApplication(await client.listLabelEvents(owner, repo, prNumber, label));
    },

    async listIssueCommentBodies(owner, repo, prNumber) {
      const comments = await listAll(
        `/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100`,
      );
      return comments.flatMap((raw) => {
        const body = (raw as { body?: string | null }).body;
        return typeof body === 'string' ? [body] : [];
      });
    },
  };

  return client;
}
