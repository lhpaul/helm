import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ world: null as unknown }));
vi.mock('../services/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/index.js')>();
  const world = () => state.world as ReviewWorld;
  return {
    ...real,
    getItemStore: vi.fn(async () => world().itemStore),
    getJobStore: vi.fn(async () => world().jobStore),
    getProductRegistry: vi.fn(async () => world().products),
    getProductConfig: vi.fn(async () => world().products[0]),
  };
});

import { app } from '../app.js';
import { scheduleItemDispatch } from '../services/dispatch-scheduler.js';
import { GitHubReviewError } from '../services/github-review.js';
import { installReviewItemService } from '../services/review-items.js';
import { withOperatorToken } from '../test-support/operator-token.js';
import {
  createReviewWorld,
  EXTERNAL_ID,
  sha,
  type ReviewWorld,
} from '../test-support/review-item-harness.js';

const authed = withOperatorToken(app);
const PR_URL = 'https://github.com/acme/tools/pull/7';
let world: ReviewWorld;

beforeEach(async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  world = await createReviewWorld();
  state.world = world;
});

afterEach(async () => {
  await world.cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const send = (path: string, body: unknown, method = 'POST') =>
  authed.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const request = (body: unknown = { prUrl: PR_URL }) => send('/api/reviews', body);
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

describe('POST /api/reviews', () => {
  it('requires the operator token', async () => {
    const res = await app.request('/api/reviews', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prUrl: PR_URL }),
    });
    expect(res.status).toBe(401);
    expect(world.github.base.calls).toEqual([]);
  });

  it('adds the label, queues a pass and returns the item with its head', async () => {
    const res = await request();
    expect(res.status).toBe(202);
    expect(await json(res)).toMatchObject({
      item: { externalId: EXTERNAL_ID, review: { grant: { source: 'operator' } } },
      queuedHead: sha('a'),
    });
    expect(world.github.pull.labels).toEqual(['helm:review']);
    await world.idle();
    expect(world.passes).toHaveLength(1);
  });

  it.each([
    [{}],
    [{ prUrl: 7 }],
    [{ prUrl: PR_URL, extra: true }],
    [{ prUrl: `${PR_URL}/files` }],
    [null],
  ])('answers 400 to %j', async (body) => {
    expect((await request(body)).status).toBe(400);
    expect(world.github.base.calls).toEqual([]);
  });

  it.each([
    [{ headRepo: 'x/tools' }, 422, 'fork_head'],
    [{ headRef: 'helm/impl/issue_1' }, 422, 'helm_branch'],
    [{ headRef: 'release/1' }, 422, 'release_branch'],
    [{ open: false }, 409, 'pull_request_closed'],
  ])('refuses %j and creates nothing', async (change, status, reason) => {
    Object.assign(world.github.pull, change);
    const res = await request();
    expect(res.status).toBe(status);
    expect(await json(res)).toMatchObject({ reason });
    expect(await world.item()).toBeNull();
    expect(world.github.pull.labels).toEqual([]);
    expect(world.github.base.calls).toEqual([]);
  });

  it('refuses an unregistered repo', async () => {
    const res = await request({ prUrl: 'https://github.com/acme/unknown/pull/7' });
    expect(res.status).toBe(422);
    expect(await json(res)).toMatchObject({ reason: 'repository_not_registered' });
  });

  it('answers 404 for a missing PR, 502 for an unreadable one and 409 for a race', async () => {
    const read = vi.spyOn(world.github.client, 'getPullRequestState');
    read.mockRejectedValueOnce(new GitHubReviewError('missing', 404));
    expect((await request()).status).toBe(404);
    read.mockRejectedValueOnce(new Error('down'));
    expect((await request()).status).toBe(502);
    world.github.afterHelmLabels = () => {
      world.github.removeLabel('x');
      world.github.addLabel('x');
    };
    expect((await request()).status).toBe(409);
    expect(await world.item()).toBeNull();
  });

  it('answers 503 when reviews are not wired', async () => {
    installReviewItemService(null);
    expect((await request()).status).toBe(503);
  });
});

describe('with a review item', () => {
  beforeEach(async () => {
    await request();
    await world.idle();
    await world.itemStore.create({ externalId: 'issue_1', productSlug: 'p', triggeredBy: 'test' });
  });

  it('lists reviews with their link, reviewed SHA, outcome and usage', async () => {
    const res = await authed.request('/api/products/p/reviews');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      expect.objectContaining({
        externalId: EXTERNAL_ID,
        prUrl: PR_URL,
        status: 'active',
        lastReviewedSha: sha('a'),
        outcome: 'clean',
        queuedHead: null,
        runningHead: null,
        usage: expect.objectContaining({
          scope: { productSlug: 'p', externalId: EXTERNAL_ID, from: null, to: null },
        }),
      }),
    ]);
    expect((await authed.request('/api/products/none/reviews')).status).toBe(404);
    expect((await authed.request('/api/products/NO_/reviews')).status).toBe(400);
    expect((await app.request('/api/products/p/reviews')).status).toBe(401);
  });

  it('keeps it out of the item lists unless asked', async () => {
    const ids = async (path: string) =>
      ((await (await authed.request(path)).json()) as Array<{ externalId: string }>)
        .map((item) => item.externalId)
        .sort();
    expect(await ids('/api/products/p/items')).toEqual(['issue_1']);
    expect(await ids('/api/items')).toEqual(['issue_1']);
    expect(await ids('/api/products/p/items?kind=all')).toEqual(['issue_1', EXTERNAL_ID]);
    expect((await authed.request('/api/products/p/items?kind=x')).status).toBe(400);
  });

  it('refuses every workflow operation with 409', async () => {
    const before = await world.item();
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    const item = `/api/items/${EXTERNAL_ID}`;
    const responses = await Promise.all([
      send(`${item}/transitions`, { toStage: 'merged', triggeredBy: 'human:x' }),
      send(`${item}/rollback`, {
        fromStage: 'in-development',
        toStage: 'plan-ready',
        reason: 'test',
      }),
      send(`${item}/release`, {}),
      send(`${item}/merge-reconciliation`, {
        repository: { owner: 'acme', repo: 'main-app' },
        pullRequestNumber: 7,
      }),
      send(`/api/products/p/items/${EXTERNAL_ID}/dispatch`, {}),
    ]);
    const bodies = await Promise.all(responses.map((res) => res.text()));
    expect(
      responses.map((res, i) => `${res.status} ${bodies[i]!.includes('review item')}`),
    ).toEqual(Array(5).fill('409 true'));
    expect(await world.item()).toEqual(before);
    expect(world.passes).toHaveLength(1);
  });

  it('is never dispatched as a tracked item', async () => {
    expect(
      await scheduleItemDispatch({
        productSlug: 'p',
        externalId: EXTERNAL_ID,
        specialistId: 'reviewer-fanout',
        triggeredBy: 'test',
      }),
    ).toMatchObject({ scheduled: false, reason: expect.stringContaining('Review items') });
  });
});
