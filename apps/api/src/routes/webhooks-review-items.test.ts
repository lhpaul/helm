/** `POST /api/webhooks/github` for review items (#174): real parser and stores. */
import { createHmac, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseGitHubWebhook } from '@helm/adapters';

const state = vi.hoisted(() => ({ world: null as unknown }));
const { getTracker } = vi.hoisted(() => ({ getTracker: vi.fn() }));
vi.mock('../services/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/index.js')>();
  const world = () => state.world as ReviewWorld;
  return {
    ...real,
    getGitHubAdapter: vi.fn(async () => ({ parseWebhook: parseGitHubWebhook })),
    getIssueTrackerAdapter: getTracker,
    getItemStore: vi.fn(async () => world().itemStore),
    getJobStore: vi.fn(async () => world().jobStore),
    getProductRegistry: vi.fn(async () => world().products),
    getProductConfig: vi.fn(async () => world().products[0]),
  };
});

import { app } from '../app.js';
import {
  createReviewWorld,
  EXTERNAL_ID,
  passResult,
  sha,
  type ReviewWorld,
} from '../test-support/review-item-harness.js';

const SECRET = 'test-webhook-secret';
let world: ReviewWorld;

beforeEach(async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('GITHUB_WEBHOOK_SECRET', SECRET);
  vi.stubEnv('GITHUB_TOKEN', 'test-token');
  // No network: the tracked comment path would call GitHub through `fetch`.
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no network')));
  getTracker.mockReset();
  world = await createReviewWorld();
  state.world = world;
});

afterEach(async () => {
  await world.cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const repository = { name: 'tools', owner: { login: 'acme' } };

function deliver(event: string, payload: unknown, deliveryId: string = randomUUID()) {
  const body = JSON.stringify(payload);
  return app.request('/api/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': deliveryId,
      'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
    },
    body,
  });
}

function pullEvent(action: string, extra: Record<string, unknown> = {}, deliveryId?: string) {
  const { pull } = world.github;
  return deliver(
    'pull_request',
    {
      action,
      repository,
      sender: { login: 'writer' },
      pull_request: {
        id: 1,
        number: 7,
        merged: false,
        head: { ref: pull.headRef, sha: pull.headSha, repo: repository },
        base: { ref: pull.baseRef },
        updated_at: world.github.announcedAt(action),
      },
      ...extra,
    },
    deliveryId,
  );
}

const label = (name = 'helm:review') => ({ label: { name } });

const comment = (body: string, login = 'writer') =>
  deliver('issue_comment', {
    action: 'created',
    repository,
    issue: { number: 7, pull_request: { url: 'https://api.github.com/pr' } },
    comment: { body, user: { login } },
    sender: { login },
  });

async function reviewed() {
  world.github.addLabel('writer');
  expect((await pullEvent('labeled', label())).status).toBe(200);
  await world.idle();
  expect(world.passes).toHaveLength(1);
}

describe('label events', () => {
  it('reviews an eligible PR once per delivery, with no tracker call', async () => {
    world.github.addLabel('writer');
    await pullEvent('labeled', label(), 'same');
    await world.idle();
    await pullEvent('labeled', label(), 'same');
    await world.idle();
    expect(world.passes).toHaveLength(1);
    expect((await world.item())!.review.handledDeliveries).toEqual(['same']);
    expect(getTracker).not.toHaveBeenCalled();
  });

  it('ignores other labels', async () => {
    world.github.addLabel('writer');
    await pullEvent('labeled', label('bug'));
    await pullEvent('unlabeled', label('bug'));
    await world.idle();
    expect(await world.item()).toBeNull();
    expect(world.passes).toHaveLength(0);
  });

  it('answers 503 while GitHub cannot be read, and the redelivery is processed', async () => {
    world.github.addLabel('writer');
    world.github.failing.add('events');
    expect((await pullEvent('labeled', label(), 'retry')).status).toBe(503);
    world.github.failing.clear();
    expect((await pullEvent('labeled', label(), 'retry')).status).toBe(200);
    await world.idle();
    expect(world.passes).toHaveLength(1);
  });

  it('refuses a fork with a comment', async () => {
    world.github.pull.headRepo = 'someone/tools';
    world.github.addLabel('writer');
    expect((await pullEvent('labeled', label())).status).toBe(200);
    expect(world.github.refusals()).toHaveLength(1);
    expect(world.passes).toHaveLength(0);
  });
});

describe('events on a PR with a review item', () => {
  it('synchronize queues a pass for the new head', async () => {
    await reviewed();
    world.github.push(sha('b'));
    await pullEvent('synchronize', { before: sha('a'), after: sha('b') });
    await world.idle();
    expect(world.passes.map((pass) => pass.pr.headSha)).toEqual([sha('a'), sha('b')]);
    expect(world.github.ready()).toBe(true);
  });

  it('a push GitHub does not show yet is retried, with the approval taken back', async () => {
    await reviewed();
    expect(world.github.ready()).toBe(true);
    const payload = {
      before: sha('a'),
      after: sha('b'),
      pull_request: {
        id: 1,
        number: 7,
        merged: false,
        head: { ref: 'fix/parser', sha: sha('b'), repo: repository },
      },
    };
    expect((await pullEvent('synchronize', payload, 'push')).status).toBe(503);
    await world.idle();
    expect(world.github.ready()).toBe(false);
    expect((await world.item())!.review.handledDeliveries).not.toContain('push');

    world.github.push(sha('b'));
    expect((await pullEvent('synchronize', payload, 'push')).status).toBe(200);
    await world.idle();
    expect(world.passes.map((pass) => pass.pr.headSha)).toEqual([sha('a'), sha('b')]);
    expect(world.github.ready()).toBe(true);
  });

  it('a new base GitHub does not show yet is retried', async () => {
    await reviewed();
    const { pull } = world.github;
    const payload = {
      changes: { base: { ref: { from: 'main' } } },
      pull_request: {
        id: 1,
        number: 7,
        merged: false,
        head: { ref: pull.headRef, sha: pull.headSha, repo: repository },
        base: { ref: 'develop' },
        updated_at: pull.updatedAt,
      },
    };
    expect((await pullEvent('edited', payload, 'base')).status).toBe(503);
    await world.idle();
    expect(world.github.ready()).toBe(false);
    Object.assign(pull, { baseRef: 'develop', baseSha: sha('1') });
    expect((await pullEvent('edited', payload, 'base')).status).toBe(200);
    await world.idle();
    expect(world.passes.map((pass) => pass.pr.baseRef)).toEqual(['main', 'develop']);
  });

  it.each(['unlabeled', 'closed'])(
    '%s takes the approval back even if GitHub lags',
    async (action) => {
      await reviewed();
      expect((await pullEvent(action, label(), 'lag')).status).toBe(503);
      await world.idle();
      expect(world.github.ready()).toBe(false);
      if (action === 'closed') world.github.pull.open = false;
      else world.github.removeLabel('writer');
      expect((await pullEvent(action, label(), 'lag')).status).toBe(200);
      expect((await world.item())!.review.grant).toBeNull();
    },
  );

  it('a new base queues a pass', async () => {
    await reviewed();
    Object.assign(world.github.pull, { baseRef: 'develop', baseSha: sha('1') });
    await pullEvent('edited', { changes: { base: { ref: { from: 'main' } } } });
    await world.idle();
    expect(world.passes).toHaveLength(2);
  });

  it('unlabeled withdraws the approval', async () => {
    await reviewed();
    world.github.removeLabel('writer');
    await pullEvent('unlabeled', label());
    await world.idle();
    expect((await world.item())!.review.grant).toBeNull();
    expect(world.github.ready()).toBe(false);
  });

  it.each([false, true])('closed (merged: %s) ends the item and moves nothing', async (merged) => {
    await reviewed();
    world.github.pull.open = false;
    const head = { ref: 'fix/parser', sha: sha('a'), repo: repository };
    const res = await pullEvent('closed', { pull_request: { id: 1, number: 7, merged, head } });
    expect(res.status).toBe(200);
    await world.idle();
    const item = (await world.item())!;
    expect(item.review.status).toBe('ended');
    expect(item.currentStage).toBe('code-review');
    expect(item.history).toHaveLength(1);
    expect(getTracker).not.toHaveBeenCalled();
  });

  it('a published release does not promote it', async () => {
    await reviewed();
    const file = (await world.item())!;
    await deliver('release', {
      action: 'published',
      repository,
      release: { tag_name: 'v1', draft: false, prerelease: false },
    });
    expect(await world.item()).toEqual(file);
  });

  it('nothing happens on a PR without one', async () => {
    await pullEvent('synchronize');
    await pullEvent('unlabeled', label());
    await pullEvent('closed');
    expect(await world.item()).toBeNull();
    expect(world.github.base.calls).toEqual([]);
  });
});

const accept = (severity: string) =>
  [
    '<!-- helm:accept-finding -->',
    '**Finding title:** The parser drops the last line',
    `**Severity:** ${severity}`,
    '**Rationale:** Known, tracked elsewhere.',
  ].join('\n');

const DECISION = [
  '<!-- helm:product-decision -->',
  '- **product_decision** · Pick direction',
  '- **Chosen option:** Option A',
].join('\n');

const adjudication = (externalId: string) =>
  [
    `# Review Adjudication: ${externalId}`,
    '',
    '## Conflicts',
    '- **product_decision** · Pick direction',
    '  Option A: keep the current behavior.',
    '  Option B: change the behavior.',
    '',
    '## Unified remediation plan',
    '',
    '## Status: HUMAN_REQUIRED',
  ].join('\n');

describe('comment authority', () => {
  it('stores an accepted finding and queues one pass that sees it', async () => {
    await reviewed();
    expect((await comment(accept('MEDIUM'))).status).toBe(200);
    await world.idle();
    const item = (await world.item())!;
    expect(item.acceptedFindings).toEqual([
      expect.objectContaining({
        severity: 'MEDIUM',
        source: expect.objectContaining({ owner: 'acme', repo: 'tools', authorLogin: 'writer' }),
      }),
    ]);
    expect(world.passes).toHaveLength(2);
    expect(world.github.permissionReads).toContain('writer');
  });

  it('runs the follow-up of an accept recorded during a pass', async () => {
    const release = world.hold();
    world.next(async (input) => passResult(input));
    world.github.addLabel('writer');
    await pullEvent('labeled', label());
    await world.running(1);
    await comment(accept('LOW'));
    expect((await world.item())!.review.queued).not.toBeNull();
    release();
    await world.idle();
    expect(world.passes).toHaveLength(2);
    expect(world.github.ready()).toBe(true);
  });

  it('stores a product decision that matches the latest adjudication', async () => {
    await reviewed();
    world.github.commentBodies.push(adjudication(EXTERNAL_ID));
    expect((await comment(DECISION)).status).toBe(200);
    await world.idle();
    expect((await world.item())!.resolvedProductDecisions).toEqual([
      expect.objectContaining({ chosenOption: 'Option A' }),
    ]);
    expect(world.passes).toHaveLength(2);
  });

  it.each([
    ['a HIGH accept', accept('HIGH'), 'writer'],
    ['a CRITICAL accept', accept('CRITICAL'), 'writer'],
    ['an accept without write access', accept('LOW'), 'stranger'],
    ['a decision without write access', DECISION, 'stranger'],
    ['a decision no adjudication asked for', DECISION, 'writer'],
  ])('ignores %s', async (_name, body, login) => {
    await reviewed();
    expect((await comment(body, login)).status).toBe(200);
    await world.idle();
    const item = (await world.item())!;
    expect(item.acceptedFindings).toBeUndefined();
    expect(item.resolvedProductDecisions).toBeUndefined();
    expect(world.passes).toHaveLength(1);
  });

  it('answers 503 when the author cannot be checked', async () => {
    await reviewed();
    world.github.failing.add('permission');
    expect((await comment(accept('LOW'))).status).toBe(503);
    expect((await world.item())!.acceptedFindings).toBeUndefined();
  });

  it('gives no authority once the item ended', async () => {
    await reviewed();
    world.github.pull.open = false;
    await pullEvent('closed');
    expect((await comment(accept('LOW'))).status).toBe(200);
    await world.idle();
    expect((await world.item())!.acceptedFindings).toBeUndefined();
    expect(world.passes).toHaveLength(1);
  });
});
