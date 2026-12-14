import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product } from '@helm/shared';
import type { ItemTransitionFn } from '../specialists/spec-writer.js';
import type { RunGit } from '../specialists/git-helpers.js';
import { MockAgentRuntime } from '../runtimes/mock.js';
import {
  runCodeReviewLoop,
  runEarlyArtifactReviewLoop,
  formatExternalBlockersForRemediation,
  buildFindingsByKind,
} from './code-review-loop.js';

vi.mock('../specialists/reviewer-fanout.js', () => ({
  fanoutReviewers: vi.fn(),
  shouldRemediate: vi.fn(),
}));
vi.mock('../specialists/remediation.js', () => ({
  buildRemediationParams: vi.fn().mockReturnValue({
    specialistId: 'code-remediator',
    prompt: 'remediate',
    workdir: '/tmp/ws',
    productSlug: 'test',
    externalId: 'issue_1',
    permissionMode: 'bypassPermissions',
    timeoutMs: 1000,
  }),
  handleRemediationResult: vi.fn().mockResolvedValue({
    status: 'done',
    costUsd: 0.02,
    durationMs: 200,
    commentPosted: true,
    pushed: true,
    commitSha: 'sha789',
  }),
}));
vi.mock('../specialists/review-adjudicator.js', () => ({
  buildReviewAdjudicatorParams: vi.fn(),
  handleReviewAdjudicatorResult: vi.fn(),
}));
vi.mock('../specialists/code-workspace.js', () => ({
  provisionReviewerWorkspace: vi.fn().mockResolvedValue({
    workspacePath: '/tmp/ws',
    branchName: 'helm/impl/issue_1',
    artifactsPath: '/tmp/ws-artifacts',
  }),
  artifactsDirFor: vi.fn((workspacePath: string) => `${workspacePath}-artifacts`),
}));
vi.mock('../external-review/run.js', () => ({
  runExternalReviewIfConfigured: vi.fn().mockResolvedValue({
    status: 'skipped',
    reason: 'not_configured',
  }),
  parsePullRequestRef: vi.fn((prUrl: string) => {
    const match = prUrl.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (!match) return null;
    return { owner: match[1], repo: match[2], prNumber: Number(match[3]) };
  }),
}));

import { fanoutReviewers, shouldRemediate } from '../specialists/reviewer-fanout.js';
import { buildRemediationParams, handleRemediationResult } from '../specialists/remediation.js';
import {
  buildReviewAdjudicatorParams,
  handleReviewAdjudicatorResult,
} from '../specialists/review-adjudicator.js';
import { provisionReviewerWorkspace } from '../specialists/code-workspace.js';
import { fetchSpecForPlan } from '../specialists/fetch-product-context.js';
import { runExternalReviewIfConfigured } from '../external-review/run.js';
import type { ExternalReviewResult } from '../external-review/types.js';
import { postPRComment, upsertPRCommentByMarker } from '../specialists/pr-helpers.js';
import { REVIEW_LOOP_ESCALATION_MARKER } from './escalation-comment.js';
import { buildAdvisorySummaryRows, upsertReviewLoopSummaryComment } from './summary.js';
import {
  builtInFalsePositiveEntries,
  fetchFalsePositivesCatalog,
  parseFalsePositivesCatalog,
} from './false-positives.js';
import type { ReviewerFanoutResult, ReviewerResult } from '../specialists/reviewer-fanout.js';
import type {
  PersistReviewLoopLedgerFn,
  ReviewLoopLedgerEntry,
  ReviewLoopLedgerUpdate,
} from './cumulative-ledger.js';
import * as gitHelpersModule from '../specialists/git-helpers.js';
import * as fetchProductContextModule from '../specialists/fetch-product-context.js';
import * as prHelpersModule from '../specialists/pr-helpers.js';
import * as falsePositivesModule from './false-positives.js';
import * as summaryModule from './summary.js';

// Partial mocks use vi.spyOn on the real modules instead of
// vi.mock(path, importOriginal): importOriginal/importActual request the module
// under its absolute path while normal imports use the root-relative id, which
// made vitest 2.1.9 transform and rewrite the same cache file while other
// workers read it (#152). Spies are installed once, before any test runs.
const actualFetchFalsePositivesCatalog = falsePositivesModule.fetchFalsePositivesCatalog;
// Head lookups must never reach the real `gh`; default to "unresolvable" (#117).
vi.spyOn(gitHelpersModule, 'defaultRunGh').mockImplementation(async () => {
  throw new Error('gh unavailable in tests');
});
vi.spyOn(fetchProductContextModule, 'fetchSpecForPlan').mockResolvedValue(null);
vi.spyOn(prHelpersModule, 'postPRComment').mockResolvedValue(undefined);
vi.spyOn(prHelpersModule, 'upsertPRCommentByMarker').mockResolvedValue(undefined);
vi.spyOn(falsePositivesModule, 'fetchFalsePositivesCatalog').mockResolvedValue([]);
vi.spyOn(summaryModule, 'upsertReviewLoopSummaryComment').mockResolvedValue(undefined);

const PR_URL = 'https://github.com/o/r/pull/42';

const baseProduct = {
  helm_version: '0' as const,
  product: { slug: 'test', name: 'Test' },
  issue_tracker: {
    provider: 'github_projects' as const,
    org: 'o',
    project_number: 1,
    custom_field_name: 'Helm Stage',
  },
  code_repos: [{ url: 'https://github.com/o/r', default_branch: 'main', role: 'app' as const }],
  knowledge_repo: { url: 'https://github.com/o/k', default_branch: 'main' },
  workflow: {
    stages_enabled: ['code-review' as const],
    designer_gate: 'skip' as const,
    qa_gate: 'skip' as const,
    readiness_gate: 'skip' as const,
    final_stage: 'released' as const,
  },
  specialists: {
    'spec-writer': { runtime: 'claude_code' as const, model: 'm' },
    'plan-writer': { runtime: 'claude_code' as const, model: 'm' },
    implementer: { runtime: 'claude_code' as const, model: 'm' },
    'code-reviewer': { runtime: 'claude_code' as const, model: 'm' },
    'security-reviewer': { runtime: 'claude_code' as const, model: 'm' },
    'test-reviewer': { runtime: 'claude_code' as const, model: 'm' },
    'spec-remediator': { runtime: 'claude_code' as const, model: 'm' },
    'plan-remediator': { runtime: 'claude_code' as const, model: 'm' },
    'code-remediator': { runtime: 'claude_code' as const, model: 'm' },
  },
} satisfies Product;

function makeFanout(
  overrides: Partial<ReviewerFanoutResult> = {},
  findings: ReviewerResult['findings'] = { critical: 1, high: 0, medium: 0, low: 0, info: 0 },
): ReviewerFanoutResult {
  return {
    reviewerResults: [
      {
        kind: 'code',
        status: 'done',
        costUsd: 0.01,
        durationMs: 50,
        commentPosted: true,
        findings,
        commentBody: 'fix this',
      },
    ],
    prUrl: PR_URL,
    status: 'done',
    costUsd: 0.03,
    durationMs: 100,
    ...overrides,
  };
}

describe('runCodeReviewLoop', () => {
  let transition: ReturnType<typeof vi.fn>;
  let runGit: RunGit;
  let tempDirs: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    tempDirs = [];
    transition = vi.fn().mockResolvedValue({ currentStage: 'code-review' });
    runGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'clone') {
        const dest = args[args.length - 1]!;
        await mkdir(join(dest, '.git'), { recursive: true });
      }
      return { stdout: '' };
    });
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout({}, undefined));
    vi.mocked(shouldRemediate).mockReturnValue(false);
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'skipped',
      reason: 'not_configured',
    });
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue([]);
    vi.mocked(handleRemediationResult).mockResolvedValue({
      status: 'done',
      costUsd: 0.02,
      durationMs: 200,
      commentPosted: true,
      pushed: true,
      commitSha: 'sha789',
    });
  });

  afterEach(async () => {
    await Promise.all(tempDirs.map((tempDir) => rm(tempDir, { recursive: true, force: true })));
    vi.mocked(provisionReviewerWorkspace).mockResolvedValue({
      workspacePath: '/tmp/ws',
      branchName: 'helm/impl/issue_1',
      artifactsPath: '/tmp/ws-artifacts',
    });
  });

  const mediumGateProduct = (): Product => ({
    ...baseProduct,
    review: { loop: { max_cycles: 5, remediate_severity: 'medium_and_above' } },
  });

  const runLoop = (product: Product = baseProduct) =>
    runCodeReviewLoop({
      externalId: 'issue_1',
      product,
      prUrl: PR_URL,
      codeRepo: product.code_repos[0]!,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

  it('returns done on a clean fan-out with no remediation', async () => {
    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'done',
      prUrl: PR_URL,
      cyclesCompleted: 1,
    });
    expect(result.newStage).toBeUndefined();
    expect(fanoutReviewers).toHaveBeenCalledTimes(1);
    expect(transition).not.toHaveBeenCalled();
  });

  it('runs early artifact remediation without code-review stage transitions', async () => {
    vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
    vi.mocked(fanoutReviewers)
      .mockResolvedValueOnce(makeFanout())
      .mockResolvedValueOnce(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));

    const result = await runEarlyArtifactReviewLoop({
      kind: 'spec',
      externalId: 'issue_1',
      product: baseProduct,
      prUrl: PR_URL,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

    expect(result.status).toBe('done');
    expect(result.newStage).toBeUndefined();
    expect(transition).not.toHaveBeenCalled();
    expect(fanoutReviewers).toHaveBeenCalledWith(
      'issue_1',
      baseProduct,
      PR_URL,
      'token',
      expect.any(MockAgentRuntime),
      runGit,
      undefined,
      expect.objectContaining({
        selectedCodeRepo: { url: 'https://github.com/o/k', default_branch: 'main', role: 'docs' },
        selectedBranchName: 'helm/spec/issue_1',
        subsequentReviewPass: false,
      }),
    );
    expect(buildRemediationParams).toHaveBeenCalledWith(
      'issue_1',
      baseProduct,
      '/tmp/ws',
      PR_URL,
      expect.any(Map),
      undefined,
      { url: 'https://github.com/o/k', default_branch: 'main', role: 'docs' },
      'helm/spec/issue_1',
      { catalogEntries: [], stickyFindings: [] },
    );
  });

  it('returns early artifact remediation failures without transition or recovery attempts', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
    vi.mocked(handleRemediationResult).mockResolvedValue({
      status: 'error',
      costUsd: 0.02,
      durationMs: 200,
      commentPosted: false,
      pushed: false,
      error: 'remediation summary missing',
    });

    const result = await runEarlyArtifactReviewLoop({
      kind: 'spec',
      externalId: 'issue_1',
      product: baseProduct,
      prUrl: PR_URL,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

    expect(result).toMatchObject({
      status: 'error',
      prUrl: PR_URL,
      error: 'remediation summary missing',
    });
    expect(result.newStage).toBeUndefined();
    expect(transition).not.toHaveBeenCalled();
    expect(buildRemediationParams).toHaveBeenCalledOnce();
    expect(handleRemediationResult).toHaveBeenCalledTimes(2);
  });

  it('escalates when max_cycles is reached before another remediation pass', async () => {
    const product: Product = {
      ...baseProduct,
      review: { loop: { max_cycles: 1, remediate_severity: 'critical_high' } },
    };
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());

    const result = await runLoop(product);

    expect(result).toMatchObject({
      status: 'error',
      escalated: true,
      escalationReason: 'max_cycles',
      cyclesCompleted: 1,
    });
    expect(result.error).toContain('max_cycles (1)');
    expect(transition).not.toHaveBeenCalled();
  });

  it('escalates after consecutive remediation cycles with no blocker reduction', async () => {
    const product: Product = {
      ...baseProduct,
      review: {
        loop: {
          max_cycles: 10,
          stop_rule: { no_progress_cycles: 2 },
          remediate_severity: 'critical_high',
        },
      },
    };
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());

    const result = await runLoop(product);

    expect(result).toMatchObject({
      status: 'error',
      escalated: true,
      escalationReason: 'no_progress',
      cyclesCompleted: 3,
    });
    expect(result.error).toContain('no progress on blocking findings');
    expect(fanoutReviewers).toHaveBeenCalledTimes(3);
    expect(transition).toHaveBeenCalledTimes(4);
  });

  describe('cumulative cross-dispatch budget (ADR-042)', () => {
    /** Mimics ItemStore.updateReviewLoopLedger for one lane. */
    const makeLedgerStore = () => {
      const calls: { lane: string; update: ReviewLoopLedgerUpdate }[] = [];
      let entry: ReviewLoopLedgerEntry | undefined;
      return {
        calls,
        get entry() {
          return entry;
        },
        persist: vi.fn(
          ({ lane, update }: { lane: string; update: ReviewLoopLedgerUpdate }): void => {
            calls.push({ lane, update });
            entry = { ...update, updatedAt: '2026-08-13T00:00:00.000Z' };
          },
        ),
      };
    };

    const budgetedProduct = (overrides: {
      max_cycles: number;
      max_cycles_cumulative?: number;
      no_progress_cycles?: number;
    }): Product => ({
      ...baseProduct,
      review: {
        loop: {
          max_cycles: overrides.max_cycles,
          ...(overrides.max_cycles_cumulative !== undefined
            ? { max_cycles_cumulative: overrides.max_cycles_cumulative }
            : {}),
          stop_rule: { no_progress_cycles: overrides.no_progress_cycles ?? 2 },
          remediate_severity: 'critical_high',
        },
      },
    });

    const runBudgetedLoop = (
      product: Product,
      store: ReturnType<typeof makeLedgerStore>,
      ledgerEntry?: ReviewLoopLedgerEntry,
    ) =>
      runCodeReviewLoop({
        externalId: 'issue_1',
        product,
        prUrl: PR_URL,
        codeRepo: product.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        reviewLoopLedgerEntry: ledgerEntry,
        persistReviewLoopLedger: store.persist,
      });

    it('records a cumulative cycle on the code-review lane after each remediation pass', async () => {
      const store = makeLedgerStore();
      // Two remediation passes, then a clean fan-out ends the loop.
      vi.mocked(shouldRemediate)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true)
        .mockReturnValue(false);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());

      const result = await runBudgetedLoop(budgetedProduct({ max_cycles: 10 }), store);

      expect(result.status).toBe('done');
      expect(store.calls).toEqual([
        {
          lane: 'code-review',
          update: { cyclesTotal: 1, noProgressStreak: 0, bestBlockerCount: 1 },
        },
        {
          lane: 'code-review',
          update: { cyclesTotal: 2, noProgressStreak: 1, bestBlockerCount: 1 },
        },
      ]);
    });

    it('does not touch the ledger when the loop is clean', async () => {
      const store = makeLedgerStore();
      vi.mocked(shouldRemediate).mockReturnValue(false);

      const result = await runBudgetedLoop(budgetedProduct({ max_cycles: 5 }), store);

      expect(result.status).toBe('done');
      expect(store.persist).not.toHaveBeenCalled();
    });

    it('escalates when a re-dispatch exhausts the lifetime budget', async () => {
      // The bug this closes: max_cycles alone lets each manual re-dispatch start
      // a fresh burst, so an item can never reach escalation.
      const product = budgetedProduct({
        max_cycles: 3,
        max_cycles_cumulative: 4,
        no_progress_cycles: 10,
      });
      const store = makeLedgerStore();
      vi.mocked(shouldRemediate).mockReturnValue(true);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());

      const first = await runBudgetedLoop(product, store);
      expect(first).toMatchObject({
        status: 'error',
        escalated: true,
        escalationReason: 'max_cycles',
        cyclesCompleted: 3,
      });
      expect(store.entry?.cyclesTotal).toBe(2);

      // Manual re-dispatch: per-dispatch cycle restarts at 1, the ledger does not.
      const second = await runBudgetedLoop(product, store, store.entry);

      expect(second).toMatchObject({
        status: 'error',
        escalated: true,
        escalationReason: 'max_cycles_cumulative',
        cyclesCompleted: 2,
      });
      expect(second.error).toContain('max_cycles_cumulative=4');
      expect(store.entry?.escalationReason).toBe('max_cycles_cumulative');
      expect(store.entry?.escalatedAt).toBeDefined();
    });

    it('carries the no-progress streak across dispatches', async () => {
      const store = makeLedgerStore();
      vi.mocked(shouldRemediate).mockReturnValue(true);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());

      const result = await runBudgetedLoop(
        budgetedProduct({ max_cycles: 10, no_progress_cycles: 2 }),
        store,
        {
          cyclesTotal: 4,
          noProgressStreak: 1,
          bestBlockerCount: 1,
          updatedAt: '2026-08-13T00:00:00.000Z',
        },
      );

      // Streak 1 (carried) + this flat cycle = 2 → escalates on the first cycle
      // of the new dispatch instead of restarting the count.
      expect(result).toMatchObject({
        status: 'error',
        escalated: true,
        escalationReason: 'no_progress',
        cyclesCompleted: 1,
      });
      expect(result.error).toContain('spans dispatches');
      expect(store.entry?.escalationReason).toBe('no_progress');
    });

    it('posts the escalation comment on the PR for internal stop-rule exits', async () => {
      const store = makeLedgerStore();
      vi.mocked(shouldRemediate).mockReturnValue(true);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());

      await runBudgetedLoop(budgetedProduct({ max_cycles: 1 }), store);

      expect(upsertPRCommentByMarker).toHaveBeenCalledWith(
        expect.objectContaining({
          prUrl: PR_URL,
          marker: REVIEW_LOOP_ESCALATION_MARKER,
          body: expect.stringContaining('`max_cycles`'),
        }),
        undefined,
      );
      // Upsert, not append (#93) — the loop must not reach `gh pr comment` itself.
      expect(postPRComment).not.toHaveBeenCalled();
    });

    it('updates a single escalation comment when a re-dispatch escalates again', async () => {
      const product = budgetedProduct({
        max_cycles: 2,
        max_cycles_cumulative: 3,
        no_progress_cycles: 10,
      });
      const store = makeLedgerStore();
      vi.mocked(shouldRemediate).mockReturnValue(true);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());

      await runBudgetedLoop(product, store);
      await runBudgetedLoop(product, store, store.entry);

      // Two escalations, two upserts by the same marker — GitHub keeps one
      // comment, and the second call carries the newer budget state.
      const calls = vi.mocked(upsertPRCommentByMarker).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls.every(([opts]) => opts.marker === REVIEW_LOOP_ESCALATION_MARKER)).toBe(true);
      expect(calls[0]![0].body).toContain('Lifetime cycles for this lane: 1 completed');
      expect(calls[1]![0].body).toContain('Lifetime cycles for this lane: 2 completed');
      expect(calls[1]![0].body).toContain('`max_cycles_cumulative`');
      expect(postPRComment).not.toHaveBeenCalled();
    });

    it('keeps draft-artifact loops on their own lane', async () => {
      const store = makeLedgerStore();
      vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValue(false);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());

      await runEarlyArtifactReviewLoop({
        kind: 'plan',
        externalId: 'issue_1',
        product: budgetedProduct({ max_cycles: 5 }),
        prUrl: PR_URL,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        persistReviewLoopLedger: store.persist,
      });

      expect(store.calls.map((call) => call.lane)).toEqual(['plan-draft']);
    });

    const runWithLedgerWriter = (persistReviewLoopLedger: PersistReviewLoopLedgerFn) =>
      runCodeReviewLoop({
        externalId: 'issue_1',
        product: budgetedProduct({ max_cycles: 5 }),
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        persistReviewLoopLedger,
      });

    it('retries a failed ledger write once before giving up', async () => {
      vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValue(false);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
      const persist = vi
        .fn()
        .mockRejectedValueOnce(new Error('transient'))
        .mockResolvedValueOnce(undefined);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = await runWithLedgerWriter(persist);

      expect(result.status).toBe('done');
      expect(persist).toHaveBeenCalledTimes(2);
      // Second attempt succeeded — nothing to warn about.
      expect(consoleError).not.toHaveBeenCalled();
      consoleError.mockRestore();
    });

    it('survives a ledger write failure without failing the loop', async () => {
      vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValue(false);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const persist = vi.fn().mockRejectedValue(new Error('disk full'));

      const result = await runWithLedgerWriter(persist);

      expect(result.status).toBe('done');
      expect(persist).toHaveBeenCalledTimes(2);
      expect(consoleError).toHaveBeenCalled();
      consoleError.mockRestore();
    });

    it('does not reject when the escalation comment cannot be rendered or posted', async () => {
      // postEscalationCommentBestEffort must never throw — a rendering slip
      // would otherwise swallow the escalation result itself.
      vi.mocked(shouldRemediate).mockReturnValue(true);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
      vi.mocked(upsertPRCommentByMarker).mockRejectedValueOnce(new Error('GitHub 500'));

      const result = await runBudgetedLoop(budgetedProduct({ max_cycles: 1 }), makeLedgerStore());

      expect(result).toMatchObject({ escalated: true, escalationReason: 'max_cycles' });
    });
  });

  it('returns error when fan-out fails with zero reviewer results', async () => {
    vi.mocked(fanoutReviewers).mockResolvedValue({
      reviewerResults: [],
      prUrl: PR_URL,
      status: 'error',
      costUsd: 0,
      durationMs: 10,
      error: 'all reviewers failed',
    });

    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
      error: 'all reviewers failed',
    });
  });

  it('returns error when transition to remediation fails after provisioning', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
    transition.mockRejectedValueOnce(new Error('transition boom'));

    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
      newStage: 'code-review',
    });
    expect(result.error).toContain('Failed to transition to remediation');
  });

  it('returns error when remediation fails to push patches and recovers to code-review', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
    vi.mocked(handleRemediationResult).mockResolvedValue({
      status: 'error',
      costUsd: 0.02,
      durationMs: 200,
      commentPosted: false,
      pushed: false,
      error: 'push failed',
    });

    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
      newStage: 'code-review',
      error: 'push failed',
    });
    expect(transition).toHaveBeenCalledWith(
      expect.objectContaining({
        toStage: 'code-review',
        triggeredBy: 'specialist:remediation-recovery',
      }),
    );
  });

  it('succeeds when remediation succeeds on retry without redundant code-review transition', async () => {
    vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
    vi.mocked(fanoutReviewers)
      .mockResolvedValueOnce(makeFanout())
      .mockResolvedValueOnce(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));
    vi.mocked(handleRemediationResult)
      .mockResolvedValueOnce({
        status: 'error',
        costUsd: 0.02,
        durationMs: 200,
        commentPosted: false,
        pushed: false,
        error: 'push failed',
      })
      .mockResolvedValueOnce({
        status: 'done',
        costUsd: 0.02,
        durationMs: 200,
        commentPosted: true,
        pushed: true,
        commitSha: 'sha789',
      });
    transition.mockImplementation(async (input) => {
      if (input.toStage === 'code-review' && input.triggeredBy === 'specialist:remediation') {
        throw new Error('self-transition not allowed');
      }
      return { currentStage: input.toStage };
    });

    const result = await runLoop();

    expect(result.status).toBe('done');
    expect(transition).not.toHaveBeenCalledWith(
      expect.objectContaining({
        toStage: 'code-review',
        triggeredBy: 'specialist:remediation',
      }),
    );
    expect(transition).toHaveBeenCalledWith(
      expect.objectContaining({
        triggeredBy: 'specialist:remediation-recovery',
      }),
    );
  });

  it('returns augmented error when remediation fails and recovery transition fails', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
    vi.mocked(handleRemediationResult).mockResolvedValue({
      status: 'error',
      costUsd: 0.02,
      durationMs: 200,
      commentPosted: false,
      pushed: false,
      error: 'push failed',
    });
    transition.mockImplementation(async (input) => {
      if (input.triggeredBy === 'specialist:remediation-recovery') {
        throw new Error('recovery failed');
      }
      return { currentStage: input.toStage };
    });

    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
      newStage: 'remediation',
    });
    expect(result.error).toContain('push failed');
    expect(result.error).toContain('remediation-recovery also failed');
  });

  it('returns error when reviewer workspace provisioning fails', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
    vi.mocked(provisionReviewerWorkspace).mockRejectedValueOnce(new Error('clone failed'));

    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
      newStage: 'code-review',
    });
    expect(result.error).toContain('Failed to provision remediation workspace');
    expect(result.error).toContain('clone failed');
    expect(transition).not.toHaveBeenCalled();
  });

  it('preserves stage when early artifact remediation provisioning fails', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
    vi.mocked(provisionReviewerWorkspace).mockRejectedValueOnce(new Error('clone failed'));

    const result = await runEarlyArtifactReviewLoop({
      kind: 'spec',
      externalId: 'issue_1',
      product: baseProduct,
      prUrl: PR_URL,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
    });
    expect(result.newStage).toBeUndefined();
    expect(result.error).toContain('Failed to provision remediation workspace');
    expect(transition).not.toHaveBeenCalled();
  });

  it('returns error when transition back to code-review fails after remediation', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
    transition.mockImplementation(async (input) => {
      if (input.toStage === 'code-review' && input.triggeredBy === 'specialist:remediation') {
        throw new Error('back transition boom');
      }
      if (input.triggeredBy === 'specialist:remediation-recovery') {
        throw new Error('recovery also failed');
      }
      return { currentStage: input.toStage };
    });

    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
      newStage: 'remediation',
    });
    expect(result.error).toContain('Failed to transition back to code-review');
    expect(result.error).toContain('remediation-recovery also failed');
    expect(transition).toHaveBeenCalledTimes(3);
  });

  it('returns error when fan-out errored after remediation completes', async () => {
    vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
    vi.mocked(fanoutReviewers)
      .mockResolvedValueOnce(makeFanout())
      .mockResolvedValueOnce(
        makeFanout({ status: 'error', error: 'partial reviewer coverage' }, undefined),
      );

    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 2,
      newStage: 'code-review',
    });
    expect(result.error).toContain('Reviewer fan-out reported an error');
    expect(result.error).toContain('partial reviewer coverage');
  });

  it('returns error when fan-out errored during the remediation pass', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(
      makeFanout({ status: 'error', error: 'partial reviewer coverage' }),
    );

    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
      newStage: 'code-review',
    });
    expect(result.error).toContain(
      'Remediation succeeded, but the reviewer fan-out reported an error',
    );
  });

  it('escalates when external review reports escalate', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'escalate',
      reason: 'coderabbit pending_timeout',
    });

    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'error',
      escalated: true,
      escalationReason: 'external_escalate',
      cyclesCompleted: 1,
    });
    expect(result.error).toContain('coderabbit pending_timeout');
    expect(upsertPRCommentByMarker).toHaveBeenCalledTimes(1);
    expect(vi.mocked(upsertPRCommentByMarker).mock.calls[0]![0].marker).toBe(
      REVIEW_LOOP_ESCALATION_MARKER,
    );
  });

  it('defers analysis-pending external review without posting escalation', async () => {
    const product = {
      ...baseProduct,
      review: {
        external: {
          provider: 'coderabbit',
          max_defer_sec: 600,
        },
      },
    } as Product;
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'deferred',
      reason: 'analysis_pending',
      providerReason: 'pending_timeout',
    });
    const onExternalReviewDeferred = vi.fn();

    const result = await runCodeReviewLoop({
      externalId: 'issue_1',
      product,
      prUrl: PR_URL,
      codeRepo: product.code_repos[0]!,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
      targetRevision: 'sha-42',
      onExternalReviewDeferred,
    });

    expect(result).toMatchObject({
      status: 'deferred',
      cyclesCompleted: 1,
      deferredExternalReview: {
        productSlug: 'test',
        externalId: 'issue_1',
        specialistId: 'reviewer-fanout',
        provider: 'coderabbit',
        reason: 'analysis_pending',
        providerReason: 'pending_timeout',
        prNumber: 42,
        targetRevision: 'sha-42',
        maxDeferSec: 600,
      },
    });
    expect(onExternalReviewDeferred).toHaveBeenCalledWith(result.deferredExternalReview);
    expect(upsertPRCommentByMarker).not.toHaveBeenCalled();
    expect(postPRComment).not.toHaveBeenCalled();
  });

  it('fails deferred external review when the target revision is missing', async () => {
    const product = {
      ...baseProduct,
      review: {
        external: {
          provider: 'coderabbit',
          max_defer_sec: 600,
        },
      },
    } as Product;
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'deferred',
      reason: 'analysis_pending',
    });
    const onExternalReviewDeferred = vi.fn();

    const result = await runCodeReviewLoop({
      externalId: 'issue_1',
      product,
      prUrl: PR_URL,
      codeRepo: product.code_repos[0]!,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
      onExternalReviewDeferred,
    });

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
      error: 'External review deferred but target revision was not recorded',
    });
    expect(onExternalReviewDeferred).not.toHaveBeenCalled();
  });

  it('fails deferred external review when intent persistence fails', async () => {
    const product = {
      ...baseProduct,
      review: {
        external: {
          provider: 'coderabbit',
          max_defer_sec: 600,
        },
      },
    } as Product;
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'deferred',
      reason: 'analysis_pending',
    });
    const onExternalReviewDeferred = vi.fn().mockRejectedValue(new Error('outbox unavailable'));

    const result = await runCodeReviewLoop({
      externalId: 'issue_1',
      product,
      prUrl: PR_URL,
      codeRepo: product.code_repos[0]!,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
      targetRevision: 'sha-42',
      onExternalReviewDeferred,
    });

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
      error: 'External review deferred but intent persistence failed: outbox unavailable',
    });
    expect(onExternalReviewDeferred).toHaveBeenCalledTimes(1);
  });

  it('persists the draft reviewer identity when early artifact review defers', async () => {
    const product = {
      ...baseProduct,
      review: {
        early_loop: { enabled: true },
        external: {
          provider: 'coderabbit',
          max_defer_sec: 600,
        },
      },
    } as Product;
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'deferred',
      reason: 'analysis_pending',
      providerReason: 'pending_timeout',
    });
    const onExternalReviewDeferred = vi.fn();

    const result = await runEarlyArtifactReviewLoop({
      kind: 'plan',
      externalId: 'issue_1',
      product,
      prUrl: 'https://github.com/o/k/pull/7',
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
      targetRevision: 'sha-42',
      onExternalReviewDeferred,
    });

    expect(result).toMatchObject({
      status: 'deferred',
      deferredExternalReview: {
        productSlug: 'test',
        externalId: 'issue_1',
        specialistId: 'plan-draft-reviewer',
        provider: 'coderabbit',
        reason: 'analysis_pending',
        prNumber: 7,
        targetRevision: 'sha-42',
      },
    });
    expect(onExternalReviewDeferred).toHaveBeenCalledWith(result.deferredExternalReview);
  });

  // LEA-258: the provider can finish, and GitHub can deliver readiness, while
  // the loop is still inside its first poll. Parking the intent before the poll
  // is what gives that webhook something to match.
  describe('head changes during external review (#117)', () => {
    const SHA_A = 'a'.repeat(40);
    const SHA_B = 'b'.repeat(40);
    const externalProduct = (): Product =>
      ({
        ...baseProduct,
        review: { external: { provider: 'local-ai-reviewer', max_defer_sec: 600 } },
      }) as Product;
    const unavailable = {
      status: 'skipped',
      reason: 'unavailable',
      providerReason: 'head_mismatch',
    } as const;
    const clean = { status: 'clean', blockers: [], advisories: [] } satisfies ExternalReviewResult;
    const heads = (...shas: string[]) => {
      const queue = [...shas];
      return vi.fn(async () => ({ stdout: `${queue.length > 1 ? queue.shift() : queue[0]}\n` }));
    };
    const run = (overrides: Partial<Parameters<typeof runCodeReviewLoop>[0]> = {}) => {
      const product = externalProduct();
      return runCodeReviewLoop({
        externalId: 'issue_1',
        product,
        prUrl: PR_URL,
        codeRepo: product.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        sleep: async () => {},
        targetRevision: SHA_A,
        ...overrides,
      });
    };

    it('retries on the new head without escalating when the head moved mid-review', async () => {
      vi.mocked(runExternalReviewIfConfigured)
        .mockResolvedValueOnce(unavailable)
        .mockResolvedValueOnce(clean);
      // Pre-pass lookup sees A; after the failed attempt the head is B.
      const runGh = heads(SHA_A, SHA_B, SHA_B);

      const result = await run({ runGh });

      expect(result.status).toBe('done');
      expect(result.escalated).toBeUndefined();
      const calls = vi.mocked(runExternalReviewIfConfigured).mock.calls;
      expect(calls.map((c) => c[3])).toEqual([SHA_A, SHA_B]);
    });

    it('reviews the current head after remediation pushed a new commit', async () => {
      vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue(clean);
      const runGh = heads(SHA_B);

      await run({ runGh });

      const calls = vi.mocked(runExternalReviewIfConfigured).mock.calls;
      expect(calls.every((c) => c[3] === SHA_B)).toBe(true);
    });

    it('parks the deferred intent on the new head and clears the superseded one', async () => {
      vi.mocked(runExternalReviewIfConfigured)
        .mockResolvedValueOnce(unavailable)
        .mockResolvedValueOnce({ status: 'deferred', reason: 'analysis_pending' });
      const onExternalReviewPending = vi.fn();
      const onExternalReviewSettled = vi.fn();
      const onExternalReviewDeferred = vi.fn();

      const result = await run({
        runGh: heads(SHA_A, SHA_B, SHA_B),
        onExternalReviewPending,
        onExternalReviewSettled,
        onExternalReviewDeferred,
      });

      expect(result.status).toBe('deferred');
      expect(onExternalReviewPending).toHaveBeenCalledWith(
        expect.objectContaining({ targetRevision: SHA_A }),
      );
      expect(onExternalReviewSettled).toHaveBeenCalledWith(
        expect.objectContaining({ targetRevision: SHA_A }),
      );
      expect(onExternalReviewDeferred).toHaveBeenCalledWith(
        expect.objectContaining({ targetRevision: SHA_B }),
      );
    });

    it('stops retrying after the bound and applies the normal stop rule', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue(unavailable);
      // The head moves on every lookup, so every attempt is superseded.
      let n = 0;
      const runGh = vi.fn(async () => ({
        stdout: `${(0x1000 + n++).toString(16).padStart(40, '0')}
`,
      }));

      const result = await run({ runGh });

      expect(result.escalated).toBe(true);
      expect(result.escalationReason).toBe('external_repeated_skip');
    });

    it('never accepts a clean verdict for a superseded head after retries are spent', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue(clean);
      let n = 0;
      const runGh = vi.fn(async () => ({
        stdout: `${(0x1000 + n++).toString(16).padStart(40, '0')}
`,
      }));

      const result = await run({ runGh });

      expect(result.status).toBe('error');
      expect(result.escalationReason).toBe('external_repeated_skip');
    });

    it('moves the parked intent to the new head before the retry poll starts', async () => {
      const order: string[] = [];
      vi.mocked(runExternalReviewIfConfigured).mockImplementation(async (...args) => {
        order.push(`poll:${args[3]}`);
        return order.length === 1 ? unavailable : clean;
      });
      const onExternalReviewPending = vi.fn(
        async (i) => void order.push(`park:${i.targetRevision}`),
      );
      const onExternalReviewSettled = vi.fn(
        async (i) => void order.push(`clear:${i.targetRevision}`),
      );

      await run({
        runGh: heads(SHA_A, SHA_B, SHA_B),
        onExternalReviewPending,
        onExternalReviewSettled,
        onExternalReviewDeferred: vi.fn(),
      });

      expect(order.slice(0, 5)).toEqual([
        `park:${SHA_A}`,
        `poll:${SHA_A}`,
        `clear:${SHA_A}`,
        `park:${SHA_B}`,
        `poll:${SHA_B}`,
      ]);
    });

    it('does not hang on a stalled head lookup and uses the recorded revision', async () => {
      vi.useFakeTimers();
      try {
        vi.mocked(runExternalReviewIfConfigured).mockResolvedValue(clean);
        const runGh = vi.fn(() => new Promise<{ stdout: string }>(() => {}));

        const pending = run({ runGh });
        await vi.advanceTimersByTimeAsync(60_000);
        const result = await pending;

        expect(result.status).toBe('done');
        expect(vi.mocked(runExternalReviewIfConfigured).mock.calls[0]![3]).toBe(SHA_A);
      } finally {
        vi.useRealTimers();
      }
    });

    it('skips head lookups and keeps not_configured when external review is disabled', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'skipped',
        reason: 'not_configured',
      });
      const runGh = vi.fn(async () => ({ stdout: `${SHA_B}\n` }));

      const result = await run({ runGh });

      expect(result.status).toBe('done');
      expect(result.escalated).toBeUndefined();
      expect(runExternalReviewIfConfigured).toHaveBeenCalledTimes(1);
    });

    it('still escalates a real reviewer failure when the head is unchanged', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'escalate',
        reason: 'provider_error',
      });

      const result = await run({ runGh: heads(SHA_A) });

      expect(result.escalated).toBe(true);
      expect(result.escalationReason).toBe('external_escalate');
      expect(runExternalReviewIfConfigured).toHaveBeenCalledTimes(1);
    });

    it('falls back to the recorded revision when the head cannot be resolved', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue(clean);
      const runGh = vi.fn(async () => {
        throw new Error('gh failed');
      });

      const result = await run({ runGh });

      expect(result.status).toBe('done');
      expect(vi.mocked(runExternalReviewIfConfigured).mock.calls[0]![3]).toBe(SHA_A);
    });
  });

  describe('provisional pending external-review intent', () => {
    const externalProduct = (): Product =>
      ({
        ...baseProduct,
        review: { external: { provider: 'coderabbit', max_defer_sec: 600 } },
      }) as Product;

    const runWithHooks = (
      overrides: Partial<Parameters<typeof runCodeReviewLoop>[0]> = {},
      product: Product = externalProduct(),
    ) =>
      runCodeReviewLoop({
        externalId: 'issue_1',
        product,
        prUrl: PR_URL,
        codeRepo: product.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        targetRevision: 'sha-42',
        ...overrides,
      });

    it('parks the intent before the first provider poll', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'deferred',
        reason: 'analysis_pending',
        providerReason: 'pending_timeout',
      });
      const onExternalReviewPending = vi.fn();

      await runWithHooks({ onExternalReviewPending, onExternalReviewDeferred: vi.fn() });

      expect(onExternalReviewPending).toHaveBeenCalledTimes(1);
      expect(onExternalReviewPending).toHaveBeenCalledWith({
        productSlug: 'test',
        externalId: 'issue_1',
        specialistId: 'reviewer-fanout',
        provider: 'coderabbit',
        reason: 'analysis_pending',
        providerReason: undefined,
        prNumber: 42,
        targetRevision: 'sha-42',
        maxDeferSec: 600,
      });
      // The park has to land before the poll, or the window it closes is still open.
      expect(onExternalReviewPending.mock.invocationCallOrder[0]!).toBeLessThan(
        vi.mocked(runExternalReviewIfConfigured).mock.invocationCallOrder[0]!,
      );
    });

    it('keeps the parked intent and upserts it into the same slot on defer', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'deferred',
        reason: 'analysis_pending',
        providerReason: 'pending_timeout',
      });
      const onExternalReviewPending = vi.fn();
      const onExternalReviewSettled = vi.fn();
      const onExternalReviewDeferred = vi.fn();

      const result = await runWithHooks({
        onExternalReviewPending,
        onExternalReviewSettled,
        onExternalReviewDeferred,
      });

      expect(result.status).toBe('deferred');
      expect(onExternalReviewSettled).not.toHaveBeenCalled();
      // Same identity as the provisional row — only the provider reason is new.
      expect(onExternalReviewDeferred).toHaveBeenCalledWith({
        ...onExternalReviewPending.mock.calls[0]![0],
        providerReason: 'pending_timeout',
      });
    });

    it('clears the parked intent when external review completes without deferring', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'clean',
        blockers: [],
        advisories: [],
      });
      const onExternalReviewPending = vi.fn();
      const onExternalReviewSettled = vi.fn();

      const result = await runWithHooks({ onExternalReviewPending, onExternalReviewSettled });

      expect(result.status).toBe('done');
      expect(onExternalReviewSettled).toHaveBeenCalledWith(
        onExternalReviewPending.mock.calls[0]![0],
      );
    });

    it('clears the parked intent when external review escalates', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'escalate',
        reason: 'coderabbit pending_timeout',
      });
      const onExternalReviewSettled = vi.fn();

      const result = await runWithHooks({
        onExternalReviewPending: vi.fn(),
        onExternalReviewSettled,
      });

      expect(result).toMatchObject({ status: 'error', escalationReason: 'external_escalate' });
      expect(onExternalReviewSettled).toHaveBeenCalledTimes(1);
    });

    it('does not park an intent when the review identity is incomplete', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'deferred',
        reason: 'analysis_pending',
      });
      const onExternalReviewPending = vi.fn();

      const result = await runWithHooks({
        targetRevision: undefined,
        onExternalReviewPending,
        onExternalReviewDeferred: vi.fn(),
      });

      expect(onExternalReviewPending).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        status: 'error',
        error: 'External review deferred but target revision was not recorded',
      });
    });

    it('does not fail the pass when parking the provisional intent throws', async () => {
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'clean',
        blockers: [],
        advisories: [],
      });
      const onExternalReviewPending = vi.fn().mockRejectedValue(new Error('outbox unavailable'));

      const result = await runWithHooks({ onExternalReviewPending });

      expect(onExternalReviewPending).toHaveBeenCalledTimes(1);
      expect(result.status).toBe('done');
    });
  });

  it('escalates after repeated external skips', async () => {
    const product: Product = {
      ...baseProduct,
      review: {
        external: {
          provider: 'coderabbit',
        },
        loop: {
          max_cycles: 5,
          stop_rule: { no_progress_cycles: 2 },
          remediate_severity: 'critical_high',
        },
      },
    };
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'skipped',
      reason: 'unavailable',
    });
    const result = await runCodeReviewLoop({
      externalId: 'issue_1',
      product,
      prUrl: PR_URL,
      codeRepo: product.code_repos[0]!,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
      sleep: async () => {},
    });

    expect(result).toMatchObject({
      status: 'error',
      escalated: true,
      escalationReason: 'external_repeated_skip',
    });
    expect(runExternalReviewIfConfigured).toHaveBeenCalledTimes(2);
  });

  it('remediates external needs_fixes and re-runs internal fanout instead of returning done', async () => {
    vi.mocked(fanoutReviewers)
      .mockResolvedValueOnce(
        makeFanout({
          reviewerResults: [
            {
              kind: 'code',
              status: 'done',
              costUsd: 0.01,
              durationMs: 50,
              commentPosted: true,
              findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
              commentBody: 'fix this',
            },
            {
              kind: 'security',
              status: 'done',
              costUsd: 0.01,
              durationMs: 50,
              commentPosted: true,
              findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
              commentBody: 'SQL injection risk',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));

    vi.mocked(runExternalReviewIfConfigured)
      .mockResolvedValueOnce({
        status: 'needs_fixes',
        blockers: [
          {
            id: 'ext-1',
            severity: 'high',
            blocking: true,
            summary: 'External blocker',
            path: 'src/a.ts',
          },
        ],
        advisories: [],
      })
      .mockResolvedValueOnce({ status: 'skipped', reason: 'not_configured' });

    const result = await runLoop();

    expect(result.status).toBe('done');
    expect(fanoutReviewers).toHaveBeenCalledTimes(2);
    expect(transition).toHaveBeenCalledTimes(2);
    expect(buildRemediationParams).toHaveBeenCalledWith(
      'issue_1',
      baseProduct,
      '/tmp/ws',
      PR_URL,
      expect.any(Map),
      undefined,
      baseProduct.code_repos[0],
      undefined,
      { catalogEntries: [], stickyFindings: [] },
    );
    const findingsByKind = vi.mocked(buildRemediationParams).mock.calls.at(-1)![4] as Map<
      string,
      string
    >;
    expect(findingsByKind.get('code')).toContain('External blocker');
    expect(findingsByKind.get('code')).toContain('src/a.ts');
    expect(findingsByKind.get('code')).toContain('fix this');
    expect(findingsByKind.get('security')).toBe('SQL injection risk');
  });

  it('returns error when external needs_fixes remediation fails', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'needs_fixes',
      blockers: [{ id: 'ext-1', severity: 'high', blocking: true, summary: 'External blocker' }],
      advisories: [],
    });
    vi.mocked(handleRemediationResult).mockResolvedValue({
      status: 'error',
      costUsd: 0.02,
      durationMs: 200,
      commentPosted: false,
      pushed: false,
      error: 'external remediation failed',
    });

    const result = await runLoop();

    expect(result).toMatchObject({
      status: 'error',
      cyclesCompleted: 1,
      newStage: 'code-review',
      error: 'external remediation failed',
    });
  });

  it('posts Review Loop Summary on clean exit with external advisories', async () => {
    const product: Product = {
      ...baseProduct,
      review: {
        external: {
          provider: 'coderabbit',
        },
      },
    };
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'clean',
      blockers: [],
      advisories: [
        {
          id: 'adv-1',
          severity: 'low',
          blocking: false,
          summary: 'Weak test coverage on summary module',
        },
      ],
    });

    const result = await runLoop(product);

    expect(result.status).toBe('done');
    expect(upsertReviewLoopSummaryComment).toHaveBeenCalledWith(
      expect.objectContaining({
        prUrl: PR_URL,
        cyclesCompleted: 1,
        externalProvider: 'coderabbit',
        stage: 'code-review',
        advisories: expect.arrayContaining([
          expect.objectContaining({ id: 'adv-1', summary: 'Weak test coverage on summary module' }),
        ]),
      }),
    );
  });

  it('routes early artifact advisories through draft-stage false-positive disposition', async () => {
    const builtInCatalog = builtInFalsePositiveEntries();
    const product: Product = {
      ...baseProduct,
      review: {
        early_loop: { enabled: true },
        external: {
          provider: 'coderabbit',
        },
      },
    };
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(builtInCatalog);
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'clean',
      blockers: [],
      advisories: [
        {
          id: 'adv-sequential',
          severity: 'low',
          blocking: false,
          summary: 'pair-spec-and-plan-files',
        },
      ],
    });

    const result = await runEarlyArtifactReviewLoop({
      kind: 'spec',
      externalId: 'issue_1',
      product,
      prUrl: 'https://github.com/o/k/pull/7',
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

    expect(result.status).toBe('done');
    expect(fanoutReviewers).toHaveBeenCalledWith(
      'issue_1',
      product,
      'https://github.com/o/k/pull/7',
      'token',
      expect.any(MockAgentRuntime),
      runGit,
      undefined,
      expect.objectContaining({
        selectedCodeRepo: { url: 'https://github.com/o/k', default_branch: 'main', role: 'docs' },
        selectedBranchName: 'helm/spec/issue_1',
        subsequentReviewPass: false,
      }),
    );
    expect(upsertReviewLoopSummaryComment).toHaveBeenCalledWith(
      expect.objectContaining({
        prUrl: 'https://github.com/o/k/pull/7',
        stage: 'spec-draft',
        catalog: builtInCatalog,
        advisories: [
          expect.objectContaining({
            id: 'adv-sequential',
            summary: 'pair-spec-and-plan-files',
          }),
        ],
      }),
    );
    const summaryInput = vi.mocked(upsertReviewLoopSummaryComment).mock.calls.at(-1)![0];
    expect(summaryInput).toEqual(
      expect.objectContaining({
        cyclesCompleted: 1,
        externalProvider: 'coderabbit',
        stage: 'spec-draft',
        advisories: [
          expect.objectContaining({
            id: 'adv-sequential',
            severity: 'low',
            blocking: false,
            summary: 'pair-spec-and-plan-files',
          }),
        ],
        catalog: expect.arrayContaining([
          expect.objectContaining({
            pattern: 'pair-spec-and-plan-files',
            appliesTo: ['spec-draft', 'plan-draft'],
          }),
        ]),
      }),
    );
    expect(
      buildAdvisorySummaryRows(
        summaryInput.advisories,
        summaryInput.catalog,
        summaryInput.stage,
      )[0],
    ).toMatchObject({
      disposition: 'Rejected',
      rationale:
        'Draft artifact review may see only one side of the spec/plan pair before the operator merges the current artifact PR.',
    });
  });

  it('routes plan-draft advisories through draft-stage false-positive disposition', async () => {
    const builtInCatalog = builtInFalsePositiveEntries();
    const product: Product = {
      ...baseProduct,
      review: {
        early_loop: { enabled: true },
        external: {
          provider: 'coderabbit',
        },
      },
    };
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(builtInCatalog);
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'clean',
      blockers: [],
      advisories: [
        {
          id: 'adv-sequential',
          severity: 'low',
          blocking: false,
          summary: 'pair-spec-and-plan-files',
        },
      ],
    });

    const result = await runEarlyArtifactReviewLoop({
      kind: 'plan',
      externalId: 'issue_1',
      product,
      prUrl: 'https://github.com/o/k/pull/7',
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

    expect(result.status).toBe('done');
    expect(upsertReviewLoopSummaryComment).toHaveBeenCalledWith(
      expect.objectContaining({
        prUrl: 'https://github.com/o/k/pull/7',
        stage: 'plan-draft',
        catalog: builtInCatalog,
        advisories: [
          expect.objectContaining({
            id: 'adv-sequential',
            summary: 'pair-spec-and-plan-files',
          }),
        ],
      }),
    );
  });

  it.each([
    { kind: 'spec' as const, stage: 'spec-draft' as const, path: 'specs/issue_1.md' },
    { kind: 'plan' as const, stage: 'plan-draft' as const, path: 'plans/issue_1.md' },
  ])(
    'suppresses pair-spec-and-plan-files through the real fetched catalog merge for $stage',
    async ({ kind, stage, path }) => {
      vi.mocked(fetchFalsePositivesCatalog).mockImplementation(actualFetchFalsePositivesCatalog);
      const fetchFn = vi.fn(async () => {
        return new Response(
          [
            '# Code-review false positives',
            '',
            '---',
            '',
            '## Remote-only pattern',
            '',
            '**Pattern:** remote-only-pattern',
            '',
            '**Applies to:** code-review',
            '',
            "**Why it's a false positive:** Remote catalog entries are merged with built-ins.",
            '',
          ].join('\n'),
          { status: 200 },
        );
      }) as typeof fetch;
      const product: Product = {
        ...baseProduct,
        review: {
          early_loop: { enabled: true },
          external: {
            provider: 'coderabbit',
          },
        },
      };
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'needs_fixes',
        blockers: [
          {
            id: `adv-pair-${kind}`,
            severity: 'high',
            blocking: true,
            summary: 'pair-spec-and-plan-files sequencing',
            path,
          },
        ],
        advisories: [],
      });

      const result = await runEarlyArtifactReviewLoop({
        kind,
        externalId: 'issue_1',
        product,
        prUrl: 'https://github.com/o/k/pull/7',
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        fetchFn,
      });

      expect(result.status).toBe('done');
      expect(fetchFn).toHaveBeenCalledWith(
        'https://raw.githubusercontent.com/o/k/main/false-positives.md',
        { headers: { Authorization: 'Bearer token' } },
      );
      expect(buildRemediationParams).not.toHaveBeenCalled();
      expect(handleRemediationResult).not.toHaveBeenCalled();
      expect(upsertReviewLoopSummaryComment).toHaveBeenCalledWith(
        expect.objectContaining({
          prUrl: 'https://github.com/o/k/pull/7',
          stage,
          advisories: [
            expect.objectContaining({
              id: `adv-pair-${kind}`,
              summary: 'pair-spec-and-plan-files sequencing',
              blocking: false,
            }),
          ],
          catalog: expect.arrayContaining([
            expect.objectContaining({
              pattern: 'pair-spec-and-plan-files',
              appliesTo: ['spec-draft', 'plan-draft'],
              source: 'built-in',
            }),
            expect.objectContaining({
              pattern: 'remote-only-pattern',
              source: 'remote',
            }),
          ]),
        }),
      );
    },
  );

  it.each([
    {
      kind: 'spec' as const,
      summary: 'plan file is missing while spec remains in spec-draft',
    },
    {
      kind: 'plan' as const,
      summary: 'pair-spec-and-plan-files sequencing',
    },
    {
      kind: 'plan' as const,
      summary: 'spec file is missing while plan remains in plan-draft',
    },
  ])(
    'suppresses sequential $kind-draft reviewer findings before remediation',
    async ({ kind, summary }) => {
      const builtInCatalog = builtInFalsePositiveEntries();
      vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(builtInCatalog);
      vi.mocked(fanoutReviewers).mockResolvedValue(
        makeFanout(
          {
            prUrl: 'https://github.com/o/k/pull/7',
            reviewerResults: [
              {
                kind: 'code',
                status: 'done',
                costUsd: 0.01,
                durationMs: 50,
                commentPosted: true,
                findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
                commentBody: `# Code Review\n\n## Findings\n- **HIGH** · ${summary}\n\n## Status\nCHANGES_REQUESTED`,
              },
            ],
          },
          undefined,
        ),
      );
      vi.mocked(shouldRemediate).mockImplementation((results) =>
        results.some(
          (result) =>
            result.findings !== undefined &&
            result.findings.critical + result.findings.high + result.findings.medium > 0,
        ),
      );

      const result = await runEarlyArtifactReviewLoop({
        kind,
        externalId: 'issue_1',
        product: baseProduct,
        prUrl: 'https://github.com/o/k/pull/7',
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      expect(result.status).toBe('done');
      expect(shouldRemediate).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            findings: { critical: 0, high: 0, medium: 0, low: 0, info: 1 },
            commentBody: expect.stringContaining('Catalogued false positive'),
          }),
        ],
        'critical_high',
      );
      expect(buildRemediationParams).not.toHaveBeenCalled();
      expect(handleRemediationResult).not.toHaveBeenCalled();
    },
  );

  it('rewrites early artifact review status after suppressing catalogued findings', async () => {
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(builtInFalsePositiveEntries());
    let transformedBody = '';
    vi.mocked(fanoutReviewers).mockImplementationOnce(async (...args) => {
      const transformReviewComment = args[7]?.transformReviewComment;
      expect(transformReviewComment).toBeTypeOf('function');
      const transformed = await transformReviewComment!({
        kind: 'code',
        reviewContent: [
          '# Code Review',
          '',
          '## Findings',
          '- **HIGH** · pair-spec-and-plan-files sequencing',
          '',
          '## Status',
          'CHANGES_REQUESTED',
        ].join('\n'),
        findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      });
      transformedBody = transformed.reviewContent;
      return makeFanout(
        {
          prUrl: 'https://github.com/o/k/pull/7',
          reviewerResults: [
            {
              kind: 'code',
              status: 'done',
              costUsd: 0.01,
              durationMs: 50,
              commentPosted: true,
              findings: transformed.findings,
              commentBody: transformed.reviewContent,
            },
          ],
        },
        undefined,
      );
    });

    const result = await runEarlyArtifactReviewLoop({
      kind: 'spec',
      externalId: 'issue_1',
      product: baseProduct,
      prUrl: 'https://github.com/o/k/pull/7',
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

    expect(result.status).toBe('done');
    expect(transformedBody).toContain('**INFO** · Catalogued false positive');
    expect(transformedBody).toContain('## Status\nAPPROVED');
    expect(transformedBody).not.toContain('## Status\nCHANGES_REQUESTED');
    expect(shouldRemediate).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          findings: { critical: 0, high: 0, medium: 0, low: 0, info: 1 },
          commentBody: expect.stringContaining('## Status\nAPPROVED'),
        }),
      ],
      'critical_high',
    );
  });

  it('does not rewrite early-artifact status when no catalog entry matches', async () => {
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(builtInFalsePositiveEntries());
    let transformedBody = '';
    vi.mocked(fanoutReviewers).mockImplementationOnce(async (...args) => {
      const transformReviewComment = args[7]?.transformReviewComment;
      expect(transformReviewComment).toBeTypeOf('function');
      const transformed = await transformReviewComment!({
        kind: 'code',
        reviewContent: [
          '# Code Review',
          '',
          '## Findings',
          '- **HIGH** · totally novel domain finding',
          '',
          '## Status',
          'CHANGES_REQUESTED',
        ].join('\n'),
        // Counts already zero (e.g. only info-level findings were tallied upstream)
        // yet Status still says CHANGES_REQUESTED — must not flip to APPROVED.
        findings: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
      });
      transformedBody = transformed.reviewContent;
      return makeFanout(
        {
          prUrl: 'https://github.com/o/k/pull/7',
          reviewerResults: [
            {
              kind: 'code',
              status: 'done',
              costUsd: 0.01,
              durationMs: 50,
              commentPosted: true,
              findings: transformed.findings,
              commentBody: transformed.reviewContent,
            },
          ],
        },
        undefined,
      );
    });

    const result = await runEarlyArtifactReviewLoop({
      kind: 'spec',
      externalId: 'issue_1',
      product: baseProduct,
      prUrl: 'https://github.com/o/k/pull/7',
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

    expect(result.status).toBe('done');
    expect(transformedBody).toContain('- **HIGH** · totally novel domain finding');
    expect(transformedBody).toContain('## Status\nCHANGES_REQUESTED');
    expect(transformedBody).not.toContain('## Status\nAPPROVED');
    expect(transformedBody).not.toContain('Catalogued false positive');
  });

  it('still remediates a sequential-artifact-looking reviewer finding in code-review mode', async () => {
    const builtInCatalog = builtInFalsePositiveEntries();
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(builtInCatalog);
    vi.mocked(fanoutReviewers)
      .mockResolvedValueOnce(
        makeFanout(
          {
            reviewerResults: [
              {
                kind: 'code',
                status: 'done',
                costUsd: 0.01,
                durationMs: 50,
                commentPosted: true,
                findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
                commentBody:
                  '# Code Review\n\n## Findings\n- **HIGH** · pair-spec-and-plan-files sequencing\n\n## Status\nCHANGES_REQUESTED',
              },
            ],
          },
          undefined,
        ),
      )
      .mockResolvedValueOnce(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));
    vi.mocked(shouldRemediate).mockImplementation((results) =>
      results.some(
        (result) =>
          result.findings !== undefined &&
          result.findings.critical + result.findings.high + result.findings.medium > 0,
      ),
    );

    const result = await runCodeReviewLoop({
      externalId: 'issue_1',
      product: baseProduct,
      prUrl: PR_URL,
      codeRepo: baseProduct.code_repos[0]!,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

    expect(result.status).toBe('done');
    expect(shouldRemediate).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
          commentBody: expect.stringContaining('**HIGH** · pair-spec-and-plan-files sequencing'),
        }),
      ],
      'critical_high',
    );
    expect(buildRemediationParams).toHaveBeenCalled();
    const findingsByKind = vi.mocked(buildRemediationParams).mock.calls[0]![4] as Map<
      string,
      string
    >;
    expect(findingsByKind.get('code')).toContain('pair-spec-and-plan-files sequencing');
  });

  it.each([
    {
      kind: 'spec' as const,
      id: 'adv-plan-missing',
      summary: 'plan file is missing while spec remains in spec-draft',
    },
    {
      kind: 'plan' as const,
      id: 'adv-pair-sequencing',
      summary: 'pair-spec-and-plan-files sequencing',
    },
    {
      kind: 'plan' as const,
      id: 'adv-spec-missing',
      summary: 'spec file is missing while plan remains in plan-draft',
    },
  ])(
    'suppresses sequential $kind-draft external blockers before remediation',
    async ({ kind, id, summary }) => {
      const builtInCatalog = builtInFalsePositiveEntries();
      const product: Product = {
        ...baseProduct,
        review: {
          early_loop: { enabled: true },
          external: {
            provider: 'coderabbit',
          },
        },
      };
      vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(builtInCatalog);
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'needs_fixes',
        blockers: [
          {
            id,
            severity: 'high',
            blocking: true,
            summary,
            path: kind === 'spec' ? 'specs/issue_1.md' : 'plans/issue_1.md',
          },
        ],
        advisories: [],
      });

      const result = await runEarlyArtifactReviewLoop({
        kind,
        externalId: 'issue_1',
        product,
        prUrl: 'https://github.com/o/k/pull/7',
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      expect(result.status).toBe('done');
      expect(buildRemediationParams).not.toHaveBeenCalled();
      expect(handleRemediationResult).not.toHaveBeenCalled();
      expect(upsertReviewLoopSummaryComment).toHaveBeenCalledWith(
        expect.objectContaining({
          prUrl: 'https://github.com/o/k/pull/7',
          stage: kind === 'spec' ? 'spec-draft' : 'plan-draft',
          catalog: builtInCatalog,
          advisories: [
            expect.objectContaining({
              id,
              summary,
              blocking: false,
            }),
          ],
        }),
      );
    },
  );

  it('returns error when fan-out errored and external blockers are all suppressed', async () => {
    const product: Product = {
      ...baseProduct,
      review: {
        early_loop: { enabled: true },
        external: {
          provider: 'coderabbit',
        },
      },
    };
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(builtInFalsePositiveEntries());
    vi.mocked(fanoutReviewers).mockResolvedValue(
      makeFanout(
        { status: 'error', error: 'security reviewer comment failed' },
        { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
      ),
    );
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'needs_fixes',
      blockers: [
        {
          id: 'adv-plan-missing',
          severity: 'high',
          blocking: true,
          summary: 'plan file is missing while spec remains in spec-draft',
          path: 'specs/issue_1.md',
        },
      ],
      advisories: [],
    });

    const result = await runEarlyArtifactReviewLoop({
      kind: 'spec',
      externalId: 'issue_1',
      product,
      prUrl: 'https://github.com/o/k/pull/7',
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

    expect(result.status).toBe('error');
    expect(result.error).toContain('Reviewer fan-out reported an error');
    expect(result.error).toContain('security reviewer comment failed');
  });

  it('remediates genuine external blockers when catalogued false positives coexist', async () => {
    const builtInCatalog = builtInFalsePositiveEntries();
    const product: Product = {
      ...baseProduct,
      review: {
        early_loop: { enabled: true },
        external: {
          provider: 'coderabbit',
        },
      },
    };
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(builtInCatalog);
    vi.mocked(runExternalReviewIfConfigured)
      .mockResolvedValueOnce({
        status: 'needs_fixes',
        blockers: [
          {
            id: 'adv-plan-missing',
            severity: 'high',
            blocking: true,
            summary: 'plan file is missing while spec remains in spec-draft',
            path: 'specs/issue_1.md',
          },
          {
            id: 'real-blocker',
            severity: 'high',
            blocking: true,
            summary: 'Spec omits the webhook persistence guard',
            path: 'specs/issue_1.md',
          },
        ],
        advisories: [],
      })
      .mockResolvedValueOnce({ status: 'skipped', reason: 'not_configured' });

    const result = await runEarlyArtifactReviewLoop({
      kind: 'spec',
      externalId: 'issue_1',
      product,
      prUrl: 'https://github.com/o/k/pull/7',
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
    });

    expect(result.status).toBe('done');
    expect(buildRemediationParams).toHaveBeenCalled();
    expect(handleRemediationResult).toHaveBeenCalled();
    const findingsByKind = vi.mocked(buildRemediationParams).mock.calls.at(-1)![4] as Map<
      string,
      string
    >;
    expect(findingsByKind.get('code')).toContain('Spec omits the webhook persistence guard');
    expect(findingsByKind.get('code')).not.toContain(
      'plan file is missing while spec remains in spec-draft',
    );
  });

  it('escalates when review-adjudicator requires human input (ADR-037)', async () => {
    const product: Product = {
      ...baseProduct,
      specialists: {
        ...baseProduct.specialists,
        'review-adjudicator': { runtime: 'claude_code', model: 'm' },
      },
    };
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
    vi.mocked(handleReviewAdjudicatorResult).mockResolvedValue({
      status: 'done',
      costUsd: 0.01,
      durationMs: 100,
      commentPosted: true,
      parsed: {
        status: 'HUMAN_REQUIRED',
        unifiedPlan: '',
        body: '# Review Adjudication\n\n## Status\nHUMAN_REQUIRED',
        conflictsSection: '- **product_decision** · Vacancy semantics',
        conflicts: [
          {
            conflictKind: 'product_decision',
            conflictTitle: 'Vacancy semantics',
            scope: { paths: [], markers: [] },
            fingerprint: 'kind=product_decision|title=vacancy semantics|paths=|markers=',
            body: '- **product_decision** · Vacancy semantics',
          },
        ],
      },
    });

    const result = await runLoop(product);

    expect(result).toMatchObject({
      status: 'error',
      escalated: true,
      escalationReason: 'adjudication_conflict',
    });
    expect(buildRemediationParams).not.toHaveBeenCalled();
    expect(upsertPRCommentByMarker).toHaveBeenCalledWith(
      expect.objectContaining({ marker: REVIEW_LOOP_ESCALATION_MARKER }),
      undefined,
    );
  });

  it('uses stored product decisions instead of re-escalating the same conflict', async () => {
    const product: Product = {
      ...baseProduct,
      specialists: {
        ...baseProduct.specialists,
        'review-adjudicator': { runtime: 'claude_code', model: 'm' },
      },
    };
    vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
    vi.mocked(fanoutReviewers)
      .mockResolvedValueOnce(makeFanout())
      .mockResolvedValueOnce(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));
    vi.mocked(handleReviewAdjudicatorResult).mockResolvedValue({
      status: 'done',
      costUsd: 0.01,
      durationMs: 100,
      commentPosted: true,
      // handleReviewAdjudicatorResult suppresses settled conflicts before return.
      parsed: {
        status: 'AUTO_REMEDIATE',
        unifiedPlan:
          '- **DEFERRED** · Vacancy semantics — awaiting human decision\n- **SETTLED** · Vacancy semantics — using recorded choice: Option A',
        body: '# Review Adjudication\n\n## Status\nAUTO_REMEDIATE',
        conflictsSection: '',
        conflicts: [],
      },
    });

    const result = await runCodeReviewLoop({
      externalId: 'issue_1',
      product,
      prUrl: PR_URL,
      codeRepo: product.code_repos[0]!,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
      resolvedProductDecisions: [
        {
          fingerprint: 'kind=product_decision|title=vacancy semantics|paths=|markers=',
          conflictKind: 'product_decision',
          conflictTitle: 'Vacancy semantics',
          scope: { paths: [], markers: [] },
          chosenOption: 'Option A',
          recordedAt: '2026-07-22T12:00:00.000Z',
          source: {
            provider: 'github',
            owner: 'o',
            repo: 'r',
            prNumber: 42,
            authorLogin: 'maintainer',
          },
        },
      ],
    });

    expect(result.status).toBe('done');
    expect(result.escalated).toBeUndefined();
    expect(handleReviewAdjudicatorResult).toHaveBeenCalledWith(
      'issue_1',
      expect.anything(),
      expect.any(String),
      PR_URL,
      'token',
      undefined,
      expect.arrayContaining([
        expect.objectContaining({
          fingerprint: 'kind=product_decision|title=vacancy semantics|paths=|markers=',
        }),
      ]),
      { artifactReview: false },
    );
    expect(buildRemediationParams).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.any(String),
      expect.any(String),
      expect.any(Map),
      expect.stringContaining('SETTLED'),
      expect.any(Object),
      undefined,
      { catalogEntries: [], stickyFindings: [] },
    );
  });

  it('reloads settled decisions via loadResolvedProductDecisions before adjudication', async () => {
    const product: Product = {
      ...baseProduct,
      specialists: {
        ...baseProduct.specialists,
        'review-adjudicator': { runtime: 'claude_code', model: 'm' },
      },
    };
    vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
    vi.mocked(fanoutReviewers)
      .mockResolvedValueOnce(makeFanout())
      .mockResolvedValueOnce(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));
    vi.mocked(handleReviewAdjudicatorResult).mockResolvedValue({
      status: 'done',
      costUsd: 0.01,
      durationMs: 100,
      commentPosted: true,
      parsed: {
        status: 'AUTO_REMEDIATE',
        unifiedPlan: '- **SETTLED** · Vacancy semantics — using recorded choice: Option A',
        body: '# Review Adjudication\n\n## Status\nAUTO_REMEDIATE',
        conflictsSection: '',
        conflicts: [],
      },
    });

    const liveDecision = {
      fingerprint: 'kind=product_decision|title=vacancy semantics|paths=|markers=',
      conflictKind: 'product_decision' as const,
      conflictTitle: 'Vacancy semantics',
      scope: { paths: [] as string[], markers: [] as string[] },
      chosenOption: 'Option A',
      recordedAt: '2026-07-22T12:00:00.000Z',
      source: {
        provider: 'github' as const,
        owner: 'o',
        repo: 'r',
        prNumber: 42,
        authorLogin: 'maintainer',
      },
    };
    const loadResolvedProductDecisions = vi.fn().mockResolvedValue([liveDecision]);

    const result = await runCodeReviewLoop({
      externalId: 'issue_1',
      product,
      prUrl: PR_URL,
      codeRepo: product.code_repos[0]!,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
      // Stale/empty snapshot at job start — live loader supplies the decision.
      resolvedProductDecisions: [],
      loadResolvedProductDecisions,
    });

    expect(result.status).toBe('done');
    expect(loadResolvedProductDecisions).toHaveBeenCalled();
    expect(handleReviewAdjudicatorResult).toHaveBeenCalledWith(
      'issue_1',
      expect.anything(),
      expect.any(String),
      PR_URL,
      'token',
      undefined,
      [liveDecision],
      { artifactReview: false },
    );
  });

  it('fails closed when loadResolvedProductDecisions throws instead of using a stale snapshot', async () => {
    const product: Product = {
      ...baseProduct,
      specialists: {
        ...baseProduct.specialists,
        'review-adjudicator': { runtime: 'claude_code', model: 'm' },
      },
    };
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());

    const result = await runCodeReviewLoop({
      externalId: 'issue_1',
      product,
      prUrl: PR_URL,
      codeRepo: product.code_repos[0]!,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
      resolvedProductDecisions: [
        {
          fingerprint: 'kind=product_decision|title=stale|paths=|markers=',
          conflictKind: 'product_decision',
          conflictTitle: 'Stale',
          scope: { paths: [], markers: [] },
          chosenOption: 'Option A',
          recordedAt: '2026-07-22T12:00:00.000Z',
          source: {
            provider: 'github',
            owner: 'o',
            repo: 'r',
            prNumber: 42,
            authorLogin: 'maintainer',
          },
        },
      ],
      loadResolvedProductDecisions: vi.fn().mockRejectedValue(new Error('disk read failed')),
    });

    expect(result.status).toBe('error');
    expect(result.error).toBe('Failed to reload settled product decisions');
    expect(result.error).not.toContain('disk read failed');
    expect(handleReviewAdjudicatorResult).not.toHaveBeenCalled();
  });

  it('passes unified adjudication plan to code-remediator on AUTO_REMEDIATE (ADR-037)', async () => {
    const product: Product = {
      ...baseProduct,
      specialists: {
        ...baseProduct.specialists,
        'review-adjudicator': { runtime: 'claude_code', model: 'm' },
      },
    };
    vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
    vi.mocked(fanoutReviewers)
      .mockResolvedValueOnce(makeFanout())
      .mockResolvedValueOnce(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));
    vi.mocked(buildReviewAdjudicatorParams).mockReturnValue({
      specialistId: 'review-adjudicator',
      prompt: 'adjudicate',
      workdir: '/tmp/ws',
      productSlug: 'test',
      externalId: 'issue_1',
      permissionMode: 'acceptEdits',
      timeoutMs: 1000,
    });
    vi.mocked(handleReviewAdjudicatorResult).mockResolvedValue({
      status: 'done',
      costUsd: 0.01,
      durationMs: 100,
      commentPosted: true,
      parsed: {
        status: 'AUTO_REMEDIATE',
        unifiedPlan: '- **AUTO** · Add CSRF guard on POST /api/sync',
        body: '# Review Adjudication\n\n## Status\nAUTO_REMEDIATE',
        conflictsSection: '',
        conflicts: [],
      },
    });

    const result = await runLoop(product);

    expect(result.status).toBe('done');
    expect(buildRemediationParams).toHaveBeenCalledWith(
      'issue_1',
      product,
      '/tmp/ws',
      PR_URL,
      expect.any(Map),
      '- **AUTO** · Add CSRF guard on POST /api/sync',
      product.code_repos[0],
      undefined,
      { catalogEntries: [], stickyFindings: [] },
    );
  });

  const productWithAdjudicator = (): Product => ({
    ...baseProduct,
    specialists: {
      ...baseProduct.specialists,
      'review-adjudicator': { runtime: 'claude_code', model: 'm' },
    },
  });

  it('skips runAdjudicationPass when review-adjudicator is not configured', async () => {
    vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
    vi.mocked(fanoutReviewers)
      .mockResolvedValueOnce(makeFanout())
      .mockResolvedValueOnce(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));

    const result = await runLoop();

    expect(result.status).toBe('done');
    expect(handleReviewAdjudicatorResult).not.toHaveBeenCalled();
  });

  it('surfaces adjudicator failures from runAdjudicationPass', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
    vi.mocked(buildReviewAdjudicatorParams).mockReturnValue({
      specialistId: 'review-adjudicator',
      prompt: 'adjudicate',
      workdir: '/tmp/ws',
      productSlug: 'test',
      externalId: 'issue_1',
      permissionMode: 'acceptEdits',
      timeoutMs: 1000,
    });
    vi.mocked(handleReviewAdjudicatorResult).mockResolvedValue({
      status: 'error',
      costUsd: 0,
      durationMs: 1,
      commentPosted: false,
      error: 'Agent failed',
    });

    const result = await runLoop(productWithAdjudicator());

    expect(result.status).toBe('error');
    expect(result.error).toContain('Agent failed');
  });

  it('continues adjudication when fetchSpecForPlan fails with ENOENT', async () => {
    vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
    vi.mocked(fanoutReviewers)
      .mockResolvedValueOnce(makeFanout())
      .mockResolvedValueOnce(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));
    vi.mocked(fetchSpecForPlan).mockRejectedValue(
      Object.assign(new Error('missing spec'), { code: 'ENOENT' }),
    );
    vi.mocked(buildReviewAdjudicatorParams).mockReturnValue({
      specialistId: 'review-adjudicator',
      prompt: 'adjudicate',
      workdir: '/tmp/ws',
      productSlug: 'test',
      externalId: 'issue_1',
      permissionMode: 'acceptEdits',
      timeoutMs: 1000,
    });
    vi.mocked(handleReviewAdjudicatorResult).mockResolvedValue({
      status: 'done',
      costUsd: 0,
      durationMs: 1,
      commentPosted: true,
      parsed: {
        status: 'AUTO_REMEDIATE',
        unifiedPlan: '- **AUTO** · Fix',
        body: '# Review Adjudication\n\n## Status\nAUTO_REMEDIATE',
        conflictsSection: '',
        conflicts: [],
      },
    });

    const result = await runLoop(productWithAdjudicator());

    expect(result.status).toBe('done');
    expect(buildReviewAdjudicatorParams).toHaveBeenCalledWith(
      'issue_1',
      expect.anything(),
      '/tmp/ws',
      PR_URL,
      expect.any(Map),
      {
        spec: undefined,
        resolvedProductDecisions: [],
        catalogEntries: [],
        stickyFindings: [],
        codeRepo: productWithAdjudicator().code_repos[0],
        branchName: undefined,
        subsequentReviewPass: false,
      },
    );
  });

  describe('reviewer disagreement policy (#64)', () => {
    const CATALOGUE_MD = `# Code-review false positives

---

### Code-reviewer flags \`BETTER_AUTH_DATABASE_URL\` split as "separate auth database" violation

**Pattern:** Code-reviewer reads "do not introduce a separate auth database" in the spec literally and flags BETTER_AUTH_DATABASE_URL as a spec violation when it points at the SAME database.

**Why it's a false positive:** The split is a connection-scope separation (least privilege), not a data separation.
`;

    /** LEA-109 EP#8: security wants the split, code-review calls it a violation. */
    const opposingHighsFanout = (): ReviewerFanoutResult =>
      makeFanout({
        reviewerResults: [
          {
            kind: 'code',
            status: 'done',
            costUsd: 0.01,
            durationMs: 50,
            commentPosted: true,
            findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
            commentBody:
              '# Code Review\n\n- **HIGH** · BETTER_AUTH_DATABASE_URL violates the shared-client spec — revert the split.',
          },
          {
            kind: 'security',
            status: 'done',
            costUsd: 0.01,
            durationMs: 50,
            commentPosted: true,
            findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
            commentBody:
              '# Security Review\n\n- **HIGH** · Shared client runs the whole API on an RLS-bypassing role — split the connection.',
          },
        ],
      });

    beforeEach(() => {
      vi.mocked(buildReviewAdjudicatorParams).mockReturnValue({
        specialistId: 'review-adjudicator',
        prompt: 'adjudicate',
        workdir: '/tmp/ws',
        productSlug: 'test',
        externalId: 'issue_1',
        permissionMode: 'acceptEdits',
        timeoutMs: 1000,
      });
      vi.mocked(handleReviewAdjudicatorResult).mockResolvedValue({
        status: 'done',
        costUsd: 0.01,
        durationMs: 100,
        commentPosted: true,
        parsed: {
          status: 'AUTO_REMEDIATE',
          unifiedPlan: [
            '- **AUTO** · Keep the least-privilege connection split',
            '- **DEFERRED** · Shared-client spec violation — catalogued adjudication',
          ].join('\n'),
          body: '# Review Adjudication\n\n## Status\nAUTO_REMEDIATE',
          conflictsSection: '',
          conflicts: [],
        },
      });
    });

    it('passes the catalogued side of opposing HIGHs to the adjudicator and remediator', async () => {
      vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(
        parseFalsePositivesCatalog(CATALOGUE_MD),
      );
      vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
      vi.mocked(fanoutReviewers)
        .mockResolvedValueOnce(opposingHighsFanout())
        .mockResolvedValueOnce(
          makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }),
        );

      const result = await runLoop(productWithAdjudicator());

      expect(result.status).toBe('done');

      const catalogued = [
        expect.objectContaining({
          pattern: expect.stringContaining('BETTER_AUTH_DATABASE_URL'),
        }),
      ];
      expect(buildReviewAdjudicatorParams).toHaveBeenCalledWith(
        'issue_1',
        expect.anything(),
        '/tmp/ws',
        PR_URL,
        expect.any(Map),
        expect.objectContaining({ catalogEntries: catalogued }),
      );
      expect(buildRemediationParams).toHaveBeenCalledWith(
        'issue_1',
        expect.anything(),
        '/tmp/ws',
        PR_URL,
        expect.any(Map),
        expect.stringContaining('DEFERRED'),
        expect.anything(),
        undefined,
        { catalogEntries: catalogued, stickyFindings: [] },
      );
    });

    it('excludes catalogue entries scoped to other stages', async () => {
      // Built-ins apply to spec-draft/plan-draft only — never to a code PR.
      vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(builtInFalsePositiveEntries());
      vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
      vi.mocked(fanoutReviewers)
        .mockResolvedValueOnce(opposingHighsFanout())
        .mockResolvedValueOnce(
          makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }),
        );

      const result = await runLoop(productWithAdjudicator());

      expect(result.status).toBe('done');
      expect(buildReviewAdjudicatorParams).toHaveBeenCalledWith(
        'issue_1',
        expect.anything(),
        '/tmp/ws',
        PR_URL,
        expect.any(Map),
        expect.objectContaining({ catalogEntries: [] }),
      );
    });
  });

  it.each([
    {
      kind: 'spec' as const,
      artifactDir: 'specs',
      branchName: 'helm/spec/issue_1',
      content: '# Draft Spec\n\nchecked-out branch content',
    },
    {
      kind: 'plan' as const,
      artifactDir: 'plans',
      branchName: 'helm/plan/issue_1',
      content: '# Draft Plan\n\nchecked-out branch content',
    },
  ])(
    'passes checked-out $kind draft content to adjudication without fetching the default-branch spec',
    async ({ kind, artifactDir, branchName, content }) => {
      const workspacePath = await mkdtemp(join(tmpdir(), `helm-${kind}-draft-`));
      tempDirs.push(workspacePath);
      await mkdir(join(workspacePath, artifactDir), { recursive: true });
      await writeFile(join(workspacePath, artifactDir, 'issue_1.md'), content, 'utf-8');
      vi.mocked(provisionReviewerWorkspace).mockResolvedValue({
        workspacePath,
        branchName,
        artifactsPath: `${workspacePath}-artifacts`,
      });
      vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValueOnce(false);
      vi.mocked(fanoutReviewers)
        .mockResolvedValueOnce(makeFanout())
        .mockResolvedValueOnce(
          makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }),
        );
      vi.mocked(fetchSpecForPlan).mockResolvedValue('stale default-branch spec');
      vi.mocked(buildReviewAdjudicatorParams).mockReturnValue({
        specialistId: 'review-adjudicator',
        prompt: 'adjudicate',
        workdir: workspacePath,
        productSlug: 'test',
        externalId: 'issue_1',
        permissionMode: 'acceptEdits',
        timeoutMs: 1000,
      });
      vi.mocked(handleReviewAdjudicatorResult).mockResolvedValue({
        status: 'done',
        costUsd: 0,
        durationMs: 1,
        commentPosted: true,
        parsed: {
          status: 'AUTO_REMEDIATE',
          unifiedPlan: '- **AUTO** · Fix',
          body: '# Review Adjudication\n\n## Status\nAUTO_REMEDIATE',
          conflictsSection: '',
          conflicts: [],
        },
      });

      const result = await runEarlyArtifactReviewLoop({
        kind,
        externalId: 'issue_1',
        product: productWithAdjudicator(),
        prUrl: PR_URL,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      expect(result.status).toBe('done');
      expect(fetchSpecForPlan).not.toHaveBeenCalled();
      expect(buildReviewAdjudicatorParams).toHaveBeenCalledWith(
        'issue_1',
        expect.anything(),
        workspacePath,
        PR_URL,
        expect.any(Map),
        expect.objectContaining({
          draftArtifact: { kind, content },
          spec: undefined,
          codeRepo: { url: 'https://github.com/o/k', default_branch: 'main', role: 'docs' },
          branchName,
        }),
      );
    },
  );

  it.each([
    { kind: 'spec' as const, branchName: 'helm/spec/issue_1', expectedPath: 'specs/issue_1.md' },
    { kind: 'plan' as const, branchName: 'helm/plan/issue_1', expectedPath: 'plans/issue_1.md' },
  ])(
    'fails closed when the checked-out $kind draft artifact is missing',
    async ({ kind, branchName, expectedPath }) => {
      const workspacePath = await mkdtemp(join(tmpdir(), `helm-${kind}-draft-missing-`));
      tempDirs.push(workspacePath);
      vi.mocked(provisionReviewerWorkspace).mockResolvedValue({
        workspacePath,
        branchName,
        artifactsPath: `${workspacePath}-artifacts`,
      });
      vi.mocked(shouldRemediate).mockReturnValue(true);
      vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const result = await runEarlyArtifactReviewLoop({
          kind,
          externalId: 'issue_1',
          product: productWithAdjudicator(),
          prUrl: PR_URL,
          githubToken: 'token',
          runtime: new MockAgentRuntime({ messages: [] }),
          transition: transition as ItemTransitionFn,
          runGit,
        });

        expect(result.status).toBe('error');
        expect(result.error).toBe('Review adjudication failed');
        expect(buildReviewAdjudicatorParams).not.toHaveBeenCalled();
        expect(handleReviewAdjudicatorResult).not.toHaveBeenCalled();
        expect(consoleSpy).toHaveBeenCalledWith(
          '[code-review-loop] Review adjudication failed:',
          `Draft ${kind} artifact not found at ${expectedPath}`,
        );
      } finally {
        consoleSpy.mockRestore();
      }
    },
  );

  it('fails runAdjudicationPass when fetchSpecForPlan throws a non-ENOENT error', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(makeFanout());
    vi.mocked(fetchSpecForPlan).mockRejectedValue(new Error('network down'));

    const result = await runLoop(productWithAdjudicator());

    expect(result.status).toBe('error');
    expect(result.error).toBe('Review adjudication failed');
    expect(handleReviewAdjudicatorResult).not.toHaveBeenCalled();
  });

  describe('operator accept-finding (ADR-043 §4)', () => {
    const accepted = [
      {
        fingerprint: 'test-fidelity',
        findingTitle: 'Unit smoke does not exercise Expo Router navigation',
        severity: 'MEDIUM',
        rationale: 'AC #4 closed on the Vitest smoke.',
        recordedAt: '2026-08-20T12:00:00.000Z',
        source: {
          provider: 'github' as const,
          owner: 'o',
          repo: 'r',
          prNumber: 42,
          authorLogin: 'maintainer',
        },
      },
    ];

    const testFinding = (severity: 'HIGH' | 'MEDIUM'): ReviewerFanoutResult =>
      makeFanout({
        reviewerResults: [
          {
            kind: 'test',
            status: 'done',
            costUsd: 0.01,
            durationMs: 50,
            commentPosted: true,
            findings:
              severity === 'HIGH'
                ? { critical: 0, high: 1, medium: 0, low: 0, info: 0 }
                : { critical: 0, high: 0, medium: 1, low: 0, info: 0 },
            commentBody: `# Test Review\n\n- **${severity}** · Missing Maestro end-to-end flow\n\n## Status\nCHANGES_REQUESTED`,
          },
        ],
      });

    beforeEach(() => {
      vi.mocked(shouldRemediate).mockImplementation((results, severity) =>
        results.some((result) => {
          if (result.findings === undefined) return false;
          const criticalHigh = result.findings.critical + result.findings.high;
          return severity === 'medium_and_above'
            ? criticalHigh + result.findings.medium > 0
            : criticalHigh > 0;
        }),
      );
    });

    it('demotes a reworded restatement of the accepted finding before the gate', async () => {
      vi.mocked(fanoutReviewers).mockResolvedValue(testFinding('MEDIUM'));

      const result = await runCodeReviewLoop({
        externalId: 'issue_1',
        product: mediumGateProduct(),
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        acceptedFindings: accepted,
      });

      expect(result.status).toBe('done');
      expect(shouldRemediate).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            findings: { critical: 0, high: 0, medium: 0, low: 0, info: 1 },
            commentBody: expect.stringContaining('**INFO** · Accepted by operator:'),
          }),
        ],
        'medium_and_above',
      );
      expect(buildRemediationParams).not.toHaveBeenCalled();
    });

    it('does not let an accepted MEDIUM clear a later HIGH restatement', async () => {
      vi.mocked(fanoutReviewers)
        .mockResolvedValueOnce(testFinding('HIGH'))
        .mockResolvedValue(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));

      await runCodeReviewLoop({
        externalId: 'issue_1',
        product: baseProduct,
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        acceptedFindings: accepted,
      });

      expect(buildRemediationParams).toHaveBeenCalled();
    });

    it('moves a matching external blocker out of the blocker set', async () => {
      const product: Product = {
        ...baseProduct,
        review: { external: { provider: 'coderabbit' } },
      };
      vi.mocked(fanoutReviewers).mockResolvedValue(
        makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }),
      );
      vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
        status: 'needs_fixes',
        blockers: [
          {
            id: 'cr-1',
            severity: 'medium',
            blocking: true,
            summary: 'No end-to-end coverage for the onboarding flow',
          },
        ],
        advisories: [],
      });

      const result = await runCodeReviewLoop({
        externalId: 'issue_1',
        product,
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        acceptedFindings: accepted,
      });

      expect(result.status).toBe('done');
      expect(buildRemediationParams).not.toHaveBeenCalled();
      expect(upsertReviewLoopSummaryComment).toHaveBeenCalledWith(
        expect.objectContaining({
          advisories: [expect.objectContaining({ id: 'cr-1', blocking: false })],
          acceptedFindings: accepted,
        }),
      );
    });

    it('picks up an accept recorded while the job is already running', async () => {
      const loadAcceptedFindings = vi.fn().mockResolvedValueOnce([]).mockResolvedValue(accepted);
      vi.mocked(fanoutReviewers).mockResolvedValue(testFinding('MEDIUM'));

      const result = await runCodeReviewLoop({
        externalId: 'issue_1',
        product: mediumGateProduct(),
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        loadAcceptedFindings,
      });

      // Cycle 1 remediates (nothing accepted yet); cycle 2 sees the accept and stops.
      expect(result.status).toBe('done');
      expect(buildRemediationParams).toHaveBeenCalledTimes(1);
      expect(loadAcceptedFindings.mock.calls.length).toBeGreaterThan(1);
    });

    it('keeps the accepts it already has when the reload fails', async () => {
      // Fails open, unlike settled decisions: an accept only removes work, so a
      // transient read error must not resurrect a dismissed finding mid-run.
      vi.mocked(fanoutReviewers).mockResolvedValue(testFinding('MEDIUM'));

      const result = await runCodeReviewLoop({
        externalId: 'issue_1',
        product: mediumGateProduct(),
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
        acceptedFindings: accepted,
        loadAcceptedFindings: vi.fn().mockRejectedValue(new Error('disk read failed')),
      });

      expect(result.status).toBe('done');
      expect(buildRemediationParams).not.toHaveBeenCalled();
    });
  });

  describe('unresolved sticky findings in prompts (ADR-043 §3)', () => {
    const fidelityFanout = (title: string): ReviewerFanoutResult =>
      makeFanout({
        reviewerResults: [
          {
            kind: 'test',
            status: 'done',
            costUsd: 0.01,
            durationMs: 50,
            commentPosted: true,
            findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
            commentBody: `# Test Review\n\n## Findings\n- **HIGH** · ${title}\n`,
          },
        ],
      });

    const stickyOptionFor = (call: number) =>
      (
        vi.mocked(buildRemediationParams).mock.calls[call]?.[8] as
          | { stickyFindings?: { fingerprint: string; cyclesSeen: number; title: string }[] }
          | undefined
      )?.stickyFindings;

    beforeEach(() => {
      vi.mocked(shouldRemediate).mockImplementation((results) =>
        results.some(
          (result) =>
            result.findings !== undefined && result.findings.critical + result.findings.high > 0,
        ),
      );
    });

    it('sends nothing sticky on the first cycle', async () => {
      vi.mocked(fanoutReviewers)
        .mockResolvedValueOnce(fidelityFanout('No end-to-end coverage for onboarding'))
        .mockResolvedValue(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));

      await runCodeReviewLoop({
        externalId: 'issue_1',
        product: baseProduct,
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      expect(buildRemediationParams).toHaveBeenCalledTimes(1);
      expect(stickyOptionFor(0)).toEqual([]);
    });

    it('reports a reworded fidelity ask as one sticky finding on cycle 2', async () => {
      // LEA-246: Expo Router in cycle 1, Maestro in cycle 2 — one subject.
      vi.mocked(fanoutReviewers)
        .mockResolvedValueOnce(
          fidelityFanout('Vitest smoke never renders Expo Router — no runtime coverage'),
        )
        .mockResolvedValueOnce(
          fidelityFanout('Missing Maestro flow: the suite never drives the real navigator'),
        )
        .mockResolvedValue(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));

      await runCodeReviewLoop({
        externalId: 'issue_1',
        product: baseProduct,
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      expect(buildRemediationParams).toHaveBeenCalledTimes(2);
      expect(stickyOptionFor(1)).toEqual([
        expect.objectContaining({
          fingerprint: 'test-fidelity',
          cyclesSeen: 2,
          severity: 'HIGH',
          title: 'Missing Maestro flow: the suite never drives the real navigator',
        }),
      ]);
    });

    it('keeps the external lane sticky set separate from the internal one', async () => {
      const product: Product = {
        ...baseProduct,
        review: { external: { provider: 'coderabbit' } },
      };
      const externalBlocker = {
        id: 'cr-finding-1',
        severity: 'high' as const,
        blocking: true,
        summary: 'End-to-end coverage is still missing',
      };
      vi.mocked(fanoutReviewers).mockResolvedValue(
        makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }),
      );
      vi.mocked(runExternalReviewIfConfigured)
        .mockResolvedValueOnce({
          status: 'needs_fixes',
          blockers: [externalBlocker],
          advisories: [],
        })
        .mockResolvedValueOnce({
          status: 'needs_fixes',
          blockers: [externalBlocker],
          advisories: [],
        })
        .mockResolvedValue({ status: 'clean', blockers: [], advisories: [] });

      await runCodeReviewLoop({
        externalId: 'issue_1',
        product,
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      expect(stickyOptionFor(0)).toEqual([]);
      // The external id space is the lane's key — never the internal fingerprint.
      expect(stickyOptionFor(1)).toEqual([
        expect.objectContaining({ fingerprint: 'cr-finding-1', cyclesSeen: 2 }),
      ]);
    });
  });

  describe('catalogued suppression on code PRs (ADR-043 §1)', () => {
    /** LEA-246: the AC closed on a Vitest unit smoke; the e2e harness is separate work. */
    const fidelityCatalogueMd = (appliesTo?: string) =>
      [
        '# Code-review false positives',
        '',
        '---',
        '',
        '### Unit smoke is the agreed coverage; Maestro/Expo Router runtime is separate work',
        '',
        '**Pattern:** Maestro end-to-end flow or Expo Router runtime rendering demanded when the unit smoke is the agreed coverage.',
        '',
        ...(appliesTo ? [`**Applies to:** ${appliesTo}`, ''] : []),
        "**Why it's a false positive:** The AC checklist closed on the unit smoke; the end-to-end harness is tracked as separate work (LEA-246).",
        '',
      ].join('\n');

    const fidelityCatalogue = () => parseFalsePositivesCatalog(fidelityCatalogueMd('code-review'));
    const unscopedFidelityCatalogue = () => parseFalsePositivesCatalog(fidelityCatalogueMd());

    const fanoutWithTestFinding = (severity: 'HIGH' | 'MEDIUM'): ReviewerFanoutResult =>
      makeFanout({
        reviewerResults: [
          {
            kind: 'test',
            status: 'done',
            costUsd: 0.01,
            durationMs: 50,
            commentPosted: true,
            findings:
              severity === 'HIGH'
                ? { critical: 0, high: 1, medium: 0, low: 0, info: 0 }
                : { critical: 0, high: 0, medium: 1, low: 0, info: 0 },
            commentBody: [
              '# Test Review',
              '',
              '## Findings',
              `- **${severity}** · Maestro end-to-end flow and Expo Router runtime coverage missing; the unit smoke is not enough`,
              '',
              '## Status',
              'CHANGES_REQUESTED',
            ].join('\n'),
          },
        ],
      });

    beforeEach(() => {
      vi.mocked(shouldRemediate).mockImplementation((results, severity) =>
        results.some((result) => {
          if (result.findings === undefined) return false;
          const criticalHigh = result.findings.critical + result.findings.high;
          return severity === 'medium_and_above'
            ? criticalHigh + result.findings.medium > 0
            : criticalHigh > 0;
        }),
      );
    });

    it('demotes a catalogued MEDIUM before the gate so no remediation runs', async () => {
      vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(fidelityCatalogue());
      vi.mocked(fanoutReviewers).mockResolvedValue(fanoutWithTestFinding('MEDIUM'));

      const result = await runCodeReviewLoop({
        externalId: 'issue_1',
        product: mediumGateProduct(),
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe('done');
      expect(shouldRemediate).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            findings: { critical: 0, high: 0, medium: 0, low: 0, info: 1 },
            commentBody: expect.stringContaining('**INFO** · Catalogued false positive'),
          }),
        ],
        'medium_and_above',
      );
      expect(buildRemediationParams).not.toHaveBeenCalled();
    });

    it('never demotes a catalogued HIGH on a code PR', async () => {
      vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(fidelityCatalogue());
      vi.mocked(fanoutReviewers)
        .mockResolvedValueOnce(fanoutWithTestFinding('HIGH'))
        .mockResolvedValue(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));

      const result = await runCodeReviewLoop({
        externalId: 'issue_1',
        product: baseProduct,
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe('done');
      expect(shouldRemediate).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
            commentBody: expect.stringContaining('**HIGH** · Maestro end-to-end flow'),
          }),
        ],
        'critical_high',
      );
      expect(buildRemediationParams).toHaveBeenCalled();
    });

    it('still demotes a catalogued HIGH in early-artifact mode (cap is code-PR only)', async () => {
      vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(unscopedFidelityCatalogue());
      vi.mocked(fanoutReviewers).mockResolvedValue(fanoutWithTestFinding('HIGH'));

      const result = await runEarlyArtifactReviewLoop({
        kind: 'spec',
        externalId: 'issue_1',
        product: baseProduct,
        prUrl: 'https://github.com/o/k/pull/7',
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe('done');
      expect(shouldRemediate).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            findings: { critical: 0, high: 0, medium: 0, low: 0, info: 1 },
          }),
        ],
        'critical_high',
      );
      expect(buildRemediationParams).not.toHaveBeenCalled();
    });

    it('does not apply a code-review-scoped entry to a spec-draft review', async () => {
      vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(fidelityCatalogue());
      vi.mocked(fanoutReviewers)
        .mockResolvedValueOnce(fanoutWithTestFinding('HIGH'))
        .mockResolvedValue(makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 }));

      await runEarlyArtifactReviewLoop({
        kind: 'spec',
        externalId: 'issue_1',
        product: {
          ...baseProduct,
          knowledge_repo: { url: 'https://github.com/o/k', default_branch: 'main' },
        },
        prUrl: 'https://github.com/o/k/pull/7',
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      // `Applies to: code-review` — catalogEntriesForStage filters it out of a
      // spec-draft run, so the finding must survive the transform untouched.
      expect(shouldRemediate).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            commentBody: expect.stringContaining('**HIGH** · Maestro end-to-end flow'),
          }),
        ],
        'critical_high',
      );
    });

    it('preserves a CHANGES_REQUESTED code review when nothing matches', async () => {
      vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(fidelityCatalogue());
      let transformedBody = '';
      vi.mocked(fanoutReviewers).mockImplementationOnce(async (...args) => {
        const transformReviewComment = args[7]?.transformReviewComment;
        expect(transformReviewComment).toBeTypeOf('function');
        const transformed = await transformReviewComment!({
          kind: 'code',
          reviewContent: [
            '# Code Review',
            '',
            '## Findings',
            '- **MEDIUM** · totally novel domain finding',
            '',
            '## Status',
            'CHANGES_REQUESTED',
          ].join('\n'),
          findings: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
        });
        transformedBody = transformed.reviewContent;
        return makeFanout({}, { critical: 0, high: 0, medium: 0, low: 0, info: 0 });
      });

      await runCodeReviewLoop({
        externalId: 'issue_1',
        product: mediumGateProduct(),
        prUrl: PR_URL,
        codeRepo: baseProduct.code_repos[0]!,
        githubToken: 'token',
        runtime: new MockAgentRuntime({ messages: [] }),
        transition: transition as ItemTransitionFn,
        runGit,
      });

      expect(transformedBody).toContain('- **MEDIUM** · totally novel domain finding');
      expect(transformedBody).toContain('## Status\nCHANGES_REQUESTED');
      expect(transformedBody).not.toContain('Catalogued false positive');
    });
  });
});

describe('buildFindingsByKind', () => {
  it('merges external blockers into code findings without dropping other reviewer kinds', () => {
    const fanout = makeFanout({
      reviewerResults: [
        {
          kind: 'code',
          status: 'done',
          costUsd: 0.01,
          durationMs: 50,
          commentPosted: true,
          findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
          commentBody: 'code issue',
        },
        {
          kind: 'security',
          status: 'done',
          costUsd: 0.01,
          durationMs: 50,
          commentPosted: true,
          findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
          commentBody: 'security issue',
        },
        {
          kind: 'test',
          status: 'done',
          costUsd: 0.01,
          durationMs: 50,
          commentPosted: true,
          findings: { critical: 0, high: 0, medium: 1, low: 0, info: 0 },
          commentBody: 'missing test',
        },
      ],
    });

    const findingsByKind = buildFindingsByKind(fanout, 'external blocker text');

    expect(findingsByKind.get('security')).toBe('security issue');
    expect(findingsByKind.get('test')).toBe('missing test');
    expect(findingsByKind.get('code')).toContain('code issue');
    expect(findingsByKind.get('code')).toContain('## External review blockers');
    expect(findingsByKind.get('code')).toContain('external blocker text');
  });

  it('uses external blockers alone when code reviewer posted no comment', () => {
    const fanout = makeFanout({
      reviewerResults: [
        {
          kind: 'security',
          status: 'done',
          costUsd: 0.01,
          durationMs: 50,
          commentPosted: true,
          findings: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
          commentBody: 'security only',
        },
      ],
    });

    const findingsByKind = buildFindingsByKind(fanout, 'external blocker');

    expect(findingsByKind.get('security')).toBe('security only');
    expect(findingsByKind.get('code')).toBe('## External review blockers\n\nexternal blocker');
  });
});

describe('formatExternalBlockersForRemediation', () => {
  it('includes severity, summary, path, and fix hints', () => {
    const body = formatExternalBlockersForRemediation([
      {
        id: '1',
        severity: 'high',
        blocking: true,
        summary: 'Missing null check',
        path: 'src/a.ts',
        detail: 'value may be undefined',
        fixHint: 'Add optional chaining',
      },
    ]);

    expect(body).toContain('**HIGH**: Missing null check');
    expect(body).toContain('File: src/a.ts');
    expect(body).toContain('value may be undefined');
    expect(body).toContain('Fix: Add optional chaining');
  });
});

describe('approval verdict and own-head callbacks (#175)', () => {
  const HEAD_A = 'a'.repeat(40);
  const HEAD_B = 'b'.repeat(40);
  const transition = vi.fn().mockResolvedValue({ currentStage: 'code-review' });
  const runGit: RunGit = vi.fn().mockResolvedValue({ stdout: '' });
  const clean = { status: 'clean', blockers: [], advisories: [] } satisfies ExternalReviewResult;
  const notConfigured = { status: 'skipped', reason: 'not_configured' } as const;

  const gh = (...shas: string[]) => {
    const queue = [...shas];
    return vi.fn(async () => ({ stdout: `${queue.length > 1 ? queue.shift() : queue[0]}\n` }));
  };
  const reviewed = (
    overrides: Partial<ReviewerFanoutResult> = {},
    findings?: ReviewerResult['findings'],
  ) => makeFanout({ reviewedHead: HEAD_A, ...overrides }, findings);
  const external: Product = { ...baseProduct, review: { external: { provider: 'coderabbit' } } };

  const run = (
    overrides: Partial<Parameters<typeof runCodeReviewLoop>[0]> = {},
    product: Product = baseProduct,
  ) =>
    runCodeReviewLoop({
      externalId: 'issue_1',
      product,
      prUrl: PR_URL,
      codeRepo: product.code_repos[0]!,
      githubToken: 'token',
      runtime: new MockAgentRuntime({ messages: [] }),
      transition: transition as ItemTransitionFn,
      runGit,
      runGh: gh(HEAD_A),
      sleep: async () => {},
      ...overrides,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchSpecForPlan).mockReset().mockResolvedValue(null);
    vi.mocked(fanoutReviewers).mockReset().mockResolvedValue(reviewed());
    vi.mocked(shouldRemediate).mockReset().mockReturnValue(false);
    vi.mocked(runExternalReviewIfConfigured).mockReset().mockResolvedValue(notConfigured);
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue([]);
    vi.mocked(handleRemediationResult).mockReset().mockResolvedValue({
      status: 'done',
      costUsd: 0,
      durationMs: 0,
      commentPosted: true,
      pushed: true,
      commitSha: HEAD_B,
    });
  });

  it('is clean when one head was reviewed, is still current and external is not configured', async () => {
    const result = await run();

    expect(result.status).toBe('done');
    expect(result.approval).toEqual({ verdict: 'clean', reviewedSha: HEAD_A });
  });

  it('is clean when the external reviewer returned clean for the same head', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue(clean);

    const result = await run({ targetRevision: HEAD_A }, external);

    expect(result.approval).toEqual({ verdict: 'clean', reviewedSha: HEAD_A });
  });

  it.each([
    ['the head moved after the fan-out', { runGh: gh(HEAD_B) }, {}],
    [
      'the final head lookup fails',
      {
        runGh: vi.fn(async () => {
          throw new Error('gh failed');
        }),
      },
      {},
    ],
    ['the reviewed head is unknown', {}, { reviewedHead: undefined }],
  ])('reports missing_evidence when %s', async (_label, overrides, fanout) => {
    vi.mocked(fanoutReviewers).mockResolvedValue(reviewed(fanout));

    const result = await run(overrides);

    expect(result.status).toBe('done');
    expect(result.approval?.verdict).toBe('missing_evidence');
  });

  it('reports missing_evidence when a reviewer wrote no review', async () => {
    const fanout = reviewed();
    fanout.reviewerResults[0]!.evidenceMissing = true;
    vi.mocked(fanoutReviewers).mockResolvedValue(fanout);

    const result = await run();

    expect(result.approval).toEqual({ verdict: 'missing_evidence', reviewedSha: HEAD_A });
  });

  it('reports missing_evidence when the external result is for another head', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue(clean);

    const result = await run(
      { targetRevision: HEAD_A, runGh: gh(HEAD_B, HEAD_B, HEAD_A) },
      external,
    );

    expect(result.approval?.verdict).toBe('missing_evidence');
  });

  it('is clean when every external blocker was suppressed (#175 owner decision)', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'needs_fixes',
      blockers: [
        { id: 'x', severity: 'low', blocking: true, summary: 'flaky heartbeat timeout assertion' },
      ],
      advisories: [],
    });
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(
      parseFalsePositivesCatalog(
        '## Known pattern\n\n**Pattern:** flaky heartbeat timeout assertion\n',
      ),
    );

    const result = await run({ targetRevision: HEAD_A }, external);

    expect(result.status).toBe('done');
    expect(result.approval).toEqual({ verdict: 'clean', reviewedSha: HEAD_A });
  });

  it('still needs evidence for the head when external blockers were suppressed', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'needs_fixes',
      blockers: [
        { id: 'x', severity: 'low', blocking: true, summary: 'flaky heartbeat timeout assertion' },
      ],
      advisories: [],
    });
    vi.mocked(fetchFalsePositivesCatalog).mockResolvedValue(
      parseFalsePositivesCatalog(
        '## Known pattern\n\n**Pattern:** flaky heartbeat timeout assertion\n',
      ),
    );

    const result = await run({}, external);

    expect(result.approval).toEqual({ verdict: 'missing_evidence', reviewedSha: HEAD_A });
  });

  it('keeps needs_fixes when the external result names no blocker', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'needs_fixes',
      blockers: [],
      advisories: [],
    });

    const result = await run({ targetRevision: HEAD_A }, external);

    expect(result.approval).toEqual({ verdict: 'needs_fixes', reviewedSha: HEAD_A });
  });

  it('reports missing_evidence when a provider ran without a pinned revision', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue(clean);

    const result = await run({}, external);

    expect(result.status).toBe('done');
    expect(result.approval).toEqual({ verdict: 'missing_evidence', reviewedSha: HEAD_A });
  });

  it.each([
    [false, 'reviewer_unavailable'],
    [true, 'reviewer_timeout'],
  ])('maps a fan-out with no results (timeout: %s) to %s', async (timedOut, verdict) => {
    const reviewerResults: ReviewerResult[] = timedOut
      ? [
          {
            kind: 'code',
            status: 'error',
            costUsd: 0,
            durationMs: 0,
            commentPosted: false,
            timedOut,
          },
        ]
      : [];
    vi.mocked(fanoutReviewers).mockResolvedValue(
      reviewed({ status: 'error', error: 'boom', reviewerResults }),
    );

    const result = await run();

    expect(result.status).toBe('error');
    expect(result.approval).toEqual({ verdict, reviewedSha: HEAD_A });
  });

  it('maps an incomplete fan-out with results to reviewer_unavailable', async () => {
    vi.mocked(fanoutReviewers).mockResolvedValue(reviewed({ status: 'error', error: 'boom' }));

    const result = await run();

    expect(result.approval?.verdict).toBe('reviewer_unavailable');
  });

  const loop = (extra: Record<string, unknown>): Product => ({
    ...baseProduct,
    review: { loop: extra as unknown as NonNullable<Product['review']>['loop'] },
  });

  it.each([
    ['max_cycles', loop({ max_cycles: 1 }), undefined],
    ['no_progress', loop({ max_cycles: 5, stop_rule: { no_progress_cycles: 1 } }), undefined],
    [
      'max_cycles_cumulative',
      loop({ max_cycles: 5, max_cycles_cumulative: 1 }),
      { cyclesTotal: 1, noProgressStreak: 0 },
    ],
  ])('reports an %s escalation with its reason', async (reason, product, ledger) => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(
      reviewed({}, { critical: 1, high: 0, medium: 0, low: 0, info: 0 }),
    );

    const result = await run(
      { reviewLoopLedgerEntry: ledger as ReviewLoopLedgerEntry | undefined },
      product,
    );

    expect(result.approval).toEqual({ verdict: 'escalated', reason, reviewedSha: HEAD_A });
  });

  it('reports an adjudication conflict as escalated', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(buildReviewAdjudicatorParams).mockReturnValue({
      specialistId: 'review-adjudicator',
      prompt: 'adjudicate',
      workdir: '/tmp/ws',
      productSlug: 'test',
      externalId: 'issue_1',
      permissionMode: 'bypassPermissions',
    });
    vi.mocked(handleReviewAdjudicatorResult)
      .mockReset()
      .mockResolvedValue({
        status: 'done',
        costUsd: 0,
        durationMs: 0,
        commentPosted: true,
        parsed: { status: 'HUMAN_REQUIRED', unifiedPlan: '' },
      } as unknown as Awaited<ReturnType<typeof handleReviewAdjudicatorResult>>);

    const adjudicating = loop({ adjudication: { enabled: true } });
    const result = await run(
      {},
      {
        ...adjudicating,
        specialists: {
          ...adjudicating.specialists,
          'review-adjudicator': { runtime: 'claude_code', model: 'm' },
        },
      },
    );

    expect(result.approval).toEqual({
      verdict: 'escalated',
      reason: 'adjudication_conflict',
      reviewedSha: HEAD_A,
    });
  });

  it.each([
    [false, 'needs_fixes'],
    [true, 'reviewer_timeout'],
  ])('maps a failed remediation (timeout: %s) to %s', async (timedOut, verdict) => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(handleRemediationResult).mockResolvedValue({
      status: 'error',
      costUsd: 0,
      durationMs: 0,
      commentPosted: false,
      pushed: false,
      error: 'agent failed',
      ...(timedOut ? { timedOut } : {}),
    });

    const result = await run({}, loop({ adjudication: { enabled: false } }));

    expect(result.status).toBe('error');
    expect(result.approval).toEqual({ verdict, reviewedSha: HEAD_A });
  });

  it('reports the external escalate outcome as escalated', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'escalate',
      reason: 'review_md_missing',
    });

    const result = await run({ targetRevision: HEAD_A }, external);

    expect(result.approval).toEqual({
      verdict: 'escalated',
      reason: 'external_escalate',
      reviewedSha: HEAD_A,
    });
  });

  it.each([
    ['execution_unavailable', 'reviewer_unavailable'],
    ['timeout', 'reviewer_timeout'],
    ['head_mismatch', 'missing_evidence'],
    ['missing_evidence', 'missing_evidence'],
  ])('maps a repeated external skip (%s) to %s', async (providerReason, verdict) => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'skipped',
      reason: 'unavailable',
      providerReason,
    });

    const result = await run({ targetRevision: HEAD_A }, external);

    expect(result.escalationReason).toBe('external_repeated_skip');
    expect(result.approval).toEqual({ verdict, reviewedSha: HEAD_A });
  });

  it('reports missing_evidence when the external result stays stale', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue(clean);
    let n = 0;
    const runGh = vi.fn(async () => ({
      stdout: `${(0x1000 + n++).toString(16).padStart(40, '0')}\n`,
    }));

    const result = await run({ targetRevision: HEAD_A, runGh }, external);

    expect(result.approval?.verdict).toBe('missing_evidence');
  });

  it('gives no verdict for a deferred external review', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      status: 'deferred',
      reason: 'analysis_pending',
    });

    const result = await run(
      { targetRevision: HEAD_A, onExternalReviewDeferred: vi.fn() },
      external,
    );

    expect(result.status).toBe('deferred');
    expect(result.approval).toEqual({ verdict: 'deferred' });
  });

  it('passes onReviewHead to the fan-out of every cycle', async () => {
    vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValue(false);
    const onReviewHead = vi.fn(async () => 'proceed' as const);

    await run({ onReviewHead }, loop({ adjudication: { enabled: false } }));

    const calls = vi.mocked(fanoutReviewers).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call[7]?.onReviewHead === onReviewHead)).toBe(true);
  });

  it('ends a held fan-out with verdict held and no remediation', async () => {
    vi.mocked(shouldRemediate).mockReturnValue(true);
    vi.mocked(fanoutReviewers).mockResolvedValue(
      reviewed({ held: true, status: 'error', reviewerResults: [] }),
    );

    const result = await run({ onReviewHead: () => 'held' });

    expect(result.status).toBe('error');
    expect(result.approval).toEqual({ verdict: 'held' });
    expect(buildRemediationParams).not.toHaveBeenCalled();
  });

  it('hands onBeforeOwnPush to both push paths', async () => {
    vi.mocked(shouldRemediate).mockReturnValueOnce(true).mockReturnValue(false);
    const onBeforeOwnPush = vi.fn();

    await run({ onBeforeOwnPush }, loop({ adjudication: { enabled: false } }));

    expect(vi.mocked(fanoutReviewers).mock.calls[0]![7]).toMatchObject({ onBeforeOwnPush });
    expect(vi.mocked(handleRemediationResult).mock.calls[0]![9]).toBe(onBeforeOwnPush);
  });

  it('gives the summary comment the verdict and reviewed head', async () => {
    vi.mocked(runExternalReviewIfConfigured).mockResolvedValue({
      ...clean,
      advisories: [{ id: 'a', severity: 'low', blocking: false, summary: 's' }],
    });

    await run({ targetRevision: HEAD_A }, external);

    expect(upsertReviewLoopSummaryComment).toHaveBeenCalledWith(
      expect.objectContaining({ verdict: 'clean', reviewedSha: HEAD_A }),
    );
  });
});
