/**
 * Pieces of the tracked loop that the review-item pass (#174) reuses:
 * `adjudicateFindings` (extracted from the remediation pass) and the external
 * wait's `stopOnHeadChange` option. Tracked-loop behaviour with defaults is
 * covered, unchanged, by code-review-loop.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeRepo, Product } from '@helm/shared';
import type { AgentSession, IAgentRuntime, SpawnParams } from '../runtime.js';
import type { RunGh, RunGit } from '../specialists/git-helpers.js';
import type { ReviewerFanoutResult } from '../specialists/reviewer-fanout.js';
import * as codeWorkspaceModule from '../specialists/code-workspace.js';
import * as fetchProductContextModule from '../specialists/fetch-product-context.js';
import * as reviewAdjudicatorModule from '../specialists/review-adjudicator.js';
import * as externalRunModule from '../external-review/run.js';
import { adjudicateFindings, runExternalReviewWithStopRule } from './code-review-loop.js';
import { resolveReviewLoopConfig } from './config.js';
import type { ReviewPrContext } from './pr-context.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const PR_URL = 'https://github.com/o/r/pull/9';
const codeRepo: CodeRepo = { url: 'https://github.com/o/r', default_branch: 'main', role: 'app' };

const product = {
  helm_version: '0',
  product: { slug: 'p', name: 'P' },
  issue_tracker: {
    provider: 'github_projects',
    org: 'o',
    project_number: 1,
    custom_field_name: 'S',
  },
  code_repos: [codeRepo],
  knowledge_repo: { url: 'https://github.com/o/k', default_branch: 'main' },
  workflow: {
    stages_enabled: ['code-review'],
    designer_gate: 'skip',
    qa_gate: 'skip',
    readiness_gate: 'skip',
    final_stage: 'released',
  },
  specialists: {
    'code-reviewer': { runtime: 'claude_code', model: 'm' },
    'review-adjudicator': { runtime: 'claude_code', model: 'm' },
  },
  review: { external: { provider: 'local-ai-reviewer' } },
} as unknown as Product;

const prContext: ReviewPrContext = {
  title: 'Fix',
  body: 'Body',
  baseRef: 'develop',
  baseSha: BASE,
  headSha: HEAD,
  knowledge: { unavailable: false },
};

const fanoutResult: ReviewerFanoutResult = {
  reviewerResults: [
    {
      kind: 'code',
      status: 'done',
      costUsd: 0,
      durationMs: 0,
      commentPosted: true,
      commentBody: '- **HIGH** · bug',
    },
  ],
  prUrl: PR_URL,
  status: 'done',
  costUsd: 0,
  durationMs: 0,
};

function runtime(): IAgentRuntime & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    spawn: vi.fn(async (params: SpawnParams): Promise<AgentSession> => {
      prompts.push(params.prompt);
      return {
        id: 's',
        status: 'done',
        onMessage: vi.fn(),
        send: vi.fn(),
        cancel: vi.fn(),
        wait: vi.fn().mockResolvedValue({
          status: 'done',
          finalOutput: '',
          totalCostUsd: 0.5,
          durationMs: 30,
        }),
      };
    }),
  };
}

beforeEach(() => {
  vi.spyOn(codeWorkspaceModule, 'provisionReviewerWorkspace').mockResolvedValue({
    workspacePath: '/tmp/helm-test-adjudicator',
    branchName: 'fix/x',
    artifactsPath: '/tmp/helm-test-adjudicator-artifacts',
  });
  vi.spyOn(reviewAdjudicatorModule, 'handleReviewAdjudicatorResult').mockResolvedValue({
    status: 'done',
    costUsd: 0.5,
    durationMs: 30,
    commentPosted: true,
    parsed: {
      status: 'HUMAN_REQUIRED',
      unifiedPlan: '',
      body: '',
      conflictsSection: '',
      conflicts: [],
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('adjudicateFindings', () => {
  const baseInput = () => ({
    externalId: 'x',
    product,
    prUrl: PR_URL,
    codeRepo,
    branchName: 'fix/x',
    githubToken: 't',
    fanoutResult,
    totalCost: 1,
    maxDuration: 10,
    loopConfig: resolveReviewLoopConfig(product),
  });

  it('is skipped when adjudication is disabled', async () => {
    const rt = runtime();
    const outcome = await adjudicateFindings({
      ...baseInput(),
      runtime: rt,
      loopConfig: { ...resolveReviewLoopConfig(product), adjudicationEnabled: false },
    });
    expect(outcome).toEqual({ status: 'skipped' });
    expect(rt.spawn).not.toHaveBeenCalled();
  });

  it('fetches the spec for a tracked item, as before the extraction', async () => {
    const specSpy = vi
      .spyOn(fetchProductContextModule, 'fetchSpecForPlan')
      .mockResolvedValue('SPEC');
    const rt = runtime();
    const outcome = await adjudicateFindings({ ...baseInput(), runtime: rt });

    expect(specSpy).toHaveBeenCalledTimes(1);
    expect(rt.prompts[0]).toContain('## Spec');
    expect(outcome).toMatchObject({ status: 'human_required', totalCost: 1.5, maxDuration: 30 });
  });

  it('with prContext: no spec fetch, the base is fetched and the prompt carries the PR', async () => {
    const specSpy = vi.spyOn(fetchProductContextModule, 'fetchSpecForPlan');
    const baseSpy = vi.spyOn(codeWorkspaceModule, 'fetchReviewBase').mockResolvedValue(undefined);
    const rt = runtime();
    const runGit: RunGit = vi.fn(async () => {
      expect(rt.spawn).not.toHaveBeenCalled();
      return { stdout: '' };
    });
    const outcome = await adjudicateFindings({ ...baseInput(), runtime: rt, runGit, prContext });

    expect(runGit).toHaveBeenCalledWith(['checkout', '--quiet', '--detach', HEAD], {
      cwd: '/tmp/helm-test-adjudicator',
    });
    expect(specSpy).not.toHaveBeenCalled();
    expect(baseSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        baseSha: BASE,
        headSha: HEAD,
        workspacePath: '/tmp/helm-test-adjudicator',
      }),
      runGit,
    );
    expect(rt.prompts[0]).toContain(`git diff ${BASE}...${HEAD}`);
    expect(rt.prompts[0]).toContain('No remediation runs on this PR');
    expect(outcome.status).toBe('human_required');
  });
});

describe('runExternalReviewWithStopRule stopOnHeadChange', () => {
  const runGhAt =
    (head: string): RunGh =>
    async () => ({ stdout: `${head}\n` });

  it('stops at once with a head_changed skip pinned to the new head', async () => {
    const spy = vi
      .spyOn(externalRunModule, 'runExternalReviewIfConfigured')
      .mockResolvedValue({ status: 'clean', blockers: [], advisories: [] });

    const outcome = await runExternalReviewWithStopRule(
      { product, prUrl: PR_URL, githubToken: 't', targetRevision: HEAD, runGh: runGhAt(OTHER) },
      resolveReviewLoopConfig(product),
      undefined,
      { stopOnHeadChange: true },
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({
      kind: 'continue',
      external: { status: 'skipped', reason: 'unavailable', providerReason: 'head_changed' },
      targetRevision: OTHER,
    });
  });

  it('without the option, retries on the new head as before', async () => {
    const spy = vi
      .spyOn(externalRunModule, 'runExternalReviewIfConfigured')
      .mockResolvedValue({ status: 'clean', blockers: [], advisories: [] });
    const outcome = await runExternalReviewWithStopRule(
      { product, prUrl: PR_URL, githubToken: 't', targetRevision: HEAD, runGh: runGhAt(OTHER) },
      resolveReviewLoopConfig(product),
    );

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]![3]).toBe(OTHER);
    expect(outcome).toMatchObject({ kind: 'continue', targetRevision: OTHER });
  });
});
