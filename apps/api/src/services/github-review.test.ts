import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReviewGitHubClient, GitHubReviewError, latestApplication } from './github-review.js';

afterEach(() => vi.useRealTimers());

const API = 'https://api.github.com';
const labelEvent = (id: number, event: string, name = 'helm:review', actor = 'writer') => ({
  id,
  event,
  actor: { login: actor },
  created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString(),
  label: { name },
});

function client(routes: Record<string, { body: unknown; next?: string; status?: number }>) {
  const urls: string[] = [];
  const fetchFn = vi.fn(async (url: string | URL | Request) => {
    const path = String(url);
    urls.push(path);
    const route = routes[path.replace(API, '')];
    if (!route) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: route.next ? { link: `<${route.next}>; rel="next", <${API}/x>; rel="last"` } : {},
    });
  });
  return {
    github: createReviewGitHubClient(() => 'token', fetchFn as unknown as typeof fetch),
    urls,
    fetchFn,
  };
}

const EVENTS = '/repos/o/r/issues/7/events?per_page=100';

describe('label events', () => {
  it('follows the pages to the newest application', async () => {
    const { github } = client({
      [EVENTS]: {
        body: [
          labelEvent(1, 'labeled'),
          labelEvent(2, 'labeled', 'other'),
          { id: 3, event: 'closed' },
        ],
        next: `${API}/repositories/1/issues/7/events?page=2`,
      },
      '/repositories/1/issues/7/events?page=2': {
        body: [labelEvent(4, 'unlabeled'), labelEvent(5, 'labeled', 'helm:review', 'second')],
      },
    });
    expect(await github.latestLabelApplication('o', 'r', 7, 'helm:review')).toEqual({
      eventId: 5,
      actor: 'second',
      createdAt: '2026-01-01T00:00:05.000Z',
      removed: false,
    });
  });

  it('says when a removal came after it', () => {
    const at = (eventId: number, action: 'labeled' | 'unlabeled') => ({
      eventId,
      action,
      actor: 'x',
      createdAt: new Date(eventId * 1000).toISOString(),
    });
    expect(latestApplication([at(2, 'unlabeled'), at(1, 'labeled')])).toMatchObject({
      eventId: 1,
      removed: true,
    });
    expect(latestApplication([])).toBeNull();
  });

  it('throws when ids and times disagree on the order', () => {
    const event = { action: 'labeled' as const, actor: 'x' };
    expect(() =>
      latestApplication([
        { ...event, eventId: 1, createdAt: '2026-01-02T00:00:00Z' },
        { ...event, eventId: 2, createdAt: '2026-01-01T00:00:00Z' },
      ]),
    ).toThrow(GitHubReviewError);
  });

  it('never follows a link to another host', async () => {
    const { github, urls } = client({
      [EVENTS]: { body: [], next: 'https://api.github.com.evil.io/x' },
    });
    await expect(github.listLabelEvents('o', 'r', 7, 'helm:review')).rejects.toThrow(
      GitHubReviewError,
    );
    expect(urls).toHaveLength(1);
  });

  it('throws instead of cutting an endless list or accepting a broken event', async () => {
    const endless = client({ [EVENTS]: { body: [], next: `${API}${EVENTS}` } });
    await expect(endless.github.listLabelEvents('o', 'r', 7, 'helm:review')).rejects.toThrow(
      'too long',
    );
    const broken = client({
      [EVENTS]: { body: [{ event: 'labeled', label: { name: 'helm:review' } }] },
    });
    await expect(broken.github.listLabelEvents('o', 'r', 7, 'helm:review')).rejects.toThrow(
      'incomplete',
    );
    const failed = client({ [EVENTS]: { body: {}, status: 500 } });
    await expect(failed.github.listLabelEvents('o', 'r', 7, 'helm:review')).rejects.toThrow(
      GitHubReviewError,
    );
  });
});

describe('getPermission', () => {
  const path = (login: string) => `/repos/o/r/collaborators/${login}/permission`;

  it('reads the permission on the given repo and escapes the login', async () => {
    const { github, urls } = client({ [path('a%2Fb')]: { body: { permission: 'write' } } });
    expect(await github.getPermission('o', 'r', 'a/b')).toBe('write');
    expect(urls).toEqual([`${API}${path('a%2Fb')}`]);
  });

  it('throws a typed error when it cannot be read', async () => {
    const { github } = client({});
    await expect(github.getPermission('o', 'r', 'x')).rejects.toThrow(GitHubReviewError);
  });

  it('is bounded when GitHub never answers', async () => {
    vi.useFakeTimers();
    const github = createReviewGitHubClient(
      () => 'token',
      (() => new Promise(() => {})) as unknown as typeof fetch,
    );
    const result = expect(github.getPermission('o', 'r', 'x')).rejects.toThrow(GitHubReviewError);
    await vi.advanceTimersByTimeAsync(11_000);
    await result;
  });
});

describe('getPullRequestState', () => {
  const raw = {
    state: 'open',
    title: 'T',
    body: null,
    html_url: 'https://github.com/o/r/pull/7',
    head: { ref: 'fix/x', sha: 'a', repo: { full_name: 'o/r' } },
    base: { ref: 'main', sha: 'b', repo: { full_name: 'o/r' } },
    labels: [{ name: 'helm:review' }],
    updated_at: '2026-01-01T00:00:00Z',
  };

  it('returns head, base and labels; a deleted head repo is null', async () => {
    const { github } = client({
      '/repos/o/r/pulls/7': { body: { ...raw, head: { ...raw.head, repo: null } } },
    });
    expect(await github.getPullRequestState('o', 'r', 7)).toMatchObject({
      open: true,
      body: '',
      headRef: 'fix/x',
      headRepo: null,
      baseRef: 'main',
      baseSha: 'b',
      labels: ['helm:review'],
    });
  });

  it('throws on incomplete data and reports a missing PR', async () => {
    const { github } = client({ '/repos/o/r/pulls/7': { body: { ...raw, base: {} } } });
    await expect(github.getPullRequestState('o', 'r', 7)).rejects.toThrow('incomplete');
    await expect(github.getPullRequestState('o', 'r', 8)).rejects.toMatchObject({ status: 404 });
  });
});
