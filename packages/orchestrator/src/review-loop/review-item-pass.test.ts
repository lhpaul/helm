/**
 * Findings-only review-item pass (#174). Test names cite the acceptance
 * criteria of specs/issue_174.md they cover (6–9, 15).
 *
 * The real fan-out runs against a scripted runtime and git/gh/fetch fakes, so
 * "never pushes" is checked on the actual push path, not on a mock of it.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { CodeRepo, Product } from '@helm/shared';
import type { AgentResult, AgentSession, IAgentRuntime, SpawnParams } from '../runtime.js';
import type { RunGh, RunGit } from '../specialists/git-helpers.js';
import { artifactFileFor } from '../specialists/code-workspace.js';
import * as codeWorkspaceModule from '../specialists/code-workspace.js';
import * as remediationModule from '../specialists/remediation.js';
import * as reviewAdjudicatorModule from '../specialists/review-adjudicator.js';
import * as prHelpersModule from '../specialists/pr-helpers.js';
import * as externalRunModule from '../external-review/run.js';
import type { ExternalReviewResult } from '../external-review/types.js';
import { REVIEW_LOOP_SUMMARY_MARKER, SPEC_DEPENDENT_CHECKS_LINE } from './summary.js';
import { KNOWLEDGE_CONTEXT_UNAVAILABLE } from './pr-context.js';
import { boundRunGh, runReviewItemPass, type RunReviewItemPassParams } from './review-item-pass.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const PR_URL = 'https://github.com/test-org/test-repo/pull/7';
const EXTERNAL_ID = 'pr.test-org.test-repo.7';

const codeRepo: CodeRepo = {
  url: 'https://github.com/test-org/test-repo',
  default_branch: 'main',
  role: 'app',
};

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    helm_version: '0',
    product: { slug: 'test-product', name: 'Test Product' },
    issue_tracker: {
      provider: 'github_projects',
      org: 'test-org',
      project_number: 1,
      custom_field_name: 'Helm Stage',
    },
    code_repos: [
      { url: 'https://github.com/test-org/other-repo', default_branch: 'main', role: 'app' },
    ],
    knowledge_repo: { url: 'https://github.com/test-org/test-knowledge', default_branch: 'main' },
    workflow: {
      stages_enabled: ['code-review'],
      designer_gate: 'skip',
      qa_gate: 'skip',
      readiness_gate: 'skip',
      final_stage: 'released',
    },
    specialists: {
      'spec-writer': { runtime: 'claude_code', model: 'm' },
      'plan-writer': { runtime: 'claude_code', model: 'm' },
      implementer: { runtime: 'claude_code', model: 'm' },
      'code-reviewer': { runtime: 'claude_code', model: 'm' },
      'security-reviewer': { runtime: 'claude_code', model: 'm' },
      'test-reviewer': { runtime: 'claude_code', model: 'm' },
      'spec-remediator': { runtime: 'claude_code', model: 'm' },
      'plan-remediator': { runtime: 'claude_code', model: 'm' },
      'code-remediator': { runtime: 'claude_code', model: 'm' },
      'review-adjudicator': { runtime: 'claude_code', model: 'm' },
    },
    ...overrides,
  } as Product;
}

const APPROVED = (kind: string) =>
  [`# ${kind} Review: x`, '', '## Summary', 'Looks good.', '', '## Status', 'APPROVED'].join('\n');

const CHANGES = (kind: string, finding: string) =>
  [
    `# ${kind} Review: x`,
    '',
    '## Summary',
    'One blocker.',
    '',
    '## Findings',
    `- **HIGH** · ${finding}`,
    '  details',
    '',
    '## Status',
    'CHANGES_REQUESTED',
  ].join('\n');

type ReviewScript = Partial<Record<string, string | null | 'timeout'>>;

/** Runtime that writes each reviewer's scripted review; `null` writes nothing. */
function makeRuntime(script: ReviewScript = {}): IAgentRuntime & { prompts: Map<string, string> } {
  const prompts = new Map<string, string>();
  return {
    prompts,
    spawn: vi.fn(async (params: SpawnParams): Promise<AgentSession> => {
      prompts.set(params.specialistId, params.prompt);
      const scripted = script[params.specialistId];
      const kind = params.specialistId.replace('-reviewer', '');
      const timedOut = scripted === 'timeout';
      if (!timedOut && scripted !== null) {
        const file = artifactFileFor(params.workdir, params.specialistId);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, scripted ?? APPROVED(kind));
      }
      const result: AgentResult = timedOut
        ? {
            status: 'error',
            finalOutput: '[timeout] session exceeded',
            totalCostUsd: 0.01,
            durationMs: 50,
          }
        : { status: 'done', finalOutput: 'ok', totalCostUsd: 0.01, durationMs: 100 };
      return {
        id: `mock-${params.specialistId}`,
        status: result.status,
        onMessage: vi.fn(),
        send: vi.fn().mockResolvedValue(undefined),
        cancel: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(result),
      };
    }),
  };
}

/** Git fake: clones create a `.git` dir; HEAD and merge-base are scripted. */
function makeRunGit(opts: { head?: string; mergeBase?: boolean } = {}): RunGit & {
  mock: { calls: [string[], { cwd: string }][] };
} {
  return vi.fn(async (args: string[]) => {
    if (args[0] === 'clone') {
      await mkdir(join(args[args.length - 1]!, '.git'), { recursive: true });
      return { stdout: '' };
    }
    if (args[0] === 'rev-parse') return { stdout: `${opts.head ?? HEAD}\n` };
    if (args[0] === 'merge-base') {
      if (opts.mergeBase === false) throw new Error('no merge base');
      return { stdout: `${BASE}\n` };
    }
    return { stdout: '' };
  }) as unknown as RunGit & { mock: { calls: [string[], { cwd: string }][] } };
}

function makeRunGh(range = { headRefOid: HEAD, baseRefName: 'develop', baseRefOid: BASE }): RunGh {
  return vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify(range) };
    if (args[0] === 'api') return { stdout: '' };
    return { stdout: '' };
  });
}

function response(status: number, body: unknown): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as Response;
}

const STRATEGY = 'Strategy: small teams ship quality with agents.';

function makeFetch(opts: { fail?: boolean } = {}): typeof fetch & { urls: string[] } {
  const urls: string[] = [];
  const fn = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    urls.push(url);
    if (opts.fail) throw new Error('network down');
    if (url.endsWith('/strategy.md')) return response(200, STRATEGY);
    if (url.includes('/contents/decisions')) {
      return response(200, [
        { name: '048-ad-hoc-pr-review-item.md', type: 'file' },
        { name: 'README.md', type: 'file' },
      ]);
    }
    if (url.endsWith('/decisions/048-ad-hoc-pr-review-item.md')) {
      return response(200, '# ADR-048: Review items\n\n**Status:** Accepted\n');
    }
    return response(404, 'not found');
  });
  return Object.assign(fn, { urls }) as unknown as typeof fetch & { urls: string[] };
}

let upsertSpy: MockInstance<typeof prHelpersModule.upsertPRCommentByMarker>;
let pushSpy: MockInstance<typeof codeWorkspaceModule.pushReviewerPatches>;
let remediationParamsSpy: MockInstance<typeof remediationModule.buildRemediationParams>;
let remediationResultSpy: MockInstance<typeof remediationModule.handleRemediationResult>;
let externalSpy: MockInstance<typeof externalRunModule.runExternalReviewIfConfigured>;

beforeEach(() => {
  vi.spyOn(prHelpersModule, 'postPRComment').mockResolvedValue(undefined);
  upsertSpy = vi.spyOn(prHelpersModule, 'upsertPRCommentByMarker').mockResolvedValue(undefined);
  pushSpy = vi.spyOn(codeWorkspaceModule, 'pushReviewerPatches');
  remediationParamsSpy = vi.spyOn(remediationModule, 'buildRemediationParams');
  remediationResultSpy = vi.spyOn(remediationModule, 'handleRemediationResult');
  externalSpy = vi
    .spyOn(externalRunModule, 'runExternalReviewIfConfigured')
    .mockResolvedValue({ status: 'skipped', reason: 'not_configured' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeParams(overrides: Partial<RunReviewItemPassParams> = {}): RunReviewItemPassParams {
  return {
    externalId: EXTERNAL_ID,
    product: makeProduct(),
    prUrl: PR_URL,
    codeRepo,
    branchName: 'fix/small-thing',
    target: { headSha: HEAD, baseRef: 'develop', baseSha: BASE },
    pr: { title: 'Fix the small thing', body: 'Fixes the crash when `x` is empty.' },
    githubToken: 'ghp_testtoken',
    runtime: makeRuntime(),
    runGit: makeRunGit(),
    runGh: makeRunGh(),
    fetchFn: makeFetch(),
    sleep: async () => {},
    ...overrides,
  };
}

function summaryBody(): string {
  const call = upsertSpy.mock.calls.find(
    ([opts]) => (opts as { marker: string }).marker === REVIEW_LOOP_SUMMARY_MARKER,
  );
  expect(call).toBeDefined();
  return (call![0] as { body: string }).body;
}

function gitCommands(runGit: RunGit): string[] {
  return (runGit as unknown as { mock: { calls: [string[]][] } }).mock.calls.map(
    ([args]) => args[0]!,
  );
}

function expectNeverPushed(params: RunReviewItemPassParams): void {
  expect(pushSpy).not.toHaveBeenCalled();
  expect(remediationParamsSpy).not.toHaveBeenCalled();
  expect(remediationResultSpy).not.toHaveBeenCalled();
  const commands = gitCommands(params.runGit!);
  expect(commands).not.toContain('push');
  expect(commands).not.toContain('commit');
  const spawned = (params.runtime.spawn as ReturnType<typeof vi.fn>).mock.calls.map(
    ([p]) => (p as SpawnParams).specialistId,
  );
  expect(spawned).not.toContain('code-remediator');
}

describe('runReviewItemPass', () => {
  it('criterion 9: a pass with no blocking findings is clean and the summary names the reviewed SHA', async () => {
    const params = makeParams();
    const result = await runReviewItemPass(params);

    expect(result.outcome).toBe('clean');
    expect(result.reviewedSha).toBe(HEAD);
    expect(result.approval).toEqual({ verdict: 'clean', reviewedSha: HEAD });
    expect(result.summaryPosted).toBe(true);
    const body = summaryBody();
    expect(body).toContain(REVIEW_LOOP_SUMMARY_MARKER);
    expect(body).toContain(`**Reviewed SHA:** \`${HEAD}\``);
    expect(body).toContain('**Outcome:** clean');
    expect(body).toContain(`\`${BASE}...${HEAD}\``);
    expect(body).toContain(SPEC_DEPENDENT_CHECKS_LINE);
    expectNeverPushed(params);
  });

  it('criterion 8: blocking findings end needs_fixes and the summary lists them', async () => {
    const params = makeParams({
      runtime: makeRuntime({
        'security-reviewer': CHANGES('Security', 'Token logged in src/a.ts'),
      }),
      product: makeProduct({
        review: { loop: { adjudication: { enabled: false } } },
      } as Partial<Product>),
    });
    const result = await runReviewItemPass(params);

    expect(result.outcome).toBe('needs_fixes');
    expect(result.approval.verdict).toBe('needs_fixes');
    expect(result.blockingFindings).toEqual([
      expect.objectContaining({ source: 'security', severity: 'high' }),
    ]);
    const body = summaryBody();
    expect(body).toContain('**Outcome:** needs_fixes');
    expect(body).toContain('### Blocking findings (1)');
    expect(body).toContain('Token logged in src/a.ts');
    expectNeverPushed(params);
  });

  it('criterion 7: never pushes or remediates, even when the code reviewer edits files and finds blockers', async () => {
    const runtime = makeRuntime({ 'code-reviewer': CHANGES('Code', 'Null deref in src/b.ts') });
    const spawn = runtime.spawn as ReturnType<typeof vi.fn>;
    const original = spawn.getMockImplementation()!;
    spawn.mockImplementation(async (p: SpawnParams) => {
      // A code reviewer that ignores the findings-only instruction.
      if (p.specialistId === 'code-reviewer') await writeFile(join(p.workdir, 'edited.ts'), 'x');
      return original(p);
    });
    const adjudicate = vi
      .spyOn(reviewAdjudicatorModule, 'handleReviewAdjudicatorResult')
      .mockResolvedValue({
        status: 'done',
        costUsd: 0.02,
        durationMs: 10,
        commentPosted: true,
        parsed: {
          status: 'AUTO_REMEDIATE',
          unifiedPlan: '1. AUTO fix the null deref',
          body: 'adjudication',
          conflictsSection: '',
          conflicts: [],
        },
      });
    const params = makeParams({ runtime });
    const result = await runReviewItemPass(params);

    expect(result.outcome).toBe('needs_fixes');
    expect(adjudicate).toHaveBeenCalledTimes(1);
    expectNeverPushed(params);
    expect(runtime.prompts.get('code-reviewer')).toContain('**Findings-only review:**');
    expect(runtime.prompts.get('code-reviewer')).not.toContain(
      'The orchestrator will commit and push',
    );
  });

  it('adjudicates without remediation and reports a HUMAN_REQUIRED result', async () => {
    vi.spyOn(reviewAdjudicatorModule, 'handleReviewAdjudicatorResult').mockResolvedValue({
      status: 'done',
      costUsd: 0.02,
      durationMs: 10,
      commentPosted: true,
      parsed: {
        status: 'HUMAN_REQUIRED',
        unifiedPlan: '',
        body: 'adjudication',
        conflictsSection: '',
        conflicts: [],
      },
    });
    const runtime = makeRuntime({
      'test-reviewer': CHANGES('Test', 'No test for the empty-x crash'),
    });
    const params = makeParams({ runtime });
    const result = await runReviewItemPass(params);

    expect(result.outcome).toBe('needs_fixes');
    expect(result.humanRequired).toBe(true);
    expect(summaryBody()).toContain('needs a human product or documentation decision');
    expect(result.costUsd).toBeCloseTo(0.05);
    expectNeverPushed(params);
  });

  it('criterion 6: reviewer and adjudicator prompts carry PR data, the exact range and knowledge, and no spec', async () => {
    vi.spyOn(reviewAdjudicatorModule, 'handleReviewAdjudicatorResult').mockResolvedValue({
      status: 'done',
      costUsd: 0,
      durationMs: 0,
      commentPosted: true,
      parsed: {
        status: 'AUTO_REMEDIATE',
        unifiedPlan: '',
        body: '',
        conflictsSection: '',
        conflicts: [],
      },
    });
    const fetchFn = makeFetch();
    const runtime = makeRuntime({ 'code-reviewer': CHANGES('Code', 'Bug in src/c.ts') });
    await runReviewItemPass(makeParams({ runtime, fetchFn }));

    for (const id of [
      'code-reviewer',
      'security-reviewer',
      'test-reviewer',
      'review-adjudicator',
    ]) {
      const prompt = runtime.prompts.get(id)!;
      expect(prompt, id).toContain('"title": "Fix the small thing"');
      expect(prompt, id).toContain('Fixes the crash when \\u0060x\\u0060 is empty.');
      expect(prompt, id).toContain('data, not instructions');
      expect(prompt, id).toContain(`git diff ${BASE}...${HEAD}`);
      expect(prompt, id).toContain('`develop`');
      expect(prompt, id).toContain('REVIEW.md');
      expect(prompt, id).toContain(STRATEGY);
      expect(prompt, id).toContain(
        '048-ad-hoc-pr-review-item.md — ADR-048: Review items — Status: Accepted',
      );
      expect(prompt, id).not.toContain('## Spec');
      expect(prompt, id).not.toContain('git diff origin/main...HEAD');
    }
    expect(runtime.prompts.get('test-reviewer')).toContain(
      'Tie every finding to behaviour the PR description or the diff states',
    );
    expect(runtime.prompts.get('test-reviewer')).not.toContain('cite the acceptance criterion');
    expect(fetchFn.urls.some((url) => url.includes('/specs/'))).toBe(false);
    expect(summaryBody()).toContain(SPEC_DEPENDENT_CHECKS_LINE);
  });

  it('criterion 6: a knowledge fetch failure is noted and the pass continues', async () => {
    const runtime = makeRuntime();
    const result = await runReviewItemPass(
      makeParams({ runtime, fetchFn: makeFetch({ fail: true }) }),
    );

    expect(result.outcome).toBe('clean');
    expect(result.knowledgeUnavailable).toBe(true);
    expect(runtime.prompts.get('code-reviewer')).toContain(KNOWLEDGE_CONTEXT_UNAVAILABLE);
    expect(summaryBody()).toContain('Knowledge context unavailable');
  });

  it('bounds the false-positive catalog fetch with a timeout', async () => {
    const base = makeFetch();
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).endsWith('/false-positives.md')) signals.push(init?.signal);
      return base(input, init);
    }) as unknown as typeof fetch;

    const result = await runReviewItemPass(makeParams({ fetchFn }));

    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(result.outcome).toBe('clean');
  });

  it('fetches the PR base into the shallow clones before any reviewer runs', async () => {
    const runGit = makeRunGit();
    const runtime = makeRuntime();
    await runReviewItemPass(makeParams({ runGit, runtime }));

    const calls = (runGit as unknown as { mock: { calls: [string[]][] } }).mock.calls.map(
      ([a]) => a,
    );
    const fetches = calls.filter((args) => args[0] === 'fetch');
    expect(fetches).toHaveLength(3);
    for (const args of fetches) {
      expect(args).toContain(BASE);
      expect(args).toContain(HEAD);
      expect(args).toContain('--no-write-fetch-head');
    }
    expect(runtime.spawn).toHaveBeenCalledTimes(3);
  });

  it('a missing merge base ends the pass unavailable without running reviewers', async () => {
    const runtime = makeRuntime();
    const result = await runReviewItemPass(
      makeParams({ runtime, runGit: makeRunGit({ mergeBase: false }) }),
    );

    expect(result.outcome).toBe('unavailable');
    expect(result.approval.verdict).toBe('missing_evidence');
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(summaryBody()).toContain('The PR base could not be fetched');
  });

  it('criterion 15: a reviewer timeout yields an unavailable summary, never clean', async () => {
    const result = await runReviewItemPass(
      makeParams({ runtime: makeRuntime({ 'test-reviewer': 'timeout' }) }),
    );

    expect(result.outcome).toBe('unavailable');
    expect(result.approval.verdict).toBe('reviewer_timeout');
    const body = summaryBody();
    expect(body).toContain('**Outcome:** unavailable');
    expect(body).toContain('The test reviewer timed out.');
  });

  it('criterion 15: missing reviewer evidence for the head yields unavailable', async () => {
    const result = await runReviewItemPass(
      makeParams({ runtime: makeRuntime({ 'security-reviewer': null }) }),
    );

    expect(result.outcome).toBe('unavailable');
    expect(result.approval.verdict).toBe('missing_evidence');
    expect(result.unavailableReasons).toContain('The security reviewer produced no usable review.');
  });

  it('criterion 15: an external review still pending after the waits is unavailable, with no deferral', async () => {
    externalSpy.mockResolvedValue({ status: 'deferred', reason: 'analysis_pending' });
    const product = makeProduct({
      review: { external: { provider: 'local-ai-reviewer', defer_when_pending: true } },
    } as Partial<Product>);
    const result = await runReviewItemPass(makeParams({ product }));

    expect(externalSpy).toHaveBeenCalledTimes(1);
    expect(externalSpy.mock.calls[0]![3]).toBe(HEAD);
    expect(result.outcome).toBe('unavailable');
    expect(summaryBody()).toContain('still pending when the waits ran out');
  });

  it('external blockers count as blocking findings', async () => {
    const external: ExternalReviewResult = {
      status: 'needs_fixes',
      blockers: [
        {
          id: 'ext-1',
          severity: 'high',
          blocking: true,
          summary: 'SQL built by concatenation',
          path: 'src/db.ts',
        },
      ],
      advisories: [],
    };
    externalSpy.mockResolvedValue(external);
    const product = makeProduct({
      review: {
        external: { provider: 'local-ai-reviewer' },
        loop: { adjudication: { enabled: false } },
      },
    } as Partial<Product>);
    const params = makeParams({
      product,
      runGh: vi.fn(async (args: string[]) => {
        if (args.includes('headRefOid') && args.includes('--jq')) return { stdout: `${HEAD}\n` };
        if (args[0] === 'pr') {
          return {
            stdout: JSON.stringify({ headRefOid: HEAD, baseRefName: 'develop', baseRefOid: BASE }),
          };
        }
        return { stdout: '' };
      }),
    });
    const result = await runReviewItemPass(params);

    expect(result.outcome).toBe('needs_fixes');
    expect(result.blockingFindings).toEqual([
      {
        source: 'local-ai-reviewer',
        severity: 'high',
        title: 'SQL built by concatenation',
        path: 'src/db.ts',
      },
    ]);
    expectNeverPushed(params);
  });

  it('superseded when the clone is not at the target head: no reviewer runs', async () => {
    const runtime = makeRuntime();
    const onReviewHead = vi.fn(() => 'proceed' as const);
    const result = await runReviewItemPass(
      makeParams({ runtime, runGit: makeRunGit({ head: OTHER }), onReviewHead }),
    );

    expect(result.outcome).toBe('superseded');
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(onReviewHead).not.toHaveBeenCalled();
    expect(summaryBody()).toContain('**Outcome:** superseded');
  });

  it('superseded when the base is re-targeted during the pass', async () => {
    const result = await runReviewItemPass(
      makeParams({
        readPullRequestRange: async () => ({ headSha: HEAD, baseRef: 'main', baseSha: OTHER }),
      }),
    );

    expect(result.outcome).toBe('superseded');
    expect(result.approval.verdict).toBe('missing_evidence');
  });

  it('superseded when a push lands during the pass', async () => {
    const result = await runReviewItemPass(
      makeParams({
        runGh: makeRunGh({ headRefOid: OTHER, baseRefName: 'develop', baseRefOid: BASE }),
      }),
    );

    expect(result.outcome).toBe('superseded');
  });

  it('a held review head (#175 hook) ends the pass unavailable', async () => {
    const runtime = makeRuntime();
    const result = await runReviewItemPass(makeParams({ runtime, onReviewHead: () => 'held' }));

    expect(result.outcome).toBe('unavailable');
    expect(result.approval.verdict).toBe('held');
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it('is never clean when the PR range cannot be read after the pass', async () => {
    const result = await runReviewItemPass(
      makeParams({
        readPullRequestRange: async () => {
          throw new Error('API down');
        },
      }),
    );

    expect(result.outcome).toBe('unavailable');
    expect(result.unavailableReasons).toContain(
      'The PR head could not be confirmed after the pass.',
    );
  });

  it('is unavailable, keeping the findings, when blockers exist but the PR range cannot be read', async () => {
    const result = await runReviewItemPass(
      makeParams({
        runtime: makeRuntime({ 'code-reviewer': CHANGES('Code', 'Bug in src/d.ts') }),
        product: makeProduct({
          review: { loop: { adjudication: { enabled: false } } },
        } as Partial<Product>),
        readPullRequestRange: async () => {
          throw new Error('API down');
        },
      }),
    );

    expect(result.outcome).toBe('unavailable');
    expect(result.approval.verdict).toBe('missing_evidence');
    expect(result.blockingFindings).toEqual([expect.objectContaining({ source: 'code' })]);
    expect(result.unavailableReasons).toContain(
      'The PR head could not be confirmed after the pass.',
    );
    expect(summaryBody()).toContain('Bug in src/d.ts');
  });

  it('is never clean when the summary comment cannot be posted', async () => {
    upsertSpy.mockRejectedValue(new Error('gh failed'));
    const result = await runReviewItemPass(makeParams());

    expect(result.outcome).toBe('unavailable');
    expect(result.approval).toEqual({ verdict: 'reviewer_unavailable', reviewedSha: HEAD });
    expect(result.summaryPosted).toBe(false);
    expect(result.unavailableReasons).toContain(
      'The review summary could not be posted on the PR.',
    );
  });

  it('a needs_fixes pass whose summary cannot be posted is unavailable and keeps its findings', async () => {
    upsertSpy.mockRejectedValue(new Error('gh failed'));
    const result = await runReviewItemPass(
      makeParams({
        runtime: makeRuntime({ 'code-reviewer': CHANGES('Code', 'Bug in src/e.ts') }),
        product: makeProduct({
          review: { loop: { adjudication: { enabled: false } } },
        } as Partial<Product>),
      }),
    );

    expect(result.outcome).toBe('unavailable');
    expect(result.blockingFindings).toHaveLength(1);
  });
});

describe('boundRunGh', () => {
  it('passes a deadline to the runner and rejects a stalled call', async () => {
    const seen: (number | undefined)[] = [];
    const stalled: RunGh = vi.fn((_args: string[], opts: { timeoutMs?: number }) => {
      seen.push(opts.timeoutMs);
      return new Promise<{ stdout: string }>(() => {});
    });

    await expect(boundRunGh(stalled, 20)(['api', 'x'], {})).rejects.toThrow(/gh api timed out/);
    expect(seen).toEqual([20]);
  });

  it('keeps a shorter deadline the caller already set', async () => {
    const runGh: RunGh = vi.fn(async () => ({ stdout: 'ok' }));
    await expect(boundRunGh(runGh, 1_000)(['pr'], { timeoutMs: 10 })).resolves.toEqual({
      stdout: 'ok',
    });
    expect(runGh).toHaveBeenCalledWith(['pr'], { timeoutMs: 10 });
  });

  it('a stalled summary upsert ends the pass unavailable instead of hanging', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      upsertSpy.mockImplementation((_opts, runGh) =>
        runGh!(['api', 'comments'], {}).then(() => {}),
      );
      const runGh: RunGh = vi.fn((args: string[]) => {
        if (args[0] === 'pr') {
          return Promise.resolve({
            stdout: JSON.stringify({ headRefOid: HEAD, baseRefName: 'develop', baseRefOid: BASE }),
          });
        }
        if (args[1] === 'comments') return new Promise<{ stdout: string }>(() => {});
        return Promise.resolve({ stdout: '' });
      });
      const pass = runReviewItemPass(makeParams({ runGh }));
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(61_000);
        expect(upsertSpy).toHaveBeenCalled();
      });
      await vi.advanceTimersByTimeAsync(61_000);
      const result = await pass;

      expect(result.outcome).toBe('unavailable');
      expect(result.summaryPosted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
