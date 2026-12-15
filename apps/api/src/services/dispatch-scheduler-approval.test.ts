/**
 * Scheduler ↔ approval record (#175), with the real job store, outbox and
 * approval service; only the loop, the tracker and GitHub are fakes.
 */
import { mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product } from '@helm/shared';

const state = vi.hoisted(() => ({ jobStore: null as unknown }));

vi.mock('./index.js', () => ({
  getIssueTrackerAdapter: vi.fn(),
  getJobStore: vi.fn(async () => state.jobStore),
  getProductRegistry: vi.fn(),
  getItemStore: vi.fn(),
}));
vi.mock('./runtime-factory.js', () => ({ createRuntimeForProduct: vi.fn() }));
vi.mock('./item-service.js', () => ({ transitionItem: vi.fn() }));
vi.mock('@helm/orchestrator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@helm/orchestrator')>();
  return { ...actual, dispatchStageHandler: vi.fn(), resolveSpecialistId: vi.fn() };
});
const { mockResolveOpenPrMetadata } = vi.hoisted(() => ({ mockResolveOpenPrMetadata: vi.fn() }));
vi.mock('./github-pr.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./github-pr.js')>();
  return { ...actual, resolveOpenPrMetadata: mockResolveOpenPrMetadata };
});

import { dispatchStageHandler, resolveSpecialistId } from '@helm/orchestrator';
import { app } from '../app.js';
import { TEST_API_TOKEN } from '../test-support/operator-token.js';
import { getItemStore, getProductRegistry } from './index.js';
import { transitionItem } from './item-service.js';
import { JobStore } from './job-store.js';
import {
  closeInterruptedReviewPasses,
  persistReviewDispatchIntent,
  scheduleItemDispatch,
  sweepReviewApprovals,
} from './dispatch-scheduler.js';
import { installReviewApprovalService, ReviewApprovalService } from './review-approval.js';
import { startReviewApprovals } from './review-approval-startup.js';
import { getReviewDispatchOutbox } from './review-dispatch-outbox.js';
import { fakeReviewGitHub, type FakeReviewGitHub } from '../test-support/fake-review-github.js';

const product = {
  product: { slug: 'p', name: 'P' },
  code_repos: [{ url: 'https://github.com/o/r', default_branch: 'main', role: 'app' }],
  knowledge_repo: { url: 'https://github.com/o/k', default_branch: 'main' },
  specialists: { 'spec-writer': { runtime: 'claude_code', model: 'm' } },
  workflow: { readiness_gate: 'skip' },
} as unknown as Product;
const pr = { owner: 'o', repo: 'r', prNumber: 7 };
const [A, B] = ['a', 'b'].map((letter) => letter.repeat(40)) as [string, string];

type LoopOptions = {
  targetRevision?: string;
  onReviewHead?: (sha: string) => Promise<'proceed' | 'held'>;
  onBeforeOwnPush?: (sha: string, before: string) => Promise<void>;
  onExternalReviewDeferred?: (intent: unknown) => Promise<void>;
};
type Loop = (options: LoopOptions) => Promise<Record<string, unknown>>;

let dataRoot: string;
let jobStore: JobStore;
let github: FakeReviewGitHub;
let approvals: ReviewApprovalService;

const clean: Loop = async ({ targetRevision }) => ({
  status: 'done',
  approval: { verdict: 'clean', reviewedSha: targetRevision },
});
const runs: LoopOptions[] = [];
const transitions: Array<(transition: unknown) => Promise<unknown>> = [];

function loop(...steps: Loop[]): void {
  let call = 0;
  vi.mocked(dispatchStageHandler).mockImplementation((async (...args: unknown[]) => {
    const options = args[4] as LoopOptions;
    runs.push(options);
    transitions.push(args[3] as (transition: unknown) => Promise<unknown>);
    const step = steps[Math.min(call, steps.length - 1)]!;
    call += 1;
    return { specialistId: 'reviewer-fanout', costUsd: 0, durationMs: 0, ...(await step(options)) };
  }) as never);
}

/** A loop step that stays inside the job until `release` is called. */
function blocked(then: Loop) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const step: Loop = async (options) => {
    await gate;
    return then(options);
  };
  return { step, release };
}

const schedule = (
  input: { triggeredBy?: string; targetRevision?: string; requestId?: string } = {},
) =>
  scheduleItemDispatch({
    productSlug: 'p',
    externalId: 'LEA-1',
    specialistId: 'reviewer-fanout',
    targetRevision: input.targetRevision ?? A,
    prNumber: 7,
    triggeredBy: input.triggeredBy ?? 'webhook:impl-pr-sync',
    requestId: input.requestId,
  });

async function idle(): Promise<void> {
  await vi.waitFor(async () => {
    expect(await jobStore.listRunningJobs()).toEqual([]);
  });
  await approvals.whenIdle();
}

const record = async () => (await approvals.getApproval(pr))!;
const jobs = () => jobStore.listJobsForItem('p', 'LEA-1');
const outbox = async () => (await getReviewDispatchOutbox(dataRoot)).list();

beforeEach(async () => {
  vi.clearAllMocks();
  runs.length = 0;
  transitions.length = 0;
  dataRoot = join(tmpdir(), `helm-sched-approval-${randomUUID()}`);
  await mkdir(join(dataRoot, 'jobs'), { recursive: true });
  process.env.HELM_DATA_DIR = dataRoot;
  process.env.GITHUB_TOKEN = 'test-token';
  jobStore = new JobStore(join(dataRoot, 'jobs'));
  state.jobStore = jobStore;
  github = fakeReviewGitHub();
  github.heads.set(7, A);
  approvals = new ReviewApprovalService({ dataRoot, github: github.client, sleep: async () => {} });
  installReviewApprovalService(approvals);
  vi.mocked(getProductRegistry).mockResolvedValue([product]);
  vi.mocked(getItemStore).mockResolvedValue({
    get: vi.fn().mockResolvedValue({
      externalId: 'LEA-1',
      productSlug: 'p',
      currentStage: 'code-review',
    }),
    updateReviewLoopLedger: vi.fn(),
  } as never);
  vi.mocked(resolveSpecialistId).mockReturnValue('reviewer-fanout');
  mockResolveOpenPrMetadata.mockImplementation(async () => ({
    owner: 'o',
    repo: 'r',
    number: 7,
    headRef: 'helm/impl/LEA-1',
    headSha: github.heads.get(7),
  }));
  loop(clean);
});

afterEach(async () => {
  await idle();
  installReviewApprovalService(null);
  delete process.env.HELM_DATA_DIR;
  delete process.env.GITHUB_TOKEN;
  // A finished job's outbox replay may still be writing.
  await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

describe('review dispatch and the approval record', () => {
  it('queues, starts and completes a pass with a per-lifecycle key', async () => {
    await expect(schedule()).resolves.toMatchObject({ scheduled: true });
    await idle();

    const [job] = await jobs();
    expect(job).toMatchObject({ targetRevision: A, dedupeKey: `${A}#0#sync` });
    expect(job?.deadlineAt).toBeDefined();
    expect(runs[0]?.targetRevision).toBe(A);
    expect(await record()).toMatchObject({ state: 'success', reviewedSha: A, generation: 1 });
    expect(github.calls.indexOf(`status:pending:${A}`)).toBeGreaterThanOrEqual(0);
  });

  it('runs one pass for a redelivered sync, and a new one per explicit request', async () => {
    await schedule();
    await idle();
    await expect(schedule()).resolves.toEqual({
      scheduled: false,
      reason: 'Duplicate target revision',
    });
    expect((await record()).generation).toBe(1);

    await schedule({ triggeredBy: 'webhook:pr-decision-comment', requestId: 'decision:d1' });
    await idle();
    await expect(
      schedule({ triggeredBy: 'webhook:pr-decision-comment', requestId: 'decision:d1' }),
    ).resolves.toMatchObject({ scheduled: false });
    await schedule({ triggeredBy: 'api:dispatch' });
    await idle();

    expect((await record()).generation).toBe(3);
    expect(await jobs()).toHaveLength(3);
  });

  it('reads the PR when the caller knows neither number nor head', async () => {
    github.openPrs.set('helm/impl/LEA-1', { prNumber: 7, headSha: A });

    await scheduleItemDispatch({
      productSlug: 'p',
      externalId: 'LEA-1',
      specialistId: 'reviewer-fanout',
      triggeredBy: 'api:dispatch',
    });
    await idle();

    expect(runs[0]?.targetRevision).toBe(A);
    expect((await record()).state).toBe('success');
  });

  it('starts nothing when the PR cannot be read', async () => {
    github.fail('find', 1);

    await expect(
      scheduleItemDispatch({
        productSlug: 'p',
        externalId: 'LEA-1',
        specialistId: 'reviewer-fanout',
        triggeredBy: 'api:dispatch',
      }),
    ).resolves.toMatchObject({ scheduled: false });

    expect(await jobs()).toEqual([]);
  });

  it('holds the dispatch when pending cannot be written, and the sweep resumes it', async () => {
    github.fail('status', 100);
    await schedule();
    await idle();

    expect(dispatchStageHandler).not.toHaveBeenCalled();
    expect((await jobs())[0]).toMatchObject({ status: 'cancelled', error: 'status_write_failed' });
    expect(await outbox()).toMatchObject([{ heldForStatus: true, approvalGeneration: 1 }]);
    expect((await record()).state).toBe('pending');

    await sweepReviewApprovals();
    await idle();
    expect(dispatchStageHandler).not.toHaveBeenCalled();

    github.fail('status', 0);
    await sweepReviewApprovals();
    await vi.waitFor(async () => expect((await record()).state).toBe('success'));
    expect((await record()).generation).toBe(1);
    expect(await outbox()).toEqual([]);
  });

  it('holds a pass mid-loop and continues the same generation', async () => {
    loop(
      async ({ onBeforeOwnPush, onReviewHead }) => {
        await onBeforeOwnPush!(B, A);
        github.heads.set(7, B);
        github.fail('status', 100);
        const outcome = await onReviewHead!(B);
        return { status: 'error', approval: { verdict: outcome === 'held' ? 'held' : 'clean' } };
      },
      async ({ onReviewHead }) => {
        await expect(onReviewHead!(B)).resolves.toBe('proceed');
        return { status: 'done', approval: { verdict: 'clean', reviewedSha: B } };
      },
    );
    await schedule();
    await idle();
    expect(await record()).toMatchObject({ state: 'pending', headSha: B });
    expect(runs).toHaveLength(1);

    github.fail('status', 0);
    await sweepReviewApprovals();
    await vi.waitFor(async () => expect((await record()).state).toBe('success'));

    expect(await record()).toMatchObject({ reviewedSha: B, generation: 1 });
  });

  it('queues a new pass for a head its own last push left unreviewed', async () => {
    loop(async ({ onBeforeOwnPush }) => {
      await onBeforeOwnPush!(B, A);
      github.heads.set(7, B);
      return { status: 'done', approval: { verdict: 'missing_evidence', reviewedSha: A } };
    }, clean);

    await schedule();
    await vi.waitFor(async () => expect((await record()).state).toBe('success'));
    await idle();

    expect(runs.map((run) => run.targetRevision)).toEqual([A, B]);
    expect(await record()).toMatchObject({ reviewedSha: B, generation: 2 });
  });

  it('parks a request made during a pass and replays it when the job ends', async () => {
    const first = blocked(clean);
    loop(first.step, clean);
    await schedule();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    github.heads.set(7, B);
    await approvals.onSynchronize(pr, {
      productSlug: 'p',
      externalId: 'LEA-1',
      artifact: 'impl',
      before: A,
      after: B,
    });

    await expect(schedule({ targetRevision: B })).resolves.toMatchObject({ scheduled: false });
    // The webhook persists again: still one queued pass.
    await persistReviewDispatchIntent({
      productSlug: 'p',
      externalId: 'LEA-1',
      specialistId: 'reviewer-fanout',
      prNumber: 7,
      targetRevision: B,
      triggeredBy: 'webhook:impl-pr-sync',
    });
    expect(await record()).toMatchObject({ state: 'pending', generation: 2, headSha: B });

    first.release();
    await vi.waitFor(async () => expect((await record()).state).toBe('success'));

    expect(await record()).toMatchObject({ reviewedSha: B, generation: 2 });
    expect((await record()).superseded).toMatchObject([{ generation: 1 }]);
    expect(await outbox()).toEqual([]);
  });

  it('keeps the dispatch but rejects the request when the record cannot be written', async () => {
    const input = {
      productSlug: 'p',
      externalId: 'LEA-1',
      specialistId: 'reviewer-fanout',
      prNumber: 7,
      targetRevision: A,
      triggeredBy: 'webhook:pr-decision-comment',
    };
    const write = vi.spyOn(approvals, 'queuePass').mockRejectedValueOnce(new Error('disk full'));

    await expect(persistReviewDispatchIntent(input)).rejects.toThrow('disk full');

    expect(await outbox()).toMatchObject([{ kind: 'review_dispatch', targetRevision: A }]);
    write.mockRestore();
  });

  it('queues the live head for a delayed request that names an old one', async () => {
    github.heads.set(7, B);

    await schedule({ targetRevision: A });
    await idle();

    expect(runs[0]?.targetRevision).toBe(B);
    expect(await record()).toMatchObject({ state: 'success', headSha: B, reviewedSha: B });
    expect(github.statuses.has(A)).toBe(false);
  });

  it('trusts a head the record saw pushed while the API still lags', async () => {
    await approvals.onSynchronize(pr, {
      productSlug: 'p',
      externalId: 'LEA-1',
      artifact: 'impl',
      before: A,
      after: B,
    });

    await schedule({ targetRevision: B });
    await idle();

    expect(runs[0]?.targetRevision).toBe(B);
  });

  it('refuses its own push when the record cannot be written first', async () => {
    let refused: Promise<void> | undefined;
    loop(async ({ onBeforeOwnPush }) => {
      vi.spyOn(approvals, 'onBeforeOwnPush').mockRejectedValueOnce(new Error('disk full'));
      refused = expect(onBeforeOwnPush!(B, A)).rejects.toThrow('could not be recorded');
      await refused;
      return { status: 'error' };
    });

    await schedule();
    await idle();

    await refused;
    expect(await record()).toMatchObject({ state: 'failure', reason: 'pass_error' });
  });

  it('refuses the push of a pass that no longer owns the record', async () => {
    const first = blocked(async ({ onBeforeOwnPush }) => {
      await expect(onBeforeOwnPush!(B, A)).rejects.toThrow('no longer owns the record');
      return { status: 'error' };
    });
    loop(first.step, clean);
    await schedule();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    // A newer request takes the record while the first pass is still running.
    await persistReviewDispatchIntent({
      productSlug: 'p',
      externalId: 'LEA-1',
      specialistId: 'reviewer-fanout',
      prNumber: 7,
      targetRevision: A,
      triggeredBy: 'webhook:pr-decision-comment',
      requestId: 'decision:d2',
    });

    first.release();
    await vi.waitFor(async () => expect((await record()).state).toBe('success'));
    await idle();

    expect(await record()).toMatchObject({ generation: 2, reviewedSha: A });
    expect((await jobs()).map((job) => job.status).sort()).toEqual(['done', 'error']);
  });

  it('keeps the request id of a parked decision for its replay', async () => {
    const first = blocked(clean);
    loop(first.step, clean);
    await schedule();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    await persistReviewDispatchIntent({
      productSlug: 'p',
      externalId: 'LEA-1',
      specialistId: 'reviewer-fanout',
      prNumber: 7,
      targetRevision: A,
      triggeredBy: 'webhook:pr-decision-comment',
      requestId: 'decision:d1',
    });
    expect(await outbox()).toMatchObject([{ requestId: 'decision:d1' }]);

    first.release();
    await vi.waitFor(async () => expect(await jobs()).toHaveLength(2));
    await idle();

    await expect(
      schedule({ triggeredBy: 'webhook:pr-decision-comment', requestId: 'decision:d1' }),
    ).resolves.toMatchObject({ scheduled: false });
  });

  it('keeps the generation of a deferred pass and closes it when the wait expires', async () => {
    loop(async ({ onExternalReviewDeferred }) => {
      await onExternalReviewDeferred!({
        productSlug: 'p',
        externalId: 'LEA-1',
        specialistId: 'reviewer-fanout',
        provider: 'bugbot',
        reason: 'analysis_pending',
        prNumber: 7,
        targetRevision: A,
        maxDeferSec: 1,
      });
      return { status: 'deferred', approval: { verdict: 'deferred' } };
    });
    await schedule();
    await idle();
    expect(await outbox()).toMatchObject([{ approvalGeneration: 1 }]);
    expect((await record()).pass).toMatchObject({ closed: false });

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5_000 });
    try {
      await sweepReviewApprovals();
    } finally {
      vi.useRealTimers();
    }
    await approvals.whenIdle();

    expect(await record()).toMatchObject({ state: 'failure', reason: 'reviewer_timeout' });
    expect(github.statuses.get(A)?.state).toBe('failure');
  });

  it('abandons a pass past its deadline, frees the item and fences the late result', async () => {
    const hung = blocked(clean);
    loop(hung.step, async () => ({
      status: 'done',
      approval: { verdict: 'needs_fixes', reviewedSha: A },
    }));
    await schedule();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const [job] = await jobs();

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 4 * 60 * 60 * 1000 });
    try {
      await sweepReviewApprovals();
    } finally {
      vi.useRealTimers();
    }
    expect(await record()).toMatchObject({ state: 'failure', reason: 'pass_timeout' });
    // The hung job is still running: its loop may do nothing more.
    await expect(runs[0]!.onReviewHead!(A)).resolves.toBe('held');
    await expect(runs[0]!.onBeforeOwnPush!(B, A)).rejects.toThrow('push refused');
    await expect(transitions[0]!({ externalId: 'LEA-1', toStage: 'remediation' })).rejects.toThrow(
      'transition refused',
    );
    expect(transitionItem).not.toHaveBeenCalled();

    await schedule({ triggeredBy: 'api:dispatch' });
    await vi.waitFor(async () => expect((await record()).reason).toBe('needs_fixes'));
    hung.release();
    await vi.waitFor(async () => {
      expect(await jobStore.getJob(job!.jobId)).toMatchObject({
        status: 'error',
        lateResult: { status: 'done' },
      });
    });
    await approvals.whenIdle();

    expect(await record()).toMatchObject({ state: 'failure', reason: 'needs_fixes' });
    expect(github.statuses.get(A)?.state).toBe('failure');
  });

  it('records a job that throws as a failed pass', async () => {
    loop(async () => {
      throw new Error('boom');
    });

    await schedule();
    await idle();

    expect(await record()).toMatchObject({ state: 'failure', reason: 'pass_error' });
  });

  it('closes the passes a restart interrupted', async () => {
    const generation = await approvals.queuePass(pr, {
      productSlug: 'p',
      externalId: 'LEA-1',
      artifact: 'impl',
      specialistId: 'reviewer-fanout',
      head: A,
      dedupeKey: `${A}#0#sync`,
    });
    const job = await jobStore.createJob({
      productSlug: 'p',
      externalId: 'LEA-1',
      specialistId: 'reviewer-fanout',
    });
    await approvals.startPass(pr, generation, { jobId: job.jobId, timeoutSec: 600 });
    await jobStore.reconcileOrphanedJobs();

    await closeInterruptedReviewPasses();

    expect(await record()).toMatchObject({ state: 'failure', reason: 'pass_interrupted' });
  });

  it('records a spec review under the knowledge repo PR', async () => {
    vi.mocked(getProductRegistry).mockResolvedValue([
      { ...product, review: { early_loop: { enabled: true } } } as never,
    ]);
    vi.mocked(getItemStore).mockResolvedValue({
      get: vi.fn().mockResolvedValue({
        externalId: 'LEA-1',
        productSlug: 'p',
        currentStage: 'spec-draft',
      }),
      updateReviewLoopLedger: vi.fn(),
    } as never);
    vi.mocked(resolveSpecialistId).mockReturnValue('spec-draft-reviewer');
    github.openPrs.set('helm/spec/LEA-1', { prNumber: 9, headSha: B });
    github.heads.set(9, B);

    await scheduleItemDispatch({
      productSlug: 'p',
      externalId: 'LEA-1',
      specialistId: 'spec-draft-reviewer',
      triggeredBy: 'api:dispatch',
    });
    await idle();

    await expect(
      approvals.getApproval({ owner: 'o', repo: 'k', prNumber: 9 }),
    ).resolves.toMatchObject({ artifact: 'spec', state: 'success', reviewedSha: B });
    expect(github.labels.has('k#9')).toBe(true);
  });

  it('queues the pass for a manual dispatch through the API route', async () => {
    github.openPrs.set('helm/impl/LEA-1', { prNumber: 7, headSha: A });

    const res = await app.request('/api/products/p/items/LEA-1/dispatch', {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_API_TOKEN}` },
    });
    expect(res.status).toBe(202);
    await idle();

    expect(await record()).toMatchObject({ state: 'success', generation: 1 });
    expect((await jobs())[0]?.dedupeKey).toMatch(new RegExp(`^${A}#0#request:`));
  });

  it('refuses a manual dispatch when the PR cannot be read', async () => {
    github.fail('find', 1);

    const res = await app.request('/api/products/p/items/LEA-1/dispatch', {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_API_TOKEN}` },
    });

    expect(res.status).toBe(502);
    expect(await jobs()).toEqual([]);
  });

  it.each(['its own job', 'the job continuing it'])(
    'closes a pass a restart caught before it started, with %s',
    async (which) => {
      const dedupeKey = `${A}#0#sync`;
      const create = () =>
        jobStore.createJob({
          productSlug: 'p',
          externalId: 'LEA-1',
          specialistId: 'reviewer-fanout',
          dedupeKey,
        });
      const first = await create();
      if (which !== 'its own job') await jobStore.updateJob(first.jobId, { status: 'deferred' });
      await approvals.queuePass(pr, {
        productSlug: 'p',
        externalId: 'LEA-1',
        artifact: 'impl',
        specialistId: 'reviewer-fanout',
        head: A,
        dedupeKey,
        jobId: first.jobId,
      });
      if (which !== 'its own job') {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await create();
      }
      await jobStore.reconcileOrphanedJobs();

      await closeInterruptedReviewPasses();

      expect(await record()).toMatchObject({ state: 'failure', reason: 'pass_interrupted' });
    },
  );

  it('keeps a pass parked after an earlier interrupted job of the same request', async () => {
    const dedupeKey = `${A}#0#sync`;
    await jobStore.createJob({
      productSlug: 'p',
      externalId: 'LEA-1',
      specialistId: 'reviewer-fanout',
      dedupeKey,
    });
    await jobStore.reconcileOrphanedJobs();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await approvals.queuePass(pr, {
      productSlug: 'p',
      externalId: 'LEA-1',
      artifact: 'impl',
      specialistId: 'reviewer-fanout',
      head: A,
      dedupeKey,
    });

    await closeInterruptedReviewPasses();

    expect(await record()).toMatchObject({ state: 'pending' });
  });

  it('is installed by the server startup, which recovers and then sweeps', async () => {
    installReviewApprovalService(null);
    const started = startReviewApprovals({
      orphansReconciled: Promise.resolve(),
      github: github.client,
      intervalMs: 5,
    });

    await started.ready;
    started.stop();
    installReviewApprovalService(approvals);
  });
});
