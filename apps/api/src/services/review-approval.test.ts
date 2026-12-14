import { mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReviewApproval } from '@helm/orchestrator';
import {
  FOREIGN_LABEL_MARKER,
  MAX_AUTO_REQUEUES,
  REVIEW_SUMMARY_MARKER,
  ReviewApprovalService,
  withApprovalLine,
} from './review-approval.js';
import { fakeReviewGitHub, type FakeReviewGitHub } from '../test-support/fake-review-github.js';

const pr = { owner: 'o', repo: 'r', prNumber: 7 };
const identity = { productSlug: 'p', externalId: 'LEA-1', artifact: 'impl' as const };
const [A, B, C] = ['a', 'b', 'c'].map((letter) => letter.repeat(40)) as [string, string, string];
const LABEL = 'r#7';
const clean = (sha: string): ReviewApproval => ({ verdict: 'clean', reviewedSha: sha });

let dataRoot: string;
let github: FakeReviewGitHub;
let clock: number;
let service: ReviewApprovalService;

const newService = () =>
  new ReviewApprovalService({
    dataRoot,
    github: github.client,
    now: () => clock,
    sleep: async () => {},
  });

beforeEach(async () => {
  dataRoot = join(tmpdir(), `helm-approval-${randomUUID()}`);
  await mkdir(dataRoot, { recursive: true });
  github = fakeReviewGitHub();
  github.heads.set(7, A);
  clock = Date.parse('2026-01-01T00:00:00Z');
  service = newService();
});

afterEach(async () => {
  await service.whenIdle();
  await rm(dataRoot, { recursive: true, force: true });
});

function queue(head = A): Promise<number> {
  return service.queuePass(pr, {
    ...identity,
    specialistId: 'reviewer-fanout',
    head,
    dedupeKey: `${head}#key`,
  });
}

async function start(head = A): Promise<number> {
  const generation = await queue(head);
  await service.startPass(pr, generation, { jobId: 'job', timeoutSec: 60 });
  return generation;
}

async function approve(head = A): Promise<number> {
  const generation = await start(head);
  await service.completePass(pr, generation, clean(head));
  await service.whenIdle();
  return generation;
}

const sync = (before: string, after: string, deliveryId?: string) =>
  service.onSynchronize(pr, { ...identity, before, after, deliveryId });

const state = async () => {
  await service.whenIdle();
  return (await service.getApproval(pr))!;
};

describe('pass lifecycle', () => {
  it('writes pending and removes the label when a pass starts', async () => {
    github.labels.add(LABEL);
    await start();
    await service.whenIdle();

    expect(github.statuses.get(A)?.state).toBe('pending');
    expect(github.labels.has(LABEL)).toBe(false);
    expect(await state()).toMatchObject({ state: 'pending', generation: 1 });
  });

  it('sets success and adds the label for a clean result on the current head', async () => {
    await approve();

    expect(await state()).toMatchObject({ state: 'success', reviewedSha: A, headSha: A });
    expect(github.statuses.get(A)?.state).toBe('success');
    expect(github.labels.has(LABEL)).toBe(true);
    expect((await state()).mirror.dirty).toBe(false);
  });

  it.each<[ReviewApproval | undefined, string, string]>([
    [{ verdict: 'needs_fixes', reviewedSha: A }, 'needs_fixes', 'blocking findings'],
    [{ verdict: 'escalated', reason: 'max_cycles', reviewedSha: A }, 'escalated:max_cycles', 'max'],
    [
      { verdict: 'escalated', reason: 'max_cycles_cumulative', reviewedSha: A },
      'escalated:max_cycles_cumulative',
      'budget',
    ],
    [{ verdict: 'escalated', reason: 'no_progress' }, 'escalated:no_progress', 'no progress'],
    [
      { verdict: 'escalated', reason: 'adjudication_conflict' },
      'escalated:adjudication_conflict',
      'adjudication',
    ],
    [{ verdict: 'escalated', reason: 'external_escalate' }, 'escalated:external_escalate', 'human'],
    [
      { verdict: 'escalated', reason: 'external_repeated_skip' },
      'escalated:external_repeated_skip',
      'skipped',
    ],
    [{ verdict: 'reviewer_unavailable' }, 'reviewer_unavailable', 'unavailable'],
    [{ verdict: 'reviewer_timeout' }, 'reviewer_timeout', 'timed out'],
    [{ verdict: 'missing_evidence', reviewedSha: A }, 'missing_evidence', 'No review evidence'],
    [undefined, 'pass_error', 'failed'],
  ])('records %j as a failure with its reason and no label', async (approval, reason, text) => {
    const generation = await start();
    await service.completePass(pr, generation, approval);

    expect(await state()).toMatchObject({ state: 'failure', reason });
    expect(github.statuses.get(A)).toMatchObject({ state: 'failure' });
    expect(github.statuses.get(A)?.description.toLowerCase()).toContain(text.toLowerCase());
    expect(github.statuses.get(A)!.description.length).toBeLessThanOrEqual(140);
    expect(github.labels.has(LABEL)).toBe(false);
  });

  it('writes nothing on the old head when a result arrives after a new push', async () => {
    const generation = await start();
    github.heads.set(7, B);
    await sync(A, B);
    await service.whenIdle();
    github.calls.length = 0;

    expect(await service.completePass(pr, generation, clean(A))).toEqual({ kind: 'superseded' });

    expect(await state()).toMatchObject({ state: 'pending', headSha: B, reason: 'new_head' });
    expect(github.calls.filter((call) => call.endsWith(A))).toEqual([]);
    expect(github.statuses.get(B)?.state).toBe('pending');
    expect(github.labels.has(LABEL)).toBe(false);
  });

  it('supersedes a result when the live head moved before its webhook', async () => {
    const generation = await start();
    github.heads.set(7, B);

    expect(await service.completePass(pr, generation, clean(A))).toEqual({ kind: 'superseded' });
    expect((await state()).state).toBe('pending');
    expect(github.labels.has(LABEL)).toBe(false);
  });

  it('does not start when pending cannot be written, over a previous success', async () => {
    await approve();
    github.fail('status', 100);
    const generation = await queue();

    await expect(service.startPass(pr, generation, { jobId: 'job', timeoutSec: 60 })).resolves.toBe(
      'status_write_failed',
    );

    expect(await state()).toMatchObject({ state: 'pending', generation });
    expect((await state()).pass).toMatchObject({ closed: false, startedAt: null });
    // The stale mirror is still visible on GitHub; the record is the gate.
    expect(github.statuses.get(A)?.state).toBe('success');
  });

  it('keeps the record correct when the result write fails, and retries it', async () => {
    const generation = await start();
    await service.whenIdle();
    github.fail('status', 1);
    await service.completePass(pr, generation, clean(A));

    expect(await state()).toMatchObject({ state: 'success', mirror: { dirty: true } });
    expect(github.labels.has(LABEL)).toBe(false);

    await service.reconcileDirty();
    expect(github.statuses.get(A)?.state).toBe('pending');
    clock += 60_000;
    await service.reconcileDirty();

    expect(github.statuses.get(A)?.state).toBe('success');
    expect(github.labels.has(LABEL)).toBe(true);
    expect((await state()).mirror.dirty).toBe(false);
  });

  it('fences an abandoned generation behind a newer failed one', async () => {
    const first = await start();
    await service.closePass(pr, first, 'pass_timeout');
    expect(await state()).toMatchObject({ state: 'failure', reason: 'pass_timeout' });
    const second = await start();
    await service.completePass(pr, second, { verdict: 'needs_fixes', reviewedSha: A });
    await service.whenIdle();
    github.calls.length = 0;

    expect(await service.completePass(pr, first, clean(A))).toEqual({ kind: 'superseded' });

    expect(await state()).toMatchObject({ state: 'failure', reason: 'needs_fixes' });
    expect((await state()).superseded.at(-1)).toMatchObject({ generation: first });
    expect(github.calls).toEqual([]);
  });

  it('leaves a push back to an approved head pending until a new pass', async () => {
    await approve();
    github.heads.set(7, B);
    await sync(A, B);
    github.heads.set(7, A);
    await sync(B, A);

    expect(await state()).toMatchObject({ state: 'pending', headSha: A, lifecycle: 2 });
    expect(github.statuses.get(A)?.state).toBe('pending');
    expect(github.labels.has(LABEL)).toBe(false);
  });

  it('sends a fresh pending write even if the mirror already says pending', async () => {
    await start();
    github.heads.set(7, B);
    await sync(A, B);
    await service.whenIdle();
    // Another PR at the same SHA set success behind Helm's back.
    github.statuses.set(B, { state: 'success', description: 'other PR' });
    await queue(B);

    await service.whenIdle();
    expect(github.statuses.get(B)?.state).toBe('pending');
  });

  it('writes pending before any GitHub call when queuing over success', async () => {
    await approve();
    github.calls.length = 0;
    const release = github.block('status');

    await queue();
    expect((await service.getApproval(pr))?.state).toBe('pending');
    release();
  });

  it('writes no status when the head cannot be verified, also after a restart', async () => {
    const generation = await start();
    await service.whenIdle();
    github.calls.length = 0;
    github.fail('head', 1);

    await service.completePass(pr, generation, clean(A));
    await service.whenIdle();
    service = newService();
    await service.reconcileDirty();

    expect(await state()).toMatchObject({ state: 'failure', reason: 'head_unverified' });
    expect(github.calls.filter((call) => call.startsWith('status:'))).toEqual([]);
    expect(github.labels.has(LABEL)).toBe(false);
  });
});

describe('own pushes', () => {
  it('keeps the lifecycle when the webhook arrives before the next head', async () => {
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    github.heads.set(7, B);

    await expect(sync(A, B)).resolves.toBe('own');
    await expect(service.onReviewHead(pr, generation, B)).resolves.toBe('proceed');
    await service.completePass(pr, generation, clean(B));

    expect(await state()).toMatchObject({ state: 'success', reviewedSha: B, lifecycle: 0 });
  });

  it('keeps the lifecycle when the webhook arrives after the next head', async () => {
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    github.heads.set(7, B);

    await service.onReviewHead(pr, generation, B);
    await expect(sync(A, B)).resolves.toBe('own');
    await service.completePass(pr, generation, clean(B));

    expect(await state()).toMatchObject({ state: 'success', reviewedSha: B, lifecycle: 0 });
  });

  it('accepts two own pushes before either webhook', async () => {
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    await service.onBeforeOwnPush(pr, generation, C, B);
    github.heads.set(7, C);

    await expect(sync(A, B)).resolves.toBe('own');
    await expect(sync(B, C)).resolves.toBe('own');
    expect(await state()).toMatchObject({ lifecycle: 0, headSha: C });
  });

  it('only consumes a webhook that arrives after the pass completed clean', async () => {
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    github.heads.set(7, B);
    await service.onReviewHead(pr, generation, B);
    await service.completePass(pr, generation, clean(B));
    await service.whenIdle();
    github.calls.length = 0;

    await expect(sync(A, B)).resolves.toBe('own');

    expect(await state()).toMatchObject({ state: 'success', reviewedSha: B });
    // Only the live head is read: nothing is written.
    expect(github.calls).toEqual(['head:7']);
    expect(github.labels.has(LABEL)).toBe(true);
  });

  it('treats a later push back to an own SHA as foreign', async () => {
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    github.heads.set(7, B);
    await sync(A, B);

    await expect(sync(A, B)).resolves.toBe('foreign');
    expect(await service.completePass(pr, generation, clean(B))).toEqual({ kind: 'superseded' });
  });

  it('does not let a pass that outlived a foreign push move or approve the head', async () => {
    const generation = await start();
    github.heads.set(7, B);
    await sync(A, B);

    await expect(service.onReviewHead(pr, generation, B)).resolves.toBe('proceed');
    await service.onBeforeOwnPush(pr, generation, C, B);
    expect(await service.completePass(pr, generation, clean(B))).toEqual({ kind: 'superseded' });

    expect(await state()).toMatchObject({ state: 'pending', headSha: B, reason: 'new_head' });
    expect((await state()).pass?.ownPushes).toEqual([]);
  });

  it('holds the pass when pending cannot be written for the new head', async () => {
    await approve(B);
    github.heads.set(7, A);
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    await service.whenIdle();
    github.fail('status', 100);

    await expect(service.onReviewHead(pr, generation, B)).resolves.toBe('held');
    expect(await state()).toMatchObject({ state: 'pending', headSha: B });

    github.fail('status', 0);
    await expect(service.ensurePending(pr, generation)).resolves.toBe(true);
    expect(github.statuses.get(B)?.state).toBe('pending');
  });

  it('asks for a new pass when its own last push was never reviewed', async () => {
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    github.heads.set(7, B);

    await expect(
      service.completePass(pr, generation, { verdict: 'missing_evidence', reviewedSha: A }),
    ).resolves.toEqual({ kind: 'requeue', head: B });
    expect(await state()).toMatchObject({ state: 'pending', headSha: B, autoRequeues: 1 });

    // The requeued pass still recognises the delayed webhook for that push.
    await queue(B);
    await expect(sync(A, B)).resolves.toBe('own');
  });

  it('stops requeuing after the bound and records the failure', async () => {
    const heads = [A, B, C, 'd'.repeat(40)];
    for (let index = 0; index < MAX_AUTO_REQUEUES + 1; index += 1) {
      const [before, after] = [heads[index]!, heads[index + 1]!];
      const generation = await start(before);
      await service.onBeforeOwnPush(pr, generation, after, before);
      github.heads.set(7, after);
      await service.completePass(pr, generation, {
        verdict: 'missing_evidence',
        reviewedSha: before,
      });
    }

    expect(await state()).toMatchObject({ state: 'failure', reason: 'missing_evidence' });
  });

  it('records an escalation on the head its own push left behind', async () => {
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    github.heads.set(7, B);

    await service.completePass(pr, generation, {
      verdict: 'escalated',
      reason: 'max_cycles',
      reviewedSha: A,
    });

    expect(await state()).toMatchObject({ state: 'failure', headSha: B });
    expect(github.statuses.get(B)?.state).toBe('failure');
  });
});

describe('push ownership', () => {
  it('records the owner and its chained push', async () => {
    const generation = await start();

    await expect(service.onBeforeOwnPush(pr, generation, B, A)).resolves.toBe(true);
    await expect(service.onBeforeOwnPush(pr, generation, C, B)).resolves.toBe(true);
  });

  it.each(['superseded', 'closed', 'unbound', 'not extending the head'])(
    'refuses a push from a pass that is %s',
    async (how) => {
      const generation = await start();
      if (how === 'superseded') await queue();
      if (how === 'closed') await service.closePass(pr, generation, 'pass_timeout');
      if (how === 'unbound') {
        github.heads.set(7, B);
        await sync(A, B);
      }
      const before = how === 'unbound' ? B : how === 'not extending the head' ? C : A;

      await expect(service.onBeforeOwnPush(pr, generation, 'd'.repeat(40), before)).resolves.toBe(
        false,
      );
      expect((await state()).pass?.ownPushes).toEqual([]);
    },
  );
});

describe('own push seen late', () => {
  it('drops the approval when completePass still read the head before the push', async () => {
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    await service.completePass(pr, generation, clean(A));
    await service.whenIdle();
    expect(await state()).toMatchObject({ state: 'success', headSha: A });
    github.heads.set(7, B);

    await expect(sync(A, B)).resolves.toBe('unreviewed');

    expect(await state()).toMatchObject({ state: 'pending', headSha: B, reviewedSha: null });
    expect(github.statuses.get(B)?.state).toBe('pending');
    expect(github.labels.has(LABEL)).toBe(false);
  });

  /** `completePass` still reads the pre-push head; the webhook comes after. */
  async function failBeforeTheApiShowsThePush(approval: ReviewApproval): Promise<void> {
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    await service.completePass(pr, generation, approval);
    await service.whenIdle();
    github.heads.set(7, B);
  }

  it('moves a failure to the head the push left', async () => {
    await failBeforeTheApiShowsThePush({ verdict: 'needs_fixes', reviewedSha: A });

    await expect(sync(A, B)).resolves.toBe('own');

    expect(await state()).toMatchObject({ state: 'failure', reason: 'needs_fixes', headSha: B });
    expect(github.statuses.get(B)?.state).toBe('failure');
  });

  it('queues the new head when the failure was missing evidence', async () => {
    await failBeforeTheApiShowsThePush({ verdict: 'missing_evidence', reviewedSha: A });

    await expect(sync(A, B)).resolves.toBe('unreviewed');

    expect(await state()).toMatchObject({ state: 'pending', headSha: B, autoRequeues: 1 });
    expect(github.statuses.get(B)?.state).toBe('pending');
  });

  it('asks again on redelivery until a pass is queued for that head', async () => {
    const generation = await start();
    await service.onBeforeOwnPush(pr, generation, B, A);
    await service.completePass(pr, generation, clean(A));
    github.heads.set(7, B);
    await sync(A, B, 'd1');

    await expect(sync(A, B, 'd1')).resolves.toBe('unreviewed');
    await queue(B);
    await expect(sync(A, B, 'd1')).resolves.toBe('redelivery');
  });
});

describe('redelivery', () => {
  it('drops a redelivered or repeated push and still counts A → B → A', async () => {
    await approve();
    github.heads.set(7, B);
    await expect(sync(A, B, 'd1')).resolves.toBe('foreign');
    const generation = await start(B);
    await service.completePass(pr, generation, clean(B));

    await expect(sync(A, B, 'd1')).resolves.toBe('redelivery');
    await expect(sync(A, B, 'd2')).resolves.toBe('redelivery');
    expect(await state()).toMatchObject({ state: 'success', lifecycle: 1 });

    await expect(sync(B, A, 'd3')).resolves.toBe('foreign');
    await expect(sync(A, B, 'd4')).resolves.toBe('foreign');
    expect((await state()).lifecycle).toBe(3);
  });
});

describe('out-of-order pushes', () => {
  it('ignores an older delivery that arrives after the newer one', async () => {
    await approve();
    github.heads.set(7, C);
    await sync(B, C);
    const generation = await start(C);
    await service.completePass(pr, generation, clean(C));

    await expect(sync(A, B)).resolves.toBe('stale');

    expect(await state()).toMatchObject({ state: 'success', headSha: C, lifecycle: 1 });
    expect(github.labels.has(LABEL)).toBe(true);
  });

  it('invalidates on the live head when the older delivery arrives first', async () => {
    await approve();
    github.heads.set(7, C);

    await expect(sync(A, B)).resolves.toBe('stale');
    expect(await state()).toMatchObject({ state: 'pending', headSha: C });
    expect(github.labels.has(LABEL)).toBe(false);

    await expect(sync(B, C)).resolves.toBe('foreign');
    expect(await state()).toMatchObject({ state: 'pending', headSha: C });
  });

  it('still invalidates when the head cannot be read', async () => {
    await approve();
    github.fail('head', 1);

    await expect(sync(A, B)).resolves.toBe('foreign');
    expect(await state()).toMatchObject({ state: 'pending', headSha: B });
  });
});

describe('mirrors', () => {
  it.each(['queue', 'synchronize'])(
    'ends pending and unlabelled when a %s lands during a success write',
    async (invalidation) => {
      const generation = await start();
      await service.whenIdle();
      const release = github.block('status');
      await service.completePass(pr, generation, clean(A));
      await new Promise((resolve) => setImmediate(resolve));

      if (invalidation === 'queue') await queue();
      else {
        github.heads.set(7, B);
        await sync(A, B);
      }
      release();
      await service.whenIdle();

      expect(github.statuses.get(invalidation === 'queue' ? A : B)?.state).toBe('pending');
      expect(github.labels.has(LABEL)).toBe(false);
      expect((await state()).state).toBe('pending');
    },
  );

  it('publishes no label or approval line once a newer request took the record', async () => {
    const generation = await start();
    await service.whenIdle();
    const release = github.block('status');
    await service.completePass(pr, generation, clean(A));
    await new Promise((resolve) => setImmediate(resolve));
    await queue();
    github.calls.length = 0;
    release();
    await service.whenIdle();

    expect(github.calls).not.toContain('addLabel:r#7');
    expect([...github.comments.values()].join()).not.toContain('success');
    expect(github.statuses.get(A)?.state).toBe('pending');
  });

  it('repairs an interrupted reconcile from the dirty flag', async () => {
    await approve();
    github.fail('status', 100);
    github.fail('removeLabel', 100);
    github.heads.set(7, B);
    await sync(A, B);
    await service.whenIdle();
    expect(github.labels.has(LABEL)).toBe(true);

    github.fail('status', 0);
    github.fail('removeLabel', 0);
    clock += 15 * 60_000;
    service = newService();
    await service.reconcileDirty();

    expect(github.statuses.get(B)?.state).toBe('pending');
    expect(github.labels.has(LABEL)).toBe(false);
  });

  it('upserts the Approval line in the summary comment from the record', async () => {
    const summary = `${REVIEW_SUMMARY_MARKER}\n## Review Loop Summary`;
    github.comments.set(`r#7:${REVIEW_SUMMARY_MARKER}`, summary);
    const comment = () => github.comments.get(`r#7:${REVIEW_SUMMARY_MARKER}`)!;

    await approve();
    expect(comment()).toContain('**Approval:** success at `aaaaaaa`');

    const generation = await start();
    await service.whenIdle();
    expect(comment()).toContain('**Approval:** pending at `aaaaaaa`');
    await service.completePass(pr, generation, { verdict: 'needs_fixes', reviewedSha: A });
    await service.whenIdle();
    expect(comment()).toContain('**Approval:** failure at `aaaaaaa` — Review found');
    expect(comment().match(/\*\*Approval:\*\*/g)).toHaveLength(1);
  });

  it('writes no Approval line for a superseded result and retries a failed one', async () => {
    const stale = await start();
    github.heads.set(7, B);
    await sync(A, B);
    await service.completePass(pr, stale, clean(A));
    await service.whenIdle();
    expect(github.comments.size).toBe(0);

    github.fail('comment', 1);
    const generation = await start(B);
    await service.completePass(pr, generation, clean(B));
    await service.whenIdle();
    expect(github.comments.size).toBe(0);

    clock += 60_000;
    await service.reconcileDirty();
    expect(github.comments.get(`r#7:${REVIEW_SUMMARY_MARKER}`)).toContain('success');
  });

  it('replaces an existing Approval line', () => {
    expect(withApprovalLine('a\n**Approval:** old\nb', '**Approval:** new')).toBe(
      'a\n**Approval:** new\nb',
    );
  });
});

describe('ready label', () => {
  it('removes a foreign label and keeps one comment', async () => {
    await start();
    await service.whenIdle();
    github.labels.add(LABEL);

    await service.onReadyLabeled(pr, 'someone');
    await service.onReadyLabeled(pr, 'someone');
    await service.whenIdle();

    expect(github.labels.has(LABEL)).toBe(false);
    expect([...github.comments.keys()]).toEqual([`r#7:${FOREIGN_LABEL_MARKER}`]);
    expect((await state()).foreignLabelComment).toBe(1);
  });

  it('re-adds the label as Helm when the head is approved', async () => {
    await approve();

    await service.onReadyLabeled(pr, 'someone');
    await service.whenIdle();

    expect(github.labels.has(LABEL)).toBe(true);
  });

  it("keeps Helm's own label on a success record and removes it otherwise", async () => {
    await approve();
    await service.onReadyLabeled(pr, 'Helm-Operator');
    await service.whenIdle();
    expect(github.labels.has(LABEL)).toBe(true);

    await queue();
    await service.whenIdle();
    github.labels.add(LABEL);
    await service.onReadyLabeled(pr, 'helm-operator');
    await service.whenIdle();

    expect(github.labels.has(LABEL)).toBe(false);
    expect(github.comments.has(`r#7:${FOREIGN_LABEL_MARKER}`)).toBe(false);
  });
});
