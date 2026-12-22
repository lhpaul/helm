import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ world: null as unknown }));
const { getTracker } = vi.hoisted(() => ({ getTracker: vi.fn() }));
vi.mock('./index.js', () => {
  const world = () => state.world as ReviewWorld;
  return {
    getItemStore: vi.fn(async () => world().itemStore),
    getJobStore: vi.fn(async () => world().jobStore),
    getProductRegistry: vi.fn(async () => world().products),
    getIssueTrackerAdapter: getTracker,
  };
});

import {
  createReviewWorld,
  EXTERNAL_ID,
  passResult,
  PR,
  reviewProduct,
  sha,
  type ReviewWorld,
} from '../test-support/review-item-harness.js';
import { sweepReviewApprovals } from './dispatch-scheduler.js';

let world: ReviewWorld;
const [A, B] = [sha('a'), sha('b')];

beforeEach(async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  getTracker.mockReset();
  world = await createReviewWorld();
  state.world = world;
});

afterEach(async () => {
  await world.cleanup();
  vi.restoreAllMocks();
});

const heads = () => world.passes.map((pass) => pass.pr.headSha);
const approval = async () => (await world.approvals.getApproval(PR))?.state;
const pushed = (after: string) => {
  const before = world.github.pull.headSha;
  world.github.push(after);
  return world.handle({ kind: 'push', before, after });
};

async function reviewed() {
  world.github.addLabel('writer');
  await world.labeled();
  await world.idle();
}

const recordAccept = async (fingerprint = 'f1') => {
  const { state: item } = await world.itemStore.upsertAcceptedFinding({
    externalId: EXTERNAL_ID,
    finding: {
      fingerprint,
      findingTitle: 'T',
      severity: 'MEDIUM',
      rationale: 'ok',
      source: { provider: 'github', ...PR, authorLogin: 'writer' },
    },
    triggeredBy: 'test',
  });
  return world.handle({
    kind: 'decision',
    id: `accept:${fingerprint}`,
    recordedAt: item.acceptedFindings!.at(-1)!.recordedAt,
  });
};

describe('requests', () => {
  it('creates the item, stores the grant and approves a clean pass at the current head', async () => {
    const eventId = world.github.addLabel('writer');
    const result = await world.labeled();
    expect(result).toMatchObject({ status: 'ok', activeHead: A });
    await world.idle();

    const item = (await world.item())!;
    expect(item).toMatchObject({
      externalId: 'pr.acme.tools.7',
      kind: 'review',
      currentStage: 'code-review',
      review: {
        status: 'active',
        grant: { source: 'label', login: 'writer', eventId },
        queued: null,
        running: null,
        lastPass: { headSha: A, outcome: 'clean', reviewedSha: A },
        servedRequestKeys: [`label:${eventId}`],
      },
    });
    expect(item.history).toHaveLength(1);
    expect(item.reviewLoopLedger).toBeUndefined();
    expect(heads()).toEqual([A]);
    expect(await approval()).toBe('success');
    expect(world.github.ready()).toBe(true);
    expect(getTracker).not.toHaveBeenCalled();
  });

  it('runs the pass on the PR repo, not on the primary one', async () => {
    await reviewed();
    expect(world.passes[0]!.codeRepo).toBe(reviewProduct.code_repos[1]);
    expect(world.passes[0]!.key).toEqual(PR);
  });

  it('ignores a redelivery', async () => {
    world.github.addLabel('writer');
    const trigger = { kind: 'label', senderLogin: 'writer', deliveryId: 'same' } as const;
    await world.handle(trigger);
    await world.idle();
    expect(await world.handle(trigger)).toEqual({
      status: 'ignored',
      reason: 'delivery_already_handled',
    });
    await world.idle();
    expect(world.passes).toHaveLength(1);
  });

  it('runs a fresh pass when the label is re-added at a reviewed head', async () => {
    await reviewed();
    const release = world.hold('escalated');
    world.github.removeLabel('writer');
    await world.handle({ kind: 'unlabeled' });
    world.github.addLabel('writer');
    await world.labeled();
    await world.running(2);
    await world.approvals.whenIdle();
    expect(world.github.ready()).toBe(false);
    release();
    await world.idle();
    expect(heads()).toEqual([A, A]);
    // Needs fixes: the ready label stays off.
    expect(world.github.ready()).toBe(false);
    expect((await world.item())!.review.lastPass!.outcome).toBe('needs_fixes');
  });

  it('creates nothing for a request while a pass for that head runs', async () => {
    const release = world.hold();
    world.github.addLabel('writer');
    await world.labeled();
    await world.running(1);
    world.github.removeLabel('writer');
    const again = world.github.addLabel('writer');
    await world.labeled();
    expect(await world.handle({ kind: 'api' })).toMatchObject({ status: 'ok', activeHead: A });
    release();
    await world.idle();
    expect(world.passes).toHaveLength(1);
    // The running pass answers the newer application, so it may approve.
    expect((await world.item())!.review.grant).toMatchObject({
      source: 'operator',
      eventId: again,
    });
    expect(world.github.ready()).toBe(true);
  });

  it('reviews the current head when a push was processed before the label event', async () => {
    world.github.addLabel('writer');
    await pushed(B);
    await world.labeled();
    await world.idle();
    expect(heads()).toEqual([B]);
  });

  it('queues nothing for a delayed event after the label was removed', async () => {
    world.github.addLabel('writer');
    world.github.removeLabel('writer');
    expect(await world.labeled()).toMatchObject({ status: 'ignored' });
    expect(await world.item()).toBeNull();
    expect(world.passes).toHaveLength(0);
  });

  it.each(['pull', 'events'] as const)('grants nothing when the %s read fails', async (read) => {
    world.github.addLabel('writer');
    world.github.failing.add(read);
    expect(await world.labeled()).toMatchObject({ status: 'unavailable' });
    expect(world.passes).toHaveLength(0);
    expect(await world.item()).toBeNull();
  });

  it('removes the ready label when a reviewed PR cannot be read', async () => {
    await reviewed();
    world.github.failing.add('pull');
    await world.handle({ kind: 'push' });
    await world.approvals.whenIdle();
    expect(world.github.ready()).toBe(false);
  });
});

describe('stale GitHub answers', () => {
  const at = (ms: number) => new Date(Date.parse(world.github.pull.updatedAt) + ms).toISOString();

  it('never acts on a PR older than the event', async () => {
    await reviewed();
    const result = await world.handle({ kind: 'push', updatedAt: at(1000) });
    expect(result).toEqual({ status: 'unavailable', notFound: false });
  });

  it('trusts a PR updated after a late event', async () => {
    await reviewed();
    // Closed and reopened, re-labeled, or re-targeted twice: the present counts.
    for (const kind of ['closed', 'unlabeled'] as const) {
      expect(await world.handle({ kind, updatedAt: at(-1000) })).toMatchObject({ status: 'ok' });
    }
    await world.handle({ kind: 'push', newBaseRef: 'old', updatedAt: at(-1000) });
    await world.idle();
    expect(world.github.ready()).toBe(true);
    expect(world.passes).toHaveLength(1);
  });
});

describe('eligibility', () => {
  it.each([
    ['a fork', { headRepo: 'someone/tools' }, 'fork_head', 1],
    ['a deleted head repo', { headRepo: null }, 'fork_head', 1],
    ['a helm/ branch', { headRef: 'helm/other/x' }, 'helm_branch', 1],
    ['a release branch', { headRef: 'release/1.0' }, 'release_branch', 1],
    ['a closed PR', { open: false }, 'pull_request_closed', 0],
  ])('refuses %s without running an agent', async (_name, change, reason, comments) => {
    Object.assign(world.github.pull, change);
    world.github.addLabel('writer');
    expect(await world.labeled()).toEqual({ status: 'refused', reason });
    await world.labeled();
    await world.idle();
    expect(world.passes).toHaveLength(0);
    expect(await world.item()).toBeNull();
    expect(world.github.refusals()).toHaveLength(comments);
    expect(world.github.pull.labels).toContain('helm:review');
  });

  it('ignores an unregistered repo without a comment', async () => {
    const result = await world.service.handle(
      { owner: 'acme', repo: 'unknown', prNumber: 7 },
      { kind: 'label', senderLogin: 'writer' },
    );
    expect(result).toEqual({ status: 'ignored', reason: 'repository_not_registered' });
    expect(world.github.base.calls).toEqual([]);
  });

  it('refuses a repo that two products list', async () => {
    world.products.push({
      ...reviewProduct,
      product: { slug: 'other', name: 'Other' },
    } as typeof reviewProduct);
    world.github.addLabel('writer');
    expect(await world.labeled()).toEqual({ status: 'ignored', reason: 'repository_ambiguous' });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('p, other'));
  });
});

describe('new heads and bases', () => {
  it('removes the ready label and queues one pass per new head', async () => {
    await reviewed();
    const release = world.hold();
    await pushed(B);
    await world.running(2);
    await world.approvals.whenIdle();
    expect(world.github.ready()).toBe(false);
    // The same head delivered again changes nothing.
    await world.handle({ kind: 'push', before: A, after: B });
    release();
    await world.idle();
    expect(heads()).toEqual([A, B]);
    expect(world.github.ready()).toBe(true);
  });

  it('reviews A, B and A again', async () => {
    await reviewed();
    await pushed(B);
    await world.idle();
    await pushed(A);
    await world.idle();
    expect(heads()).toEqual([A, B, A]);
  });

  it('queues one pass for a new base at the same head', async () => {
    await reviewed();
    const release = world.hold('escalated');
    Object.assign(world.github.pull, { baseRef: 'develop', baseSha: sha('1') });
    await world.handle({ kind: 'push' });
    await world.running(2);
    await world.approvals.whenIdle();
    expect(world.github.ready()).toBe(false);
    release();
    await world.idle();
    expect(world.passes[1]!.pr.baseRef).toBe('develop');
    expect(world.passes).toHaveLength(2);
  });

  it('leaves one follow-up, for the latest head, and never runs two passes at once', async () => {
    const release = world.hold();
    world.github.addLabel('writer');
    await world.labeled();
    await world.running(1);
    await pushed(B);
    await pushed(sha('c'));
    expect(world.passes).toHaveLength(1);
    expect((await world.item())!.review.queued).toMatchObject({ headSha: sha('c') });
    release();
    await world.idle();
    expect(heads()).toEqual([A, sha('c')]);
    const record = (await world.approvals.getApproval(PR))!;
    expect(record).toMatchObject({ state: 'success', reviewedSha: sha('c') });
  });

  it('does not approve when the base moved during the pass', async () => {
    world.next(
      async (input) => {
        world.github.pull.baseSha = sha('1');
        return passResult(input);
      },
      async (input) => passResult(input, 'escalated'),
    );
    await reviewed();
    expect(world.passes).toHaveLength(2);
    expect(world.github.base.calls.filter((call) => call.startsWith('addLabel'))).toEqual([]);
  });

  it('queues nothing without a grant', async () => {
    await reviewed();
    world.github.removeLabel('writer');
    await pushed(B);
    await world.idle();
    expect(world.passes).toHaveLength(1);
    expect(world.github.ready()).toBe(false);
  });
});

describe('results', () => {
  it.each(['reviewer_unavailable', 'held', 'missing_evidence'] as const)(
    'never approves a %s pass and closes it',
    async (verdict) => {
      world.next(async (input) => passResult(input, verdict));
      await reviewed();
      expect(await approval()).toBe('failure');
      expect((await world.approvals.getApproval(PR))!.pass!.closed).toBe(true);
      expect(world.github.ready()).toBe(false);
      expect((await world.item())!.review.lastPass!.outcome).toBe('unavailable');
    },
  );

  it('ends a pass that throws as unavailable, with an error job', async () => {
    world.next(async () => {
      throw new Error('clone failed');
    });
    await reviewed();
    expect(await approval()).toBe('failure');
    const [job] = await world.jobStore.listJobsForItem('p', EXTERNAL_ID);
    expect(job).toMatchObject({ status: 'error', error: 'clone failed' });
    expect((await world.item())!.review).toMatchObject({
      running: null,
      lastPass: { outcome: 'unavailable' },
    });
    // Ending a pass queues nothing.
    expect(world.passes).toHaveLength(1);
  });

  it('does not approve when GitHub cannot be read at completion', async () => {
    world.next(async (input) => {
      world.github.failing.add('events');
      return passResult(input);
    });
    await reviewed();
    expect(await approval()).toBe('failure');
    expect(world.github.ready()).toBe(false);
  });
});

describe('decisions', () => {
  it('queues a follow-up for a decision recorded during the pass, which alone decides', async () => {
    const release = world.hold();
    world.next(async (input) => passResult(input, 'escalated'));
    world.github.addLabel('writer');
    await world.labeled();
    await world.running(1);
    await recordAccept();
    await world.handle({ kind: 'sweep' });
    release();
    await world.idle();
    expect(heads()).toEqual([A, A]);
    expect(world.github.base.calls.filter((call) => call.startsWith('addLabel'))).toEqual([]);
    expect(await approval()).toBe('failure');
  });

  it('does not approve when a decision was stored but not handled yet', async () => {
    world.next(async (input) => {
      await world.itemStore.upsertAcceptedFinding({
        externalId: EXTERNAL_ID,
        finding: {
          fingerprint: 'late',
          findingTitle: 'T',
          severity: 'LOW',
          rationale: 'ok',
          source: { provider: 'github', ...PR, authorLogin: 'writer' },
        },
        triggeredBy: 'test',
      });
      return passResult(input);
    });
    await reviewed();
    expect(await approval()).toBe('pending');
    expect(world.github.base.calls.filter((call) => call.startsWith('addLabel'))).toEqual([]);
  });

  it('absorbs a decision into a pass that is only queued', async () => {
    const release = world.hold();
    world.github.addLabel('writer');
    await world.labeled();
    await world.running(1);
    await pushed(B);
    await recordAccept();
    release();
    await world.idle();
    expect(heads()).toEqual([A, B]);
    expect((await world.item())!.review.servedRequestKeys).toContain('decision:accept:f1');
  });

  it('serves each decision once', async () => {
    await reviewed();
    await recordAccept();
    await world.idle();
    await recordAccept();
    await world.idle();
    expect(world.passes).toHaveLength(2);
    // A served request leaves the approval alone.
    expect(world.github.ready()).toBe(true);
  });
});

describe('cancel and end', () => {
  it('lets a running pass finish without approving after the label is removed', async () => {
    const release = world.hold();
    world.github.addLabel('writer');
    await world.labeled();
    await world.running(1);
    await pushed(B);
    world.github.removeLabel('writer');
    await world.handle({ kind: 'unlabeled' });
    expect((await world.item())!.review).toMatchObject({ grant: null, queued: null });
    release();
    await world.idle();
    expect(world.passes).toHaveLength(1);
    expect((await world.item())!.review.lastPass!.outcome).toBe('clean');
    expect(await approval()).toBe('pending');
    expect(world.github.ready()).toBe(false);
  });

  it('withdraws an approval when the label is removed', async () => {
    await reviewed();
    world.github.removeLabel('writer');
    await world.handle({ kind: 'unlabeled' });
    await world.approvals.whenIdle();
    expect(await approval()).toBe('pending');
    expect(world.github.ready()).toBe(false);
  });

  it('ends the item when the PR closes, for good', async () => {
    const release = world.hold();
    world.github.addLabel('writer');
    await world.labeled();
    await world.running(1);
    await pushed(B);
    world.github.pull.open = false;
    await world.handle({ kind: 'closed' });
    release();
    await world.idle();
    const item = (await world.item())!;
    expect(item.review).toMatchObject({ status: 'ended', grant: null, queued: null });
    expect(item.currentStage).toBe('code-review');
    expect(world.passes).toHaveLength(1);
    expect(world.github.ready()).toBe(false);

    world.github.pull.open = true;
    world.github.addLabel('writer');
    expect(await world.labeled()).toEqual({ status: 'refused', reason: 'review_item_ended' });
    await pushed(sha('c'));
    await world.idle();
    expect(world.passes).toHaveLength(1);
  });
});

describe('sweep', () => {
  it('starts a queued pass after a restart and settles the interrupted one', async () => {
    world.hold();
    world.github.addLabel('writer');
    await world.labeled();
    await world.running(1);
    await pushed(B);
    world.restart();
    await world.jobStore.reconcileOrphanedJobs();

    await sweepReviewApprovals();
    await world.idle();
    expect(heads()).toEqual([A, B]);
    expect(world.github.ready()).toBe(true);
  });

  it('does not start queued work of a repo that became ambiguous', async () => {
    const release = world.hold();
    world.github.addLabel('writer');
    await world.labeled();
    await world.running(1);
    await pushed(B);
    world.products.push({
      ...reviewProduct,
      product: { slug: 'other', name: 'Other' },
    } as typeof reviewProduct);
    release();
    await world.idle();
    await sweepReviewApprovals();
    await world.idle();
    expect(heads()).toEqual([A]);
    expect((await world.item())!.review.queued).toMatchObject({ headSha: B });

    world.products.pop();
    await sweepReviewApprovals();
    await world.idle();
    expect(heads()).toEqual([A, B]);
  });

  it('queues nothing on its own', async () => {
    await reviewed();
    await sweepReviewApprovals();
    await world.idle();
    expect(world.passes).toHaveLength(1);
  });

  it('retries a pass held because pending could not be written', async () => {
    world.github.base.fail('status', 100);
    await reviewed();
    expect(world.passes).toHaveLength(0);
    expect((await world.item())!.review.queued).toMatchObject({ headSha: A, held: true });

    world.github.base.fail('status', 0);
    await sweepReviewApprovals();
    await world.idle();
    expect(heads()).toEqual([A]);
    expect(world.github.ready()).toBe(true);
  });

  it('frees the item when a pass outlives its deadline and drops the late result', async () => {
    const release = world.hold();
    world.github.addLabel('writer');
    await world.labeled();
    await world.running(1);
    const [job] = await world.jobStore.listJobsForItem('p', EXTERNAL_ID);
    await world.jobStore.updateJob(job!.jobId, { deadlineAt: new Date(0).toISOString() });
    const { generation } = (await world.approvals.getApproval(PR))!;
    await world.approvals.closePass(PR, generation, 'pass_timeout');
    await sweepReviewApprovals();
    expect((await world.item())!.review).toMatchObject({
      running: null,
      lastPass: { outcome: 'unavailable' },
    });
    release();
    await world.idle();
    expect(await approval()).toBe('failure');
    expect(world.github.ready()).toBe(false);
  });
});
