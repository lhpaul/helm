import { createHmac, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseProductConfig } from '@helm/shared';
import { app } from '../app.js';
import {
  _resetForTests,
  getGitHubAdapter,
  getIssueTrackerAdapter,
  getProductConfig,
} from '../services/index.js';
import {
  installReviewApprovalService,
  ReviewApprovalService,
} from '../services/review-approval.js';
import { fakeReviewGitHub, type FakeReviewGitHub } from '../test-support/fake-review-github.js';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const {
  mockParseWebhook,
  mockCreate,
  mockTransition,
  mockTransitionIfCurrentStage,
  mockList,
  mockGet,
  mockGetProductRegistry,
  mockCreateJobIfNoRunning,
  mockUpdateJob,
  mockSetSubStage,
  mockEnsureSubStages,
  mockScheduleItemDispatch,
  mockPersistReviewDispatchIntent,
  mockReplayPendingReviewDispatchForItem,
  mockPeekPendingExternalReviewByRevision,
  mockClearPendingExternalReview,
  mockResumePendingExternalReview,
  mockResumePendingExternalReviewByRevision,
  mockRecordEarlyExternalReviewReadiness,
  mockResolveOpenPrMetadata,
  mockAuthorHasWriteAccess,
  mockGetPrimaryCodeRepo,
  mockListPrIssueComments,
  mockUpsertResolvedProductDecision,
  mockUpsertAcceptedFinding,
  mockDispatchStageHandler,
  mockResolveSpecialistId,
  mockCreateRuntimeForProduct,
} = vi.hoisted(() => ({
  mockParseWebhook: vi.fn(),
  mockCreate: vi.fn(),
  mockTransition: vi.fn(),
  mockTransitionIfCurrentStage: vi.fn(),
  mockList: vi.fn(),
  mockGet: vi.fn(),
  mockGetProductRegistry: vi.fn(),
  mockCreateJobIfNoRunning: vi.fn(),
  mockUpdateJob: vi.fn(),
  mockSetSubStage: vi.fn(),
  mockEnsureSubStages: vi.fn(),
  mockScheduleItemDispatch: vi.fn(),
  mockPersistReviewDispatchIntent: vi.fn(),
  mockReplayPendingReviewDispatchForItem: vi.fn(),
  mockPeekPendingExternalReviewByRevision: vi.fn(),
  mockClearPendingExternalReview: vi.fn(),
  mockResumePendingExternalReview: vi.fn(),
  mockResumePendingExternalReviewByRevision: vi.fn(),
  mockRecordEarlyExternalReviewReadiness: vi.fn(),
  mockResolveOpenPrMetadata: vi.fn(),
  mockAuthorHasWriteAccess: vi.fn(),
  mockGetPrimaryCodeRepo: vi.fn(),
  mockListPrIssueComments: vi.fn(),
  mockUpsertResolvedProductDecision: vi.fn(),
  mockUpsertAcceptedFinding: vi.fn(),
  mockDispatchStageHandler: vi.fn(),
  mockResolveSpecialistId: vi.fn(),
  mockCreateRuntimeForProduct: vi.fn(),
}));

vi.mock('@helm/orchestrator', async (importOriginal) => {
  const real = await importOriginal<typeof import('@helm/orchestrator')>();
  return {
    ...real,
    dispatchStageHandler: mockDispatchStageHandler,
    resolveSpecialistId: mockResolveSpecialistId,
  };
});

vi.mock('../services/dispatch-scheduler.js', () => ({
  DUPLICATE_TARGET_REVISION: 'Duplicate target revision',
  DRAFT_REVIEWER_NO_LONGER_APPLICABLE: 'Draft reviewer no longer applicable',
  NO_MATCHING_PENDING_EXTERNAL_REVIEW: 'No matching pending external review',
  recordEarlyExternalReviewReadiness: mockRecordEarlyExternalReviewReadiness,
  scheduleItemDispatch: mockScheduleItemDispatch,
  persistReviewDispatchIntent: mockPersistReviewDispatchIntent,
  replayPendingReviewDispatchForItem: mockReplayPendingReviewDispatchForItem,
  peekPendingExternalReviewByRevision: mockPeekPendingExternalReviewByRevision,
  clearPendingExternalReview: mockClearPendingExternalReview,
  resumePendingExternalReview: mockResumePendingExternalReview,
  resumePendingExternalReviewByRevision: mockResumePendingExternalReviewByRevision,
}));

vi.mock('../services/github-pr.js', () => ({
  resolveOpenPrMetadata: mockResolveOpenPrMetadata,
  authorHasWriteAccess: mockAuthorHasWriteAccess,
  getPrimaryCodeRepo: mockGetPrimaryCodeRepo,
  listPrIssueComments: mockListPrIssueComments,
  parseGitHubRepoUrl: (url: string) => {
    const parsed = new URL(url);
    const [owner, repoWithSuffix] = parsed.pathname.replace(/^\/+/, '').split('/');
    return { owner, repo: repoWithSuffix?.replace(/\.git$/, '') };
  },
}));

vi.mock('../services/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/index.js')>();
  return {
    ...real,
    getGitHubAdapter: vi.fn().mockResolvedValue({ parseWebhook: mockParseWebhook }),
    // Writeback (ADR-033) resolves the tracker adapter through this accessor.
    getIssueTrackerAdapter: vi
      .fn()
      .mockResolvedValue({ setSubStage: mockSetSubStage, ensureSubStages: mockEnsureSubStages }),
    getItemStore: vi.fn().mockResolvedValue({
      create: mockCreate,
      transition: mockTransition,
      transitionIfCurrentStage: mockTransitionIfCurrentStage,
      list: mockList,
      get: mockGet,
      upsertResolvedProductDecision: mockUpsertResolvedProductDecision,
      upsertAcceptedFinding: mockUpsertAcceptedFinding,
    }),
    getProductRegistry: mockGetProductRegistry,
    getJobStore: vi.fn().mockResolvedValue({
      createJobIfNoRunning: mockCreateJobIfNoRunning,
      updateJob: mockUpdateJob,
    }),
    getProductConfig: vi.fn().mockResolvedValue({
      product: { slug: 'test-app', name: 'Test' },
      issue_tracker: {
        provider: 'github_projects',
        org: 'test-org',
        project_number: 1,
        custom_field_name: 'Helm Stage',
      },
      code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
      knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
      workflow: { final_stage: 'released' },
    }),
  };
});

vi.mock('../services/runtime-factory.js', () => ({
  createRuntimeForProduct: mockCreateRuntimeForProduct,
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

const TEST_SECRET = 'test-webhook-secret';

function sign(body: string): string {
  return 'sha256=' + createHmac('sha256', TEST_SECRET).update(body).digest('hex');
}

async function post(
  body: string,
  eventType = 'issues',
  overrideSig?: string | null,
): Promise<Response> {
  const sig = overrideSig === null ? undefined : (overrideSig ?? sign(body));
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-github-event': eventType,
    'x-github-delivery': 'abc-123',
  };
  if (sig !== undefined) headers['x-hub-signature-256'] = sig;
  return app.request('/api/webhooks/github', { method: 'POST', headers, body });
}

function parsedGitHubProduct(reviewBlock = '') {
  return parseProductConfig(
    `
helm_version: "0"
product:
  slug: test-app
  name: Test
issue_tracker:
  provider: github_projects
  org: test-org
  project_number: 1
code_repos:
  - url: https://github.com/test-org/test-repo
    default_branch: main
    role: app
knowledge_repo:
  url: https://github.com/test-org/test-repo
  default_branch: main
workflow:
  stages_enabled: [discovery, spec-draft, spec-ready, plan-draft, plan-ready, code-review, merged, released]
${reviewBlock}
specialists:
  spec-writer: { runtime: claude_code, model: claude-sonnet-4-6 }
  plan-writer: { runtime: claude_code, model: claude-sonnet-4-6 }
  implementer: { runtime: claude_code, model: claude-sonnet-4-6 }
  code-reviewer: { runtime: claude_code, model: claude-sonnet-4-6 }
  security-reviewer: { runtime: claude_code, model: claude-sonnet-4-6 }
  test-reviewer: { runtime: claude_code, model: claude-sonnet-4-6 }
  spec-remediator: { runtime: claude_code, model: claude-sonnet-4-6 }
  plan-remediator: { runtime: claude_code, model: claude-sonnet-4-6 }
  code-remediator: { runtime: claude_code, model: claude-sonnet-4-6 }
`.trim(),
  );
}

/** Builds a real pull_request webhook payload (parsed by the pure parseGitHubWebhook). */
function mergedPrPayload(
  headRef: string,
  opts: {
    action?: string;
    merged?: boolean;
    senderLogin?: string;
    prNumber?: number;
    headSha?: string;
    omitPrNumber?: boolean;
    omitHeadSha?: boolean;
    owner?: string;
    repo?: string;
    headOwner?: string | null;
    headRepo?: string | null;
  } = {},
): string {
  const owner = opts.owner ?? 'test-org';
  const repo = opts.repo ?? 'test-repo';
  const headOwner = opts.headOwner === undefined ? owner : opts.headOwner;
  const headRepo = opts.headRepo === undefined ? repo : opts.headRepo;
  const head: Record<string, unknown> = {
    ref: headRef,
  };
  if (!opts.omitHeadSha) head.sha = opts.headSha ?? 'sha-sync-1';
  if (headOwner != null && headRepo != null) {
    head.repo = { name: headRepo, owner: { login: headOwner } };
  }
  const pullRequest: Record<string, unknown> = {
    id: 1000 + (opts.prNumber ?? 42),
    merged: opts.merged ?? true,
    head,
  };
  if (!opts.omitPrNumber) pullRequest.number = opts.prNumber ?? 42;
  const payload: Record<string, unknown> = {
    action: opts.action ?? 'closed',
    pull_request: pullRequest,
    repository: {
      name: repo,
      owner: { login: owner },
    },
  };
  if (opts.senderLogin) {
    payload.sender = { login: opts.senderLogin };
  }
  return JSON.stringify(payload);
}

function prCommentPayload(
  body: string,
  opts: {
    action?: string;
    prNumber?: number;
    owner?: string;
    repo?: string;
    authorLogin?: string;
  } = {},
): string {
  return JSON.stringify({
    action: opts.action ?? 'created',
    issue: { number: opts.prNumber ?? 42, pull_request: { url: 'https://api.github.com/pr' } },
    comment: { body, user: { login: opts.authorLogin ?? 'maintainer' } },
    repository: {
      name: opts.repo ?? 'test-repo',
      owner: { login: opts.owner ?? 'test-org' },
    },
  });
}

function readyCheckRunPayload(
  opts: {
    conclusion?: string;
    prNumber?: number;
    headSha?: string;
    headRef?: string;
    noPullRequests?: boolean;
    owner?: string;
    repo?: string;
  } = {},
): string {
  return JSON.stringify({
    action: 'completed',
    check_run: {
      name: 'Bugbot / Review',
      status: 'completed',
      conclusion: opts.conclusion ?? 'success',
      head_sha: opts.headSha ?? 'sha-42',
      app: { slug: 'bugbot' },
      pull_requests: opts.noPullRequests
        ? []
        : [
            {
              number: opts.prNumber ?? 42,
              head: { ref: opts.headRef ?? 'helm/impl/issue_42' },
            },
          ],
    },
    repository: {
      name: opts.repo ?? 'test-repo',
      owner: { login: opts.owner ?? 'test-org' },
    },
  });
}

/** Retired Haystack identity — must never be trusted as readiness (issue #85). */
function retiredHaystackCheckRunPayload(): string {
  return JSON.stringify({
    action: 'completed',
    check_run: {
      name: 'Haystack / Review',
      status: 'completed',
      conclusion: 'success',
      head_sha: 'sha-42',
      app: { slug: 'haystack-code-reviewer-pr-hook' },
      pull_requests: [{ number: 42, head: { ref: 'helm/impl/issue_42' } }],
    },
    repository: { name: 'test-repo', owner: { login: 'test-org' } },
  });
}

function bugbotCheckRunPayload(
  opts: {
    action?: string;
    checkName?: string;
    appSlug?: string;
    appName?: string;
    status?: string;
    conclusion?: string;
    prNumber?: number;
    headSha?: string;
    headRef?: string;
    owner?: string;
    repo?: string;
  } = {},
): string {
  return JSON.stringify({
    action: opts.action ?? 'completed',
    check_run: {
      name: opts.checkName ?? 'Bugbot / Review',
      status: opts.status ?? 'completed',
      conclusion: opts.conclusion ?? 'neutral',
      head_sha: opts.headSha ?? 'sha-42',
      app: { slug: opts.appSlug ?? 'bugbot', name: opts.appName },
      pull_requests: [
        {
          number: opts.prNumber ?? 42,
          head: { ref: opts.headRef ?? 'helm/impl/issue_42' },
        },
      ],
    },
    repository: {
      name: opts.repo ?? 'test-repo',
      owner: { login: opts.owner ?? 'test-org' },
    },
  });
}

function genericStatusPayload(
  opts: {
    targetRevision?: string;
    prNumber?: number;
    headRef?: string;
    owner?: string;
    repo?: string;
  } = {},
): string {
  const prNumber = opts.prNumber ?? 42;
  return JSON.stringify({
    context: 'Bugbot / Review',
    state: 'success',
    sha: opts.targetRevision ?? 'sha-42',
    target_url: `https://github.com/${opts.owner ?? 'test-org'}/${opts.repo ?? 'test-repo'}/pull/${prNumber}/checks`,
    branches: [{ name: opts.headRef ?? 'helm/impl/issue_42' }],
    repository: {
      name: opts.repo ?? 'test-repo',
      owner: { login: opts.owner ?? 'test-org' },
    },
  });
}

function coderabbitStatusPayload(
  opts: {
    context?: string;
    senderLogin?: string;
    targetRevision?: string;
    owner?: string;
    repo?: string;
  } = {},
): string {
  return JSON.stringify({
    context: opts.context ?? 'CodeRabbit',
    state: 'success',
    sha: opts.targetRevision ?? 'sha-42',
    description: 'Review completed',
    sender: { login: opts.senderLogin ?? 'coderabbitai[bot]' },
    repository: {
      name: opts.repo ?? 'test-repo',
      owner: { login: opts.owner ?? 'test-org' },
    },
  });
}

const MARKDOWN_DECISION = [
  '<!-- helm:product-decision -->',
  '- **product_decision** · Pick direction',
  '- **Chosen option:** Option A',
].join('\n');

const LEGACY_STRUCTURED_DECISION = [
  '<!-- helm:product-decision -->',
  'Conflict kind: product_decision',
  'Conflict title: Pick direction',
  'Chosen option: Option A',
].join('\n');

const SPEC_STRUCTURED_DECISION = [
  '<!-- helm:product-decision -->',
  '- **Conflict:** product_decision · Pick direction',
  '- **Chosen:** Option A',
].join('\n');

const ACCEPT_FINDING_COMMENT = [
  '<!-- helm:accept-finding -->',
  '**Finding title:** Unit smoke does not exercise Expo Router navigation',
  '**Severity:** MEDIUM',
  '**Rationale:** AC #4 closed on the Vitest smoke; Maestro is separate work.',
].join('\n');

const ACCEPT_FINDING_HIGH_COMMENT = [
  '<!-- helm:accept-finding -->',
  '**Finding title:** Unvalidated input reaches the query builder',
  '**Severity:** HIGH',
  '**Rationale:** we will fix it later',
].join('\n');

const HUMAN_REQUIRED_ADJUDICATION = [
  '# Review Adjudication: issue_42',
  '',
  '## Conflicts',
  '- **product_decision** · Pick direction',
  '  Option A: keep the current review-loop behavior.',
  '  Option B: change review-loop behavior.',
  '',
  '## Unified remediation plan',
  '- **DEFERRED** · Pick direction — awaiting human decision',
  '',
  '## Status',
  'HUMAN_REQUIRED',
].join('\n');

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('POST /api/webhooks/github', () => {
  beforeEach(async () => {
    _resetForTests();
    vi.clearAllMocks();
    process.env.GITHUB_WEBHOOK_SECRET = TEST_SECRET;
    process.env.GITHUB_TOKEN = 'test-github-token';
    // clearAllMocks does not reset implementations, so a per-describe override
    // (e.g. the Linear block) would otherwise leak into later tests. Re-establish
    // the default GitHub Projects config and a working adapter before each test.
    vi.mocked(getProductConfig).mockResolvedValue({
      product: { slug: 'test-app', name: 'Test' },
      issue_tracker: {
        provider: 'github_projects',
        org: 'test-org',
        project_number: 1,
        custom_field_name: 'Helm Stage',
      },
      code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
      knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
      workflow: { final_stage: 'released' },
    } as never);
    vi.mocked(getGitHubAdapter).mockResolvedValue({ parseWebhook: mockParseWebhook } as never);
    // Writeback adapter stub (ADR-033): ensureSubStages + setSubStage resolve so
    // a successful writeback can be asserted; clearAllMocks wiped the impls.
    mockEnsureSubStages.mockResolvedValue(undefined);
    mockSetSubStage.mockResolvedValue(undefined);
    mockScheduleItemDispatch.mockResolvedValue({ scheduled: true, jobId: 'job-sync-1' });
    mockPersistReviewDispatchIntent.mockResolvedValue(undefined);
    mockReplayPendingReviewDispatchForItem.mockResolvedValue(undefined);
    mockPeekPendingExternalReviewByRevision.mockResolvedValue(null);
    mockResumePendingExternalReview.mockResolvedValue({ scheduled: true, jobId: 'job-resume-1' });
    mockResumePendingExternalReviewByRevision.mockResolvedValue({
      scheduled: true,
      jobId: 'job-resume-by-revision-1',
      externalId: 'issue_42',
    });
    mockRecordEarlyExternalReviewReadiness.mockResolvedValue({ recorded: true });
    mockGetPrimaryCodeRepo.mockReturnValue({ owner: 'test-org', repo: 'test-repo' });
    mockAuthorHasWriteAccess.mockResolvedValue(true);
    mockResolveOpenPrMetadata.mockResolvedValue({
      owner: 'test-org',
      repo: 'test-repo',
      number: 42,
      headRef: 'helm/impl/issue_42',
      headSha: 'sha-42',
      htmlUrl: 'https://github.com/test-org/test-repo/pull/42',
    });
    mockListPrIssueComments.mockResolvedValue([{ id: 1, body: HUMAN_REQUIRED_ADJUDICATION }]);
    mockUpsertResolvedProductDecision.mockResolvedValue({
      inserted: true,
      state: { currentStage: 'code-review' },
    });
    mockUpsertAcceptedFinding.mockResolvedValue({
      inserted: true,
      state: { currentStage: 'code-review' },
    });
    mockGetProductRegistry.mockResolvedValue([await getProductConfig()]);
    mockCreateJobIfNoRunning.mockResolvedValue({
      job: {
        jobId: 'job-sync-1',
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'reviewer-fanout',
        status: 'running',
        startedAt: '2026-07-22T10:00:00.000Z',
      },
    });
    mockUpdateJob.mockResolvedValue(undefined);
    mockDispatchStageHandler.mockResolvedValue({ status: 'done' });
    mockResolveSpecialistId.mockReturnValue('reviewer-fanout');
    mockCreateRuntimeForProduct.mockReturnValue({ spawn: vi.fn() });
    mockGet.mockResolvedValue(null);
    vi.mocked(getIssueTrackerAdapter).mockResolvedValue({
      setSubStage: mockSetSubStage,
      ensureSubStages: mockEnsureSubStages,
    } as never);
  });

  afterEach(() => {
    delete process.env.GITHUB_WEBHOOK_SECRET;
    delete process.env.GITHUB_TOKEN;
    delete process.env.HELM_DATA_DIR;
  });

  describe('authentication', () => {
    it('returns 503 when GITHUB_WEBHOOK_SECRET is not set', async () => {
      delete process.env.GITHUB_WEBHOOK_SECRET;
      const res = await post('{}');
      expect(res.status).toBe(503);
    });

    it('returns 401 when signature is missing', async () => {
      const res = await post('{}', 'issues', null);
      expect(res.status).toBe(401);
    });

    it('returns 401 when signature is invalid', async () => {
      const res = await post(
        '{}',
        'issues',
        'sha256=deadbeef00000000000000000000000000000000000000000000000000000000',
      );
      expect(res.status).toBe(401);
    });

    it('does not apply the cross-origin guard to signed webhooks (#162)', async () => {
      const body = 'not-json';
      const res = await app.request('/api/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'issues',
          'x-github-delivery': 'abc-123',
          'x-hub-signature-256': sign(body),
          origin: 'https://evil.example',
          'sec-fetch-site': 'cross-site',
        },
        body,
      });
      // Reaches the handler past signature verification (400 = JSON parse), not 403.
      expect(res.status).toBe(400);
    });

    it('returns 400 when body is not valid JSON (but signature is valid)', async () => {
      const body = 'not-json';
      const res = await post(body, 'issues', sign(body));
      expect(res.status).toBe(400);
    });
  });

  describe('dispatch: item_created', () => {
    it('calls itemStore.create and returns 200', async () => {
      const body = JSON.stringify({ action: 'opened', issue: { number: 42 } });
      mockParseWebhook.mockReturnValue({
        type: 'item_created',
        externalId: 'issue_42',
        timestamp: 't',
      });
      mockCreate.mockResolvedValue({ history: [] });

      const res = await post(body);

      expect(res.status).toBe(200);
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          productSlug: 'test-app',
          triggeredBy: 'webhook:github-projects',
        }),
      );
    });

    it('replays pending draft review dispatch after item creation', async () => {
      const body = JSON.stringify({ action: 'opened', issue: { number: 42 } });
      mockParseWebhook.mockReturnValue({
        type: 'item_created',
        externalId: 'issue_42',
        timestamp: 't',
      });
      mockCreate.mockResolvedValue({ history: [] });

      const res = await post(body, 'issues');
      expect(res.status).toBe(200);
      expect(mockReplayPendingReviewDispatchForItem).toHaveBeenCalledWith({
        product: expect.objectContaining({ product: { slug: 'test-app', name: 'Test' } }),
        productSlug: 'test-app',
        externalId: 'issue_42',
      });
    });

    it('returns 200 when item already exists (idempotent)', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({
        type: 'item_created',
        externalId: 'issue_1',
        timestamp: 't',
      });
      const { ItemAlreadyExistsError } = await import('../services/errors.js');
      mockCreate.mockRejectedValue(new ItemAlreadyExistsError('issue_1'));

      const res = await post(body);
      expect(res.status).toBe(200);
    });
  });

  describe('dispatch: item_updated with subStage', () => {
    it('calls itemStore.transition and returns 200', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({
        type: 'item_updated',
        externalId: 'issue_5',
        subStage: 'spec-ready',
        timestamp: 't',
      });
      mockTransition.mockResolvedValue({ history: [] });

      const res = await post(body, 'projects_v2_item');
      expect(res.status).toBe(200);
      expect(mockTransition).toHaveBeenCalledWith(
        expect.objectContaining({ externalId: 'issue_5', toStage: 'spec-ready' }),
      );
      // Anti-echo (ADR-033): this transition is tracker-originated
      // (webhook:github-projects), so it must NOT be written back — otherwise it
      // would loop tracker → store → tracker.
      expect(mockSetSubStage).not.toHaveBeenCalled();
    });

    it('replays pending draft review dispatch after a tracker stage transition', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({
        type: 'item_updated',
        externalId: 'issue_5',
        subStage: 'spec-draft',
        timestamp: 't',
      });
      mockTransition.mockResolvedValue({ history: [], currentStage: 'spec-draft' });

      const res = await post(body, 'projects_v2_item');
      expect(res.status).toBe(200);
      expect(mockReplayPendingReviewDispatchForItem).toHaveBeenCalledWith({
        product: expect.objectContaining({ product: { slug: 'test-app', name: 'Test' } }),
        productSlug: 'test-app',
        externalId: 'issue_5',
      });
    });

    it.each([{ subStage: 'spec-draft' }, { subStage: 'plan-draft' }])(
      'replays pending review dispatch for $subStage when early loop is disabled',
      async ({ subStage }) => {
        const product = parsedGitHubProduct(
          ['review:', '  early_loop:', '    enabled: false'].join('\n'),
        );
        vi.mocked(getProductConfig).mockResolvedValue(product as never);
        const body = JSON.stringify({});
        mockParseWebhook.mockReturnValue({
          type: 'item_updated',
          externalId: 'issue_5',
          subStage,
          timestamp: 't',
        });
        mockTransition.mockResolvedValue({ history: [], currentStage: subStage });

        const res = await post(body, 'projects_v2_item');
        expect(res.status).toBe(200);
        expect(mockReplayPendingReviewDispatchForItem).toHaveBeenCalledWith({
          product: expect.objectContaining({ review: { early_loop: { enabled: false } } }),
          productSlug: 'test-app',
          externalId: 'issue_5',
        });
      },
    );

    it('returns 200 on WorkflowTransitionError (not a delivery problem)', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({
        type: 'item_updated',
        externalId: 'issue_5',
        subStage: 'released',
        timestamp: 't',
      });
      const { WorkflowTransitionError } = await import('@helm/workflow');
      mockTransition.mockRejectedValue(
        new WorkflowTransitionError('Invalid transition', 'discovery', 'released'),
      );

      const res = await post(body, 'projects_v2_item');
      expect(res.status).toBe(200);
    });

    it('returns 200 on ItemNotFoundError (not a delivery problem)', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({
        type: 'item_updated',
        externalId: 'issue_99',
        subStage: 'spec-ready',
        timestamp: 't',
      });
      const { ItemNotFoundError } = await import('../services/errors.js');
      mockTransition.mockRejectedValue(new ItemNotFoundError('issue_99'));

      const res = await post(body, 'projects_v2_item');
      expect(res.status).toBe(200);
    });

    it('returns 200 when replay fails after a successful stage transition', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({
        type: 'item_updated',
        externalId: 'issue_5',
        subStage: 'spec-draft',
        timestamp: 't',
      });
      mockTransition.mockResolvedValue({ history: [], currentStage: 'spec-draft' });
      mockReplayPendingReviewDispatchForItem.mockRejectedValue(new Error('github lookup failed'));

      const res = await post(body, 'projects_v2_item');
      expect(res.status).toBe(200);
      expect(mockTransition).toHaveBeenCalled();
      expect(mockReplayPendingReviewDispatchForItem).toHaveBeenCalled();
    });

    it('still transitions when product config load fails before replay', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({
        type: 'item_updated',
        externalId: 'issue_5',
        subStage: 'spec-draft',
        timestamp: 't',
      });
      mockTransition.mockResolvedValue({ history: [], currentStage: 'spec-draft' });
      const product = {
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
      };
      // Calls: provider gating, the transition's product slug, then replay (fails).
      vi.mocked(getProductConfig)
        .mockResolvedValueOnce(product as never)
        .mockResolvedValueOnce(product as never)
        .mockRejectedValueOnce(new Error('product config unavailable'));

      const res = await post(body, 'projects_v2_item');
      expect(res.status).toBe(200);
      expect(mockTransition).toHaveBeenCalledWith(
        expect.objectContaining({ externalId: 'issue_5', toStage: 'spec-draft' }),
      );
      expect(mockReplayPendingReviewDispatchForItem).not.toHaveBeenCalled();
    });

    it('still attempts replay when transition is a no-op WorkflowTransitionError', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({
        type: 'item_updated',
        externalId: 'issue_5',
        subStage: 'spec-draft',
        timestamp: 't',
      });
      const { WorkflowTransitionError } = await import('@helm/workflow');
      mockTransition.mockRejectedValue(
        new WorkflowTransitionError('already there', 'spec-draft', 'spec-draft'),
      );

      const res = await post(body, 'projects_v2_item');
      expect(res.status).toBe(200);
      expect(mockReplayPendingReviewDispatchForItem).toHaveBeenCalledWith({
        product: expect.objectContaining({ product: { slug: 'test-app', name: 'Test' } }),
        productSlug: 'test-app',
        externalId: 'issue_5',
      });
    });
  });

  describe('dispatch: other event types', () => {
    it('returns 200 for comment_added without calling create or transition', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({
        type: 'comment_added',
        externalId: 'issue_1',
        body: 'hi',
        timestamp: 't',
      });

      const res = await post(body, 'issue_comment');
      expect(res.status).toBe(200);
      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockTransition).not.toHaveBeenCalled();
    });

    it('returns 200 for unknown event type without dispatch', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({ type: 'unknown', raw: {} });

      const res = await post(body, 'push');
      expect(res.status).toBe(200);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('returns 200 for item_updated with only status (no subStage — no workflow action)', async () => {
      const body = JSON.stringify({});
      mockParseWebhook.mockReturnValue({
        type: 'item_updated',
        externalId: 'issue_3',
        status: 'closed',
        timestamp: 't',
      });

      const res = await post(body, 'issues');
      expect(res.status).toBe(200);
      expect(mockTransition).not.toHaveBeenCalled();
    });
  });

  describe('dispatch: operator accept-finding comment (ADR-043 §4)', () => {
    const inCodeReview = () =>
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

    it('records an authorized MEDIUM accept and redispatches reviewer-fanout', async () => {
      inCodeReview();

      const res = await post(prCommentPayload(ACCEPT_FINDING_COMMENT), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockAuthorHasWriteAccess).toHaveBeenCalledWith(
        expect.objectContaining({ login: 'maintainer' }),
      );
      expect(mockUpsertAcceptedFinding).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          finding: expect.objectContaining({
            fingerprint: 'test-fidelity',
            findingTitle: 'Unit smoke does not exercise Expo Router navigation',
            severity: 'MEDIUM',
            source: expect.objectContaining({
              provider: 'github',
              owner: 'test-org',
              repo: 'test-repo',
              prNumber: 42,
              authorLogin: 'maintainer',
            }),
          }),
          triggeredBy: 'webhook:pr-accept-finding-comment',
        }),
      );
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'reviewer-fanout',
        targetRevision: 'sha-42',
        prNumber: 42,
        triggeredBy: 'webhook:pr-accept-finding-comment',
      });
      // An accept settles no conflict, so it must not consult the adjudication record.
      expect(mockListPrIssueComments).not.toHaveBeenCalled();
    });

    it('refuses a HIGH accept and leaves it on the adjudication path', async () => {
      inCodeReview();

      const res = await post(prCommentPayload(ACCEPT_FINDING_HIGH_COMMENT), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockUpsertAcceptedFinding).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('ignores an author without write access', async () => {
      inCodeReview();
      mockAuthorHasWriteAccess.mockResolvedValue(false);

      const res = await post(prCommentPayload(ACCEPT_FINDING_COMMENT), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockUpsertAcceptedFinding).not.toHaveBeenCalled();
    });

    it('ignores a comment on a PR that is not an impl branch', async () => {
      inCodeReview();
      mockResolveOpenPrMetadata.mockResolvedValue({
        owner: 'test-org',
        repo: 'test-repo',
        number: 42,
        headRef: 'feature/some-branch',
        headSha: 'sha-42',
        htmlUrl: 'https://github.com/test-org/test-repo/pull/42',
      });

      const res = await post(prCommentPayload(ACCEPT_FINDING_COMMENT), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockUpsertAcceptedFinding).not.toHaveBeenCalled();
    });

    it('records without dispatching once the item has left code-review', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'merged',
        history: [],
      });
      mockUpsertAcceptedFinding.mockResolvedValue({
        inserted: true,
        state: { currentStage: 'merged' },
      });

      const res = await post(prCommentPayload(ACCEPT_FINDING_COMMENT), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockUpsertAcceptedFinding).toHaveBeenCalledTimes(1);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('does not redispatch on a webhook redelivery', async () => {
      inCodeReview();
      mockUpsertAcceptedFinding.mockResolvedValue({
        inserted: false,
        state: { currentStage: 'code-review' },
      });

      const res = await post(prCommentPayload(ACCEPT_FINDING_COMMENT), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('asks GitHub to retry when storing an authorized accept fails', async () => {
      inCodeReview();
      mockUpsertAcceptedFinding.mockRejectedValue(new Error('disk full'));

      const res = await post(prCommentPayload(ACCEPT_FINDING_COMMENT), 'issue_comment');

      expect(res.status).toBe(503);
    });

    it('leaves a product-decision comment to the decision path', async () => {
      inCodeReview();

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockUpsertAcceptedFinding).not.toHaveBeenCalled();
      expect(mockUpsertResolvedProductDecision).toHaveBeenCalled();
    });
  });

  describe('dispatch: pull_request_comment_created', () => {
    it('schedules reviewer-fanout for an authorized structured decision on the impl PR', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockAuthorHasWriteAccess).toHaveBeenCalledWith(
        expect.objectContaining({ login: 'maintainer' }),
      );
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'reviewer-fanout',
        targetRevision: 'sha-42',
        prNumber: 42,
        triggeredBy: 'webhook:pr-decision-comment',
      });
      expect(mockUpsertResolvedProductDecision).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          decision: expect.objectContaining({
            conflictKind: 'product_decision',
            conflictTitle: 'Pick direction',
            chosenOption: 'Option A',
            source: expect.objectContaining({
              provider: 'github',
              owner: 'test-org',
              repo: 'test-repo',
              prNumber: 42,
              authorLogin: 'maintainer',
            }),
          }),
          triggeredBy: 'webhook:pr-decision-comment',
        }),
      );
    });

    it('preserves fallback parsing for legacy structured decisions', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const res = await post(prCommentPayload(LEGACY_STRUCTURED_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          specialistId: 'reviewer-fanout',
        }),
      );
    });

    it('accepts the spec structured decision labels', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const res = await post(prCommentPayload(SPEC_STRUCTURED_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          specialistId: 'reviewer-fanout',
        }),
      );
    });

    it('keeps duplicate decisions idempotent before redispatching', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
      mockUpsertResolvedProductDecision.mockResolvedValue({
        inserted: false,
        state: { currentStage: 'code-review' },
      });

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockUpsertResolvedProductDecision).toHaveBeenCalledTimes(1);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          specialistId: 'reviewer-fanout',
        }),
      );
    });

    it('persists structured decisions after code-review without dispatching fanout', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'merged',
        history: [],
      });
      mockUpsertResolvedProductDecision.mockResolvedValue({
        inserted: true,
        state: { currentStage: 'merged' },
      });

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockUpsertResolvedProductDecision).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          triggeredBy: 'webhook:pr-decision-comment',
        }),
      );
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('uses the post-upsert stage so a concurrent advance past code-review skips fanout', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
      mockUpsertResolvedProductDecision.mockResolvedValue({
        inserted: true,
        state: { currentStage: 'merged' },
      });

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockUpsertResolvedProductDecision).toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('ignores structured decisions that do not match the latest adjudication record', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
      mockListPrIssueComments.mockResolvedValue([
        { id: 1, body: HUMAN_REQUIRED_ADJUDICATION },
        {
          id: 2,
          body: [
            '# Review Adjudication: issue_42',
            '',
            '## Conflicts',
            '- **product_decision** · Different direction',
            '  Option B: choose another path.',
            '',
            '## Status',
            'HUMAN_REQUIRED',
          ].join('\n'),
        },
      ]);

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockUpsertResolvedProductDecision).not.toHaveBeenCalled();
    });

    it('returns 503 when structured decision processing unexpectedly fails', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
      mockListPrIssueComments.mockRejectedValue(new Error('GitHub API failed'));

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(503);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('returns 503 when GITHUB_TOKEN is missing for an authorized decision path', async () => {
      delete process.env.GITHUB_TOKEN;
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(503);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('persists a pending intent when scheduling rejects after an authorized decision', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
      mockScheduleItemDispatch.mockResolvedValue({
        scheduled: false,
        reason: 'Unable to schedule dispatch',
      });

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockPersistReviewDispatchIntent).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'reviewer-fanout',
        prNumber: 42,
        targetRevision: 'sha-42',
        triggeredBy: 'webhook:pr-decision-comment',
      });
    });

    it('persists checklist decisions without the Helm HTML marker', async () => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
      const unmarkedChecklist = [
        '- [x] **product_decision** · Pick direction',
        '- **Chosen option:** Option A',
      ].join('\n');

      const res = await post(prCommentPayload(unmarkedChecklist), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockUpsertResolvedProductDecision).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          decision: expect.objectContaining({
            conflictKind: 'product_decision',
            conflictTitle: 'Pick direction',
            chosenOption: 'Option A',
          }),
        }),
      );
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          specialistId: 'reviewer-fanout',
        }),
      );
    });

    it('ignores unmarked PR comments', async () => {
      const res = await post(prCommentPayload('LGTM'), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockAuthorHasWriteAccess).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('ignores malformed marker-bearing comments', async () => {
      const res = await post(prCommentPayload('<!-- helm:product-decision -->'), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockAuthorHasWriteAccess).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('ignores edited marker-bearing comments', async () => {
      const res = await post(
        prCommentPayload(MARKDOWN_DECISION, { action: 'edited' }),
        'issue_comment',
      );

      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('ignores comments on the wrong repository', async () => {
      const res = await post(
        prCommentPayload(MARKDOWN_DECISION, { repo: 'other-repo' }),
        'issue_comment',
      );

      expect(res.status).toBe(200);
      expect(mockAuthorHasWriteAccess).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('ignores marker-bearing comments from users without write access', async () => {
      mockAuthorHasWriteAccess.mockResolvedValue(false);

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('ignores structured decisions on the wrong PR head', async () => {
      mockResolveOpenPrMetadata.mockResolvedValue({
        owner: 'test-org',
        repo: 'test-repo',
        number: 42,
        headRef: 'helm/impl/issue_99',
        headSha: 'sha-99',
        htmlUrl: 'https://github.com/test-org/test-repo/pull/42',
      });
      mockGet.mockResolvedValue(null);

      const res = await post(prCommentPayload(MARKDOWN_DECISION), 'issue_comment');

      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });
  });

  describe('dispatch: pull_request_merged', () => {
    beforeEach(() => {
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });
    });

    // Fix 1: pull_request events are parsed by the pure parseGitHubWebhook — the
    // GitHub Projects adapter is NOT consulted. Each test sends a real PR payload.

    // ── Spec merge (helm/spec/ → spec-ready) ────────────────────────────────

    it('transitions spec-draft → spec-ready when helm/spec/ branch is merged', async () => {
      const body = mergedPrPayload('helm/spec/issue_42');
      // Writeback reads the resulting ItemState, so the mock returns a realistic one.
      mockTransitionIfCurrentStage.mockResolvedValue({
        state: { externalId: 'issue_42', currentStage: 'spec-ready', history: [] },
        applied: true,
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        fromStage: 'spec-draft',
        toStage: 'spec-ready',
        triggeredBy: 'webhook:knowledge-repo',
        note: expect.stringContaining('merge-reconciliation:test-org/test-repo#id:1042:spec-ready'),
        idempotencyKey: 'merge-reconciliation:test-org/test-repo#id:1042:spec-ready',
      });
      // Fix 1: the GitHub Projects adapter is never consulted for pull_request events.
      expect(getGitHubAdapter).not.toHaveBeenCalled();
      // Writeback (ADR-033): webhook:knowledge-repo is NOT tracker-originated, so
      // the new stage IS pushed back to the tracker.
      expect(mockSetSubStage).toHaveBeenCalledWith('issue_42', 'spec-ready');
    });

    it('returns 200 when spec merge is already past spec-draft (idempotent no-op)', async () => {
      const body = mergedPrPayload('helm/spec/issue_42');
      mockTransitionIfCurrentStage.mockResolvedValue({
        state: { externalId: 'issue_42', currentStage: 'spec-ready', history: [] },
        applied: false,
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          fromStage: 'spec-draft',
          toStage: 'spec-ready',
        }),
      );
    });

    it('returns 200 on ItemNotFoundError for spec merge (item not in this Helm instance)', async () => {
      const body = mergedPrPayload('helm/spec/issue_42');
      mockGet.mockResolvedValue(null);

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
    });

    it('returns 500 on unexpected error during spec merge transition', async () => {
      const body = mergedPrPayload('helm/spec/issue_42');
      mockTransitionIfCurrentStage.mockRejectedValue(new Error('storage failure'));

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(500);
    });

    // ── Plan merge (helm/plan/ → plan-ready) ─────────────────────────────────

    it('transitions plan-draft → plan-ready when helm/plan/ branch is merged', async () => {
      const body = mergedPrPayload('helm/plan/issue_42');
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'plan-draft',
        history: [],
      });
      mockTransitionIfCurrentStage.mockResolvedValue({
        state: { currentStage: 'plan-ready', history: [] },
        applied: true,
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        fromStage: 'plan-draft',
        toStage: 'plan-ready',
        triggeredBy: 'webhook:knowledge-repo',
        note: expect.stringContaining('merge-reconciliation:test-org/test-repo#id:1042:plan-ready'),
        idempotencyKey: 'merge-reconciliation:test-org/test-repo#id:1042:plan-ready',
      });
    });

    it('returns 200 when plan merge is already past plan-draft (idempotent no-op)', async () => {
      const body = mergedPrPayload('helm/plan/issue_42');
      mockTransitionIfCurrentStage.mockResolvedValue({
        state: { externalId: 'issue_42', currentStage: 'plan-ready', history: [] },
        applied: false,
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          fromStage: 'plan-draft',
          toStage: 'plan-ready',
        }),
      );
    });

    it('returns 200 on ItemNotFoundError for plan merge (item not in this Helm instance)', async () => {
      const body = mergedPrPayload('helm/plan/HLM-7');
      mockGet.mockResolvedValue(null);

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
    });

    it('returns 500 on unexpected error during plan merge transition', async () => {
      const body = mergedPrPayload('helm/plan/issue_42');
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'plan-draft',
        history: [],
      });
      mockTransitionIfCurrentStage.mockRejectedValue(new Error('storage failure'));

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(500);
    });

    // ── Impl merge (helm/impl/ → merged) ────────────────────────────────────
    // ADR-032: the impl PR merge now lands the item in `merged`, NOT `released`.
    // `released` is reached only via the release trigger (endpoint / webhook).

    it('transitions code-review → merged when helm/impl/ branch is merged', async () => {
      const body = mergedPrPayload('helm/impl/issue_42');
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
      mockTransitionIfCurrentStage.mockResolvedValue({
        state: { currentStage: 'merged', history: [] },
        applied: true,
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        fromStage: 'code-review',
        toStage: 'merged',
        triggeredBy: 'webhook:code-repo',
        note: expect.stringContaining('merge-reconciliation:test-org/test-repo#id:1042:merged'),
        idempotencyKey: 'merge-reconciliation:test-org/test-repo#id:1042:merged',
      });
    });

    it('returns 200 when impl merge is already past code-review (idempotent no-op)', async () => {
      const body = mergedPrPayload('helm/impl/issue_42');
      mockTransitionIfCurrentStage.mockResolvedValue({
        state: { externalId: 'issue_42', currentStage: 'merged', history: [] },
        applied: false,
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).toHaveBeenCalledWith(
        expect.objectContaining({
          externalId: 'issue_42',
          fromStage: 'code-review',
          toStage: 'merged',
        }),
      );
    });

    it('returns 200 on ItemNotFoundError for impl merge (item not in this Helm instance)', async () => {
      const body = mergedPrPayload('helm/impl/HLM-7');
      mockGet.mockResolvedValue(null);

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
    });

    it('returns 500 on unexpected error during impl merge transition', async () => {
      const body = mergedPrPayload('helm/impl/issue_42');
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
      mockTransitionIfCurrentStage.mockRejectedValue(new Error('storage failure'));

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(500);
    });

    // ── Draft PR open/synchronize (helm/spec|plan/ → early review loop) ─────

    it('dispatches draft review from a parsed product config when early loop is enabled', async () => {
      vi.mocked(getProductConfig).mockResolvedValue(
        parsedGitHubProduct(['review:', '  early_loop:', '    enabled: true'].join('\n')) as never,
      );
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'opened',
        merged: false,
        prNumber: 76,
        headSha: 'sha-spec-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'spec-draft-reviewer',
        targetRevision: 'sha-spec-192',
        prNumber: 76,
        triggeredBy: 'webhook:spec-pr-sync',
      });
    });

    it('persists a deferred early-loop dispatch when scheduleItemDispatch cannot run immediately', async () => {
      vi.mocked(getProductConfig).mockResolvedValue(
        parsedGitHubProduct(['review:', '  early_loop:', '    enabled: true'].join('\n')) as never,
      );
      mockScheduleItemDispatch.mockResolvedValue({
        scheduled: false,
        reason: 'Job already running — queued review dispatch for replay after exit',
      });
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'synchronize',
        merged: false,
        prNumber: 76,
        headSha: 'sha-spec-deferred-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'spec-draft-reviewer',
        targetRevision: 'sha-spec-deferred-192',
        prNumber: 76,
        triggeredBy: 'webhook:spec-pr-sync',
      });
      expect(mockPersistReviewDispatchIntent).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'spec-draft-reviewer',
        prNumber: 76,
        targetRevision: 'sha-spec-deferred-192',
        triggeredBy: 'webhook:spec-pr-sync',
      });
    });

    it('does not persist stale early-loop dispatches when draft reviewer no longer applies', async () => {
      vi.mocked(getProductConfig).mockResolvedValue(
        parsedGitHubProduct(['review:', '  early_loop:', '    enabled: true'].join('\n')) as never,
      );
      mockScheduleItemDispatch.mockResolvedValue({
        scheduled: false,
        reason: 'Draft reviewer no longer applicable',
      });
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'synchronize',
        merged: false,
        prNumber: 76,
        headSha: 'sha-spec-stale-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'spec-draft-reviewer',
        targetRevision: 'sha-spec-stale-192',
        prNumber: 76,
        triggeredBy: 'webhook:spec-pr-sync',
      });
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('persists a deferred plan-draft dispatch when scheduleItemDispatch cannot run immediately', async () => {
      vi.mocked(getProductConfig).mockResolvedValue(
        parsedGitHubProduct(['review:', '  early_loop:', '    enabled: true'].join('\n')) as never,
      );
      mockScheduleItemDispatch.mockResolvedValue({
        scheduled: false,
        reason: 'Unable to schedule dispatch',
      });
      const body = mergedPrPayload('helm/plan/LEA-192', {
        action: 'synchronize',
        merged: false,
        prNumber: 77,
        headSha: 'sha-plan-deferred-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'plan-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockPersistReviewDispatchIntent).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'plan-draft-reviewer',
        prNumber: 77,
        targetRevision: 'sha-plan-deferred-192',
        triggeredBy: 'webhook:plan-pr-sync',
      });
    });

    it('drives a draft-artifact webhook through scheduler dispatch with catalogued advisory context', async () => {
      const dataRoot = join(tmpdir(), `helm-webhook-e2e-${randomUUID()}`);
      process.env.HELM_DATA_DIR = dataRoot;
      try {
        const actualScheduler = await vi.importActual<
          typeof import('../services/dispatch-scheduler.js')
        >('../services/dispatch-scheduler.js');
        mockScheduleItemDispatch.mockImplementation(actualScheduler.scheduleItemDispatch);

        const product = parsedGitHubProduct(
          ['review:', '  early_loop:', '    enabled: true'].join('\n'),
        );
        vi.mocked(getProductConfig).mockResolvedValue(product as never);
        mockGetProductRegistry.mockResolvedValue([product]);
        mockGet.mockResolvedValue({
          externalId: 'LEA-192',
          productSlug: 'test-app',
          currentStage: 'spec-draft',
          history: [],
        });
        mockResolveSpecialistId.mockImplementation(
          (_stage, specialistId) => specialistId as string | undefined,
        );
        mockCreateJobIfNoRunning.mockResolvedValue({
          job: {
            jobId: 'job-draft-review',
            productSlug: 'test-app',
            externalId: 'LEA-192',
            specialistId: 'spec-draft-reviewer',
            status: 'running',
            targetRevision: 'sha-spec-192',
            startedAt: '2026-07-22T10:00:00.000Z',
          },
        });
        mockDispatchStageHandler.mockResolvedValue({
          status: 'done',
          advisories: [
            {
              severity: 'INFO',
              title: 'Spec plan artifact ordering',
              summary: 'pair-spec-and-plan-files',
              disposition: 'Rejected',
            },
          ],
        });

        const body = mergedPrPayload('helm/spec/LEA-192', {
          action: 'opened',
          merged: false,
          prNumber: 76,
          headSha: 'sha-spec-192',
        });

        const res = await post(body, 'pull_request');
        expect(res.status).toBe(200);

        expect(mockCreateJobIfNoRunning).toHaveBeenCalledWith({
          productSlug: 'test-app',
          externalId: 'LEA-192',
          specialistId: 'spec-draft-reviewer',
          targetRevision: 'sha-spec-192',
        });
        await vi.waitFor(() => {
          expect(mockDispatchStageHandler).toHaveBeenCalled();
        });
        const [item, dispatchedProduct, , , options] = mockDispatchStageHandler.mock.calls[0]!;
        expect(item).toEqual({
          externalId: 'LEA-192',
          productSlug: 'test-app',
          currentStage: 'spec-draft',
        });
        expect(dispatchedProduct).toEqual(
          expect.objectContaining({
            product: { slug: 'test-app', name: 'Test' },
            review: expect.objectContaining({ early_loop: { enabled: true } }),
          }),
        );
        expect(options).toEqual(
          expect.objectContaining({
            specialistId: 'spec-draft-reviewer',
            targetRevision: 'sha-spec-192',
          }),
        );
        await vi.waitFor(() => {
          expect(mockUpdateJob).toHaveBeenCalledWith(
            'job-draft-review',
            expect.objectContaining({
              status: 'done',
              result: expect.objectContaining({
                advisories: expect.arrayContaining([
                  expect.objectContaining({ summary: 'pair-spec-and-plan-files' }),
                ]),
              }),
            }),
          );
        });
      } finally {
        await rm(dataRoot, { recursive: true, force: true });
      }
    });

    it('skips draft review from a parsed product config when review is omitted', async () => {
      const parsedProduct = parsedGitHubProduct();
      expect(parsedProduct.review?.early_loop?.enabled).toBe(false);
      vi.mocked(getProductConfig).mockResolvedValue(parsedProduct as never);
      const body = mergedPrPayload('helm/plan/LEA-192', {
        action: 'synchronize',
        merged: false,
        prNumber: 78,
        headSha: 'sha-plan-192',
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('schedules spec-draft-reviewer when a helm/spec/ PR opens and early loop is enabled', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'opened',
        merged: false,
        prNumber: 76,
        headSha: 'sha-spec-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'spec-draft-reviewer',
        targetRevision: 'sha-spec-192',
        prNumber: 76,
        triggeredBy: 'webhook:spec-pr-sync',
      });
    });

    it('schedules plan-draft-reviewer when a helm/plan/ PR syncs and early loop is enabled', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/plan/LEA-192', {
        action: 'synchronize',
        merged: false,
        prNumber: 78,
        headSha: 'sha-plan-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'plan-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'plan-draft-reviewer',
        targetRevision: 'sha-plan-192',
        prNumber: 78,
        triggeredBy: 'webhook:plan-pr-sync',
      });
    });

    it('schedules draft reviewer for artifact PRs in a separate knowledge repo', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/knowledge-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'synchronize',
        merged: false,
        owner: 'test-org',
        repo: 'knowledge-repo',
        prNumber: 80,
        headSha: 'sha-spec-knowledge-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'spec-draft-reviewer',
        targetRevision: 'sha-spec-knowledge-192',
        prNumber: 80,
        triggeredBy: 'webhook:spec-pr-sync',
      });
    });

    it('ignores draft PR sync when push is from helm-bot (orchestrator self-echo)', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'synchronize',
        merged: false,
        senderLogin: 'helm-bot',
        prNumber: 76,
        headSha: 'sha-spec-bot-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('ignores draft PR sync when the head repo is a fork of the knowledge repo', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'synchronize',
        merged: false,
        prNumber: 76,
        headSha: 'sha-fork-192',
        headOwner: 'attacker',
        headRepo: 'test-repo',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('ignores draft PR sync when head.repo is omitted', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'opened',
        merged: false,
        prNumber: 76,
        headSha: 'sha-null-head-192',
        headOwner: null,
        headRepo: null,
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('schedules plan-draft-reviewer when a helm/plan/ PR opens and early loop is enabled', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/plan/LEA-192', {
        action: 'opened',
        merged: false,
        prNumber: 79,
        headSha: 'sha-plan-open-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'plan-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'plan-draft-reviewer',
        targetRevision: 'sha-plan-open-192',
        prNumber: 79,
        triggeredBy: 'webhook:plan-pr-sync',
      });
    });

    it.each([
      {
        kind: 'spec' as const,
        headRef: 'helm/spec/LEA-192',
        currentStage: 'spec-draft',
        specialistId: 'spec-draft-reviewer',
        prNumber: 80,
        headSha: 'sha-spec-reopened-192',
      },
      {
        kind: 'plan' as const,
        headRef: 'helm/plan/LEA-192',
        currentStage: 'plan-draft',
        specialistId: 'plan-draft-reviewer',
        prNumber: 81,
        headSha: 'sha-plan-reopened-192',
      },
    ])(
      'schedules $kind draft review when a canonical artifact PR reopens',
      async ({ kind, headRef, currentStage, specialistId, prNumber, headSha }) => {
        vi.mocked(getProductConfig).mockResolvedValue({
          product: { slug: 'test-app', name: 'Test' },
          issue_tracker: {
            provider: 'github_projects',
            org: 'test-org',
            project_number: 1,
            custom_field_name: 'Helm Stage',
          },
          code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
          knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
          workflow: { final_stage: 'released' },
          review: { early_loop: { enabled: true } },
        } as never);
        const body = mergedPrPayload(headRef, {
          action: 'reopened',
          merged: false,
          prNumber,
          headSha,
        });
        mockGet.mockResolvedValue({
          externalId: 'LEA-192',
          productSlug: 'test-app',
          currentStage,
          history: [],
        });

        const res = await post(body, 'pull_request');
        expect(res.status).toBe(200);
        expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
          productSlug: 'test-app',
          externalId: 'LEA-192',
          specialistId,
          targetRevision: headSha,
          prNumber,
          triggeredBy: `webhook:${kind}-pr-sync`,
        });
      },
    );

    it('queues spec-draft-reviewer when the spec PR opens before spec-draft', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'opened',
        merged: false,
        prNumber: 81,
        headSha: 'sha-spec-early-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'discovery',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'spec-draft-reviewer',
        prNumber: 81,
        targetRevision: 'sha-spec-early-192',
        triggeredBy: 'webhook:spec-pr-sync:awaiting-spec-draft',
      });
    });

    it('queues spec-draft-reviewer when the spec PR opens before item creation', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-193', {
        action: 'opened',
        merged: false,
        prNumber: 84,
        headSha: 'sha-spec-before-item',
      });
      mockGet.mockResolvedValue(null);

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-193',
        specialistId: 'spec-draft-reviewer',
        prNumber: 84,
        targetRevision: 'sha-spec-before-item',
        triggeredBy: 'webhook:spec-pr-sync:awaiting-item-created',
        expiresAt: expect.any(String),
      });
    });

    it('queues plan-draft-reviewer when the plan PR opens before plan-draft', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/plan/LEA-192', {
        action: 'opened',
        merged: false,
        prNumber: 82,
        headSha: 'sha-plan-early-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-ready',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'plan-draft-reviewer',
        prNumber: 82,
        targetRevision: 'sha-plan-early-192',
        triggeredBy: 'webhook:plan-pr-sync:awaiting-plan-draft',
      });
    });

    it.each([
      {
        kind: 'spec' as const,
        headRef: 'helm/spec/LEA-194',
        currentStage: 'spec-ready',
        specialistId: 'spec-draft-reviewer',
      },
      {
        kind: 'plan' as const,
        headRef: 'helm/plan/LEA-195',
        currentStage: 'plan-ready',
        specialistId: 'plan-draft-reviewer',
      },
    ])(
      'does not recreate stale $kind draft dispatches after the draft stage',
      async ({ headRef, currentStage, specialistId }) => {
        vi.mocked(getProductConfig).mockResolvedValue({
          product: { slug: 'test-app', name: 'Test' },
          issue_tracker: {
            provider: 'github_projects',
            org: 'test-org',
            project_number: 1,
            custom_field_name: 'Helm Stage',
          },
          code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
          knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
          workflow: { final_stage: 'released' },
          review: { early_loop: { enabled: true } },
        } as never);
        mockGet.mockResolvedValue({
          externalId: headRef.split('/').at(-1),
          productSlug: 'test-app',
          currentStage,
          history: [],
        });

        const res = await post(
          mergedPrPayload(headRef, {
            action: 'synchronize',
            merged: false,
            prNumber: 85,
            headSha: 'sha-stale-draft',
          }),
          'pull_request',
        );

        expect(res.status).toBe(200);
        expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
        expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalledWith(
          expect.objectContaining({ specialistId }),
        );
      },
    );

    it('skips draft PR dispatch when the webhook repository does not match the knowledge repo', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'synchronize',
        merged: false,
        owner: 'other-org',
        repo: 'other-repo',
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('skips reopened draft PR dispatch when the head repo is not the canonical knowledge repo', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'reopened',
        merged: false,
        prNumber: 86,
        headSha: 'sha-reopened-fork-192',
        headOwner: 'attacker',
        headRepo: 'test-repo',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('skips draft PR dispatch when early loop is disabled', async () => {
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'synchronize',
        merged: false,
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('skips opened draft PR dispatch and intent persistence when early loop is disabled', async () => {
      for (const artifact of [
        {
          headRef: 'helm/spec/LEA-192',
          prNumber: 83,
          headSha: 'sha-spec-disabled-192',
        },
        {
          headRef: 'helm/plan/LEA-192',
          prNumber: 84,
          headSha: 'sha-plan-disabled-192',
        },
      ]) {
        vi.clearAllMocks();
        vi.mocked(getProductConfig).mockResolvedValue({
          product: { slug: 'test-app', name: 'Test' },
          issue_tracker: {
            provider: 'github_projects',
            org: 'test-org',
            project_number: 1,
            custom_field_name: 'Helm Stage',
          },
          code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
          knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
          workflow: { final_stage: 'released' },
          review: { early_loop: { enabled: false } },
        } as never);
        const body = mergedPrPayload(artifact.headRef, {
          action: 'opened',
          merged: false,
          prNumber: artifact.prNumber,
          headSha: artifact.headSha,
        });

        const res = await post(body, 'pull_request');
        expect(res.status).toBe(200);
        expect(mockGet).not.toHaveBeenCalled();
        expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
        expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
      }
    });

    it('does not persist deferred draft dispatch when PR metadata and head SHA are absent', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'opened',
        merged: false,
        omitPrNumber: true,
        omitHeadSha: true,
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'discovery',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect(mockPersistReviewDispatchIntent).not.toHaveBeenCalled();
    });

    it('returns 200 when draft reviewer dispatch lookup fails', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { early_loop: { enabled: true } },
      } as never);
      const body = mergedPrPayload('helm/spec/LEA-192', {
        action: 'synchronize',
        merged: false,
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });
      mockScheduleItemDispatch.mockRejectedValue(new Error('unknown specialist'));

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith(
        expect.objectContaining({ specialistId: 'spec-draft-reviewer' }),
      );
    });

    // ── Impl PR synchronize (helm/impl/ → re-dispatch reviewer-fanout) ─────

    it('schedules reviewer-fanout when helm/impl/ PR syncs and item is in code-review', async () => {
      const body = mergedPrPayload('helm/impl/LEA-192', {
        action: 'synchronize',
        merged: false,
        prNumber: 77,
        headSha: 'sha-lea-192',
      });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'LEA-192',
        specialistId: 'reviewer-fanout',
        targetRevision: 'sha-lea-192',
        prNumber: 77,
        triggeredBy: 'webhook:impl-pr-sync',
      });
      expect(mockTransition).not.toHaveBeenCalled();
    });

    it('skips dispatch when impl PR syncs but item is not in code-review', async () => {
      const body = mergedPrPayload('helm/impl/LEA-192', { action: 'synchronize', merged: false });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'remediation',
        history: [],
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('ignores synchronize on non-impl branches', async () => {
      const body = mergedPrPayload('feature/foo', { action: 'synchronize', merged: false });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('ignores synchronize when push is from helm-bot (orchestrator remediation)', async () => {
      const body = mergedPrPayload('helm/impl/LEA-192', {
        action: 'synchronize',
        merged: false,
        senderLogin: 'helm-bot',
      });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('returns 200 when impl PR sync dispatch throws (avoids GitHub webhook retries)', async () => {
      const body = mergedPrPayload('helm/impl/LEA-192', { action: 'synchronize', merged: false });
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
      mockScheduleItemDispatch.mockRejectedValue(new Error('scheduler unavailable'));

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
    });

    // Issue #85: Haystack was retired as an external review provider.
    it('ignores check runs from the retired Haystack app', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const res = await post(retiredHaystackCheckRunPayload(), 'check_run');

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('resumes deferred external review from a matching Bugbot check run', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const res = await post(bugbotCheckRunPayload(), 'check_run');

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReview).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'reviewer-fanout',
        provider: 'bugbot',
        prNumber: 42,
        targetRevision: 'sha-42',
        triggeredBy: 'webhook:external-review-ready',
      });
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    // #135 / TD-002: readiness that beats the pending intent is recorded for
    // replay instead of being dropped as a silent no-op.
    describe('readiness before the pending intent (#135)', () => {
      function configWithProvider(provider: string) {
        return {
          product: { slug: 'test-app', name: 'Test' },
          issue_tracker: {
            provider: 'github_projects',
            org: 'test-org',
            project_number: 1,
            custom_field_name: 'Helm Stage',
          },
          code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
          knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
          workflow: { final_stage: 'released' },
          review: { external: { provider, resume_on_check_run: true } },
        };
      }

      it('records a revision-only readiness that matches no intent', async () => {
        const config = configWithProvider('coderabbit');
        vi.mocked(getProductConfig).mockResolvedValue(config as never);

        const res = await post(coderabbitStatusPayload(), 'status');

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ processed: true });
        expect(mockRecordEarlyExternalReviewReadiness).toHaveBeenCalledWith({
          product: config,
          provider: 'coderabbit',
          targetRevision: 'sha-42',
          prNumber: undefined,
          owner: 'test-org',
          repo: 'test-repo',
          triggeredBy: 'webhook:external-review-ready',
        });
        expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
        expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
      });

      it('records a head-ref readiness whose resume finds no intent', async () => {
        const config = configWithProvider('bugbot');
        vi.mocked(getProductConfig).mockResolvedValue(config as never);
        mockGet.mockResolvedValue({
          externalId: 'issue_42',
          productSlug: 'test-app',
          currentStage: 'code-review',
          history: [],
        });
        mockResumePendingExternalReview.mockResolvedValue({
          scheduled: false,
          reason: 'No matching pending external review',
        });

        const res = await post(bugbotCheckRunPayload(), 'check_run');

        expect(res.status).toBe(200);
        expect(mockResumePendingExternalReview).toHaveBeenCalledTimes(1);
        expect(mockRecordEarlyExternalReviewReadiness).toHaveBeenCalledWith({
          product: config,
          provider: 'bugbot',
          targetRevision: 'sha-42',
          prNumber: 42,
          owner: 'test-org',
          repo: 'test-repo',
          headRef: 'helm/impl/issue_42',
          triggeredBy: 'webhook:external-review-ready',
        });
      });

      it('records impl readiness that lands before the item reaches code-review', async () => {
        const config = configWithProvider('bugbot');
        vi.mocked(getProductConfig).mockResolvedValue(config as never);
        mockGet.mockResolvedValue({
          externalId: 'issue_42',
          productSlug: 'test-app',
          currentStage: 'in-development',
          history: [],
        });

        const res = await post(bugbotCheckRunPayload(), 'check_run');

        expect(res.status).toBe(200);
        expect(mockRecordEarlyExternalReviewReadiness).toHaveBeenCalledWith({
          product: config,
          provider: 'bugbot',
          targetRevision: 'sha-42',
          prNumber: 42,
          owner: 'test-org',
          repo: 'test-repo',
          headRef: 'helm/impl/issue_42',
          triggeredBy: 'webhook:external-review-ready',
        });
        expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
        expect(mockClearPendingExternalReview).not.toHaveBeenCalled();
      });

      it('does not record impl readiness for an item already past code-review', async () => {
        vi.mocked(getProductConfig).mockResolvedValue(configWithProvider('bugbot') as never);
        mockGet.mockResolvedValue({
          externalId: 'issue_42',
          productSlug: 'test-app',
          currentStage: 'merged',
          history: [],
        });

        const res = await post(bugbotCheckRunPayload(), 'check_run');

        expect(res.status).toBe(200);
        expect(mockRecordEarlyExternalReviewReadiness).not.toHaveBeenCalled();
        expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      });

      it('does not record readiness when the resume failed for another reason', async () => {
        vi.mocked(getProductConfig).mockResolvedValue(configWithProvider('bugbot') as never);
        mockGet.mockResolvedValue({
          externalId: 'issue_42',
          productSlug: 'test-app',
          currentStage: 'code-review',
          history: [],
        });
        mockResumePendingExternalReview.mockResolvedValue({
          scheduled: false,
          reason: 'Pending external review expired',
        });

        const res = await post(bugbotCheckRunPayload(), 'check_run');

        expect(res.status).toBe(200);
        expect(mockRecordEarlyExternalReviewReadiness).not.toHaveBeenCalled();
      });

      it('does not record readiness that already resumed a pending intent', async () => {
        vi.mocked(getProductConfig).mockResolvedValue(configWithProvider('bugbot') as never);
        mockGet.mockResolvedValue({
          externalId: 'issue_42',
          productSlug: 'test-app',
          currentStage: 'code-review',
          history: [],
        });

        const res = await post(bugbotCheckRunPayload(), 'check_run');

        expect(res.status).toBe(200);
        expect(mockResumePendingExternalReview).toHaveBeenCalledTimes(1);
        expect(mockRecordEarlyExternalReviewReadiness).not.toHaveBeenCalled();
      });

      it('returns 503 so GitHub redelivers when the note cannot be stored', async () => {
        vi.mocked(getProductConfig).mockResolvedValue(configWithProvider('coderabbit') as never);
        mockRecordEarlyExternalReviewReadiness.mockRejectedValue(new Error('disk full'));

        const res = await post(coderabbitStatusPayload(), 'status');

        expect(res.status).toBe(503);
      });
    });

    it('does not resume Bugbot readiness from an untrusted app identity', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);

      const res = await post(bugbotCheckRunPayload({ appSlug: 'spoofed-bugbot' }), 'check_run');

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('does not resume a CodeRabbit-configured product from a Bugbot readiness event', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'coderabbit', resume_on_check_run: true } },
      } as never);

      const res = await post(bugbotCheckRunPayload(), 'check_run');

      expect(res.status).toBe(200);
      expect(mockPeekPendingExternalReviewByRevision).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('uses configured Bugbot trust values instead of hardcoded defaults', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: {
          external: {
            provider: 'bugbot',
            resume_on_check_run: true,
            bugbot: {
              check_names: ['Custom Bugbot'],
              trusted_app_identities: ['custom-bugbot-app'],
              blocking_severities: ['critical', 'high'],
            },
          },
        },
      } as never);

      const defaultPayload = await post(bugbotCheckRunPayload(), 'check_run');

      expect(defaultPayload.status).toBe(200);
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();

      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
      const customPayload = await post(
        bugbotCheckRunPayload({
          checkName: 'Custom Bugbot',
          appSlug: 'custom-bugbot-app',
        }),
        'check_run',
      );

      expect(customPayload.status).toBe(200);
      expect(mockResumePendingExternalReview).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'reviewer-fanout',
        provider: 'bugbot',
        prNumber: 42,
        targetRevision: 'sha-42',
        triggeredBy: 'webhook:external-review-ready',
      });
    });

    it('ignores generic status success events as readiness (Option B)', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const res = await post(genericStatusPayload(), 'status');

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
      expect(mockClearPendingExternalReview).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('uses configured CodeRabbit status trust values for status readiness', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: {
          external: {
            provider: 'coderabbit',
            resume_on_check_run: true,
            coderabbit: {
              status_contexts: ['Custom Rabbit'],
              trusted_identities: ['custom-rabbit[bot]'],
              blocking_severities: ['critical', 'high', 'medium'],
            },
          },
        },
      } as never);
      mockPeekPendingExternalReviewByRevision.mockResolvedValue({
        kind: 'pending_external_review',
        productSlug: 'test-app',
        externalId: 'issue_42',
        provider: 'coderabbit',
        targetRevision: 'sha-42',
        createdAt: '2026-08-11T00:00:00.000Z',
      });
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const defaultPayload = await post(coderabbitStatusPayload(), 'status');
      expect(defaultPayload.status).toBe(200);
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();

      const customPayload = await post(
        coderabbitStatusPayload({
          context: 'Custom Rabbit',
          senderLogin: 'custom-rabbit[bot]',
        }),
        'status',
      );

      expect(customPayload.status).toBe(200);
      expect(mockResumePendingExternalReviewByRevision).toHaveBeenCalledWith({
        productSlug: 'test-app',
        provider: 'coderabbit',
        targetRevision: 'sha-42',
        triggeredBy: 'webhook:external-review-ready',
      });
    });

    it('resumes by revision first when check run includes PR metadata', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockPeekPendingExternalReviewByRevision.mockResolvedValue({
        kind: 'pending_external_review',
        productSlug: 'test-app',
        externalId: 'issue_42',
        provider: 'bugbot',
        reason: 'analysis_pending',
        prNumber: 42,
        targetRevision: 'sha-42',
        createdAt: '2026-07-22T10:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        triggeredBy: 'test',
        updatedAt: '2026-07-22T10:00:00.000Z',
      });
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const res = await post(readyCheckRunPayload(), 'check_run');

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReviewByRevision).toHaveBeenCalledWith({
        productSlug: 'test-app',
        provider: 'bugbot',
        targetRevision: 'sha-42',
        triggeredBy: 'webhook:external-review-ready',
      });
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
    });

    it('resumes deferred external review by revision when check run omits PR metadata', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockPeekPendingExternalReviewByRevision.mockResolvedValue({
        kind: 'pending_external_review',
        productSlug: 'test-app',
        externalId: 'issue_42',
        provider: 'bugbot',
        reason: 'analysis_pending',
        prNumber: 42,
        targetRevision: 'sha-42',
        createdAt: '2026-07-22T10:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        triggeredBy: 'test',
        updatedAt: '2026-07-22T10:00:00.000Z',
      });
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });

      const res = await post(readyCheckRunPayload({ noPullRequests: true }), 'check_run');

      expect(res.status).toBe(200);
      expect(mockPeekPendingExternalReviewByRevision).toHaveBeenCalledWith({
        productSlug: 'test-app',
        provider: 'bugbot',
        targetRevision: 'sha-42',
      });
      expect(mockResumePendingExternalReviewByRevision).toHaveBeenCalledWith({
        productSlug: 'test-app',
        provider: 'bugbot',
        targetRevision: 'sha-42',
        triggeredBy: 'webhook:external-review-ready',
      });
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('resumes deferred spec external review from a matching knowledge repo check run', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/knowledge-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(
        readyCheckRunPayload({
          headRef: 'helm/spec/issue_42',
          repo: 'knowledge-repo',
        }),
        'check_run',
      );

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReview).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'spec-draft-reviewer',
        provider: 'bugbot',
        prNumber: 42,
        targetRevision: 'sha-42',
        triggeredBy: 'webhook:external-review-ready',
      });
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('resumes deferred plan external review by revision without PR metadata', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/knowledge-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockPeekPendingExternalReviewByRevision.mockResolvedValue({
        kind: 'pending_external_review',
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'plan-draft-reviewer',
        provider: 'bugbot',
        reason: 'analysis_pending',
        prNumber: 42,
        targetRevision: 'sha-42',
        createdAt: '2026-07-22T10:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        triggeredBy: 'test',
        updatedAt: '2026-07-22T10:00:00.000Z',
      });
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'plan-draft',
        history: [],
      });

      const res = await post(
        readyCheckRunPayload({ noPullRequests: true, repo: 'knowledge-repo' }),
        'check_run',
      );

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReviewByRevision).toHaveBeenCalledWith({
        productSlug: 'test-app',
        provider: 'bugbot',
        targetRevision: 'sha-42',
        triggeredBy: 'webhook:external-review-ready',
      });
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
    });

    it('infers legacy spec pending intent kind from item stage when specialist is missing', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/knowledge-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockPeekPendingExternalReviewByRevision.mockResolvedValue({
        kind: 'pending_external_review',
        productSlug: 'test-app',
        externalId: 'issue_42',
        provider: 'bugbot',
        reason: 'analysis_pending',
        prNumber: 42,
        targetRevision: 'sha-42',
        createdAt: '2026-07-22T10:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        triggeredBy: 'test',
        updatedAt: '2026-07-22T10:00:00.000Z',
      });
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(
        readyCheckRunPayload({ noPullRequests: true, repo: 'knowledge-repo' }),
        'check_run',
      );

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReviewByRevision).toHaveBeenCalledWith({
        productSlug: 'test-app',
        provider: 'bugbot',
        targetRevision: 'sha-42',
        triggeredBy: 'webhook:external-review-ready',
      });
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
    });

    it('re-parks draft external review as review_dispatch when readiness arrives before the draft stage', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/knowledge-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockPeekPendingExternalReviewByRevision.mockResolvedValue({
        kind: 'pending_external_review',
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'spec-draft-reviewer',
        provider: 'bugbot',
        reason: 'analysis_pending',
        prNumber: 42,
        targetRevision: 'sha-42',
        createdAt: '2026-07-22T10:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        triggeredBy: 'test',
        updatedAt: '2026-07-22T10:00:00.000Z',
      });
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'discovery',
        history: [],
      });

      const res = await post(
        readyCheckRunPayload({
          headRef: 'helm/spec/issue_42',
          repo: 'knowledge-repo',
        }),
        'check_run',
      );

      expect(res.status).toBe(200);
      expect(mockPersistReviewDispatchIntent).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'spec-draft-reviewer',
        prNumber: 42,
        targetRevision: 'sha-42',
        triggeredBy: 'webhook:external-review-ready:awaiting-draft-stage',
      });
      expect(mockClearPendingExternalReview).toHaveBeenNthCalledWith(1, {
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'spec-draft-reviewer',
        provider: 'bugbot',
        prNumber: 42,
        targetRevision: 'sha-42',
      });
      // Second clear drops any leftover legacy (unscoped) pending row.
      expect(mockClearPendingExternalReview).toHaveBeenNthCalledWith(2, {
        productSlug: 'test-app',
        externalId: 'issue_42',
        provider: 'bugbot',
        prNumber: 42,
        targetRevision: 'sha-42',
      });
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('keeps reviewer-fanout intents as impl even when the item is still in draft', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/knowledge-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockPeekPendingExternalReviewByRevision.mockResolvedValue({
        kind: 'pending_external_review',
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'reviewer-fanout',
        provider: 'bugbot',
        reason: 'analysis_pending',
        prNumber: 42,
        targetRevision: 'sha-42',
        createdAt: '2026-07-22T10:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        triggeredBy: 'test',
        updatedAt: '2026-07-22T10:00:00.000Z',
      });
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(
        readyCheckRunPayload({
          headRef: 'helm/impl/issue_42',
          repo: 'test-repo',
        }),
        'check_run',
      );

      expect(res.status).toBe(200);
      // Fanout intents stay impl (not reclassified as draft), so helm/impl/*
      // passes artifact matching and the stale pending entry is cleared for
      // the wrong stage instead of being left parked forever.
      expect(mockClearPendingExternalReview).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'reviewer-fanout',
        provider: 'bugbot',
        prNumber: 42,
        targetRevision: 'sha-42',
      });
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
    });

    it('rejects legacy spec pending replay when check run headRef points at plan', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/knowledge-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockPeekPendingExternalReviewByRevision.mockResolvedValue({
        kind: 'pending_external_review',
        productSlug: 'test-app',
        externalId: 'issue_42',
        provider: 'bugbot',
        reason: 'analysis_pending',
        prNumber: 42,
        targetRevision: 'sha-42',
        createdAt: '2026-07-22T10:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        triggeredBy: 'test',
        updatedAt: '2026-07-22T10:00:00.000Z',
      });
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'spec-draft',
        history: [],
      });

      const res = await post(
        readyCheckRunPayload({
          headRef: 'helm/plan/issue_42',
          repo: 'knowledge-repo',
        }),
        'check_run',
      );

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('clears matching pending external review when readiness arrives after code-review', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'merged',
        history: [],
      });

      const res = await post(readyCheckRunPayload(), 'check_run');

      expect(res.status).toBe(200);
      expect(mockClearPendingExternalReview).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_42',
        specialistId: 'reviewer-fanout',
        provider: 'bugbot',
        prNumber: 42,
        targetRevision: 'sha-42',
      });
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
    });

    it('ignores status success after code-review under Option B (no readiness path)', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'test-app',
        currentStage: 'merged',
        history: [],
      });

      const res = await post(genericStatusPayload(), 'status');

      expect(res.status).toBe(200);
      expect(mockClearPendingExternalReview).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
    });

    it('rejects readiness when headRef steers a different item than the revision match', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      mockPeekPendingExternalReviewByRevision.mockResolvedValue({
        kind: 'pending_external_review',
        productSlug: 'test-app',
        externalId: 'issue_42',
        provider: 'bugbot',
        reason: 'analysis_pending',
        prNumber: 42,
        targetRevision: 'sha-42',
        createdAt: '2026-07-22T10:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        triggeredBy: 'test',
        updatedAt: '2026-07-22T10:00:00.000Z',
      });

      const res = await post(readyCheckRunPayload({ headRef: 'helm/impl/issue_99' }), 'check_run');

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it.each([
      {
        title: 'mismatched PR number',
        payload: bugbotCheckRunPayload({ prNumber: 99 }),
        pending: {
          externalId: 'issue_42',
          prNumber: 42,
          targetRevision: 'sha-42',
        },
      },
      {
        title: 'mismatched head SHA',
        payload: bugbotCheckRunPayload(),
        pending: {
          externalId: 'issue_42',
          prNumber: 42,
          targetRevision: 'sha-old',
        },
      },
      {
        title: 'non-allowlisted completion action',
        payload: bugbotCheckRunPayload({ action: 'rerequested' }),
        pending: null,
      },
      {
        title: 'non-allowlisted check-run status',
        payload: bugbotCheckRunPayload({ status: 'in_progress', conclusion: undefined }),
        pending: null,
      },
      {
        title: 'non-allowlisted check-run conclusion',
        payload: bugbotCheckRunPayload({ conclusion: 'failure' }),
        pending: null,
      },
    ])('does not resume deferred external review for $title', async ({ payload, pending }) => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'test-app', name: 'Test' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ url: 'https://github.com/test-org/test-repo', role: 'app' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'released' },
        review: { external: { provider: 'bugbot', resume_on_check_run: true } },
      } as never);
      if (pending) {
        mockPeekPendingExternalReviewByRevision.mockResolvedValue({
          kind: 'pending_external_review',
          productSlug: 'test-app',
          provider: 'bugbot',
          reason: 'analysis_pending',
          createdAt: '2026-07-22T10:00:00.000Z',
          expiresAt: '2099-01-01T00:00:00.000Z',
          triggeredBy: 'test',
          updatedAt: '2026-07-22T10:00:00.000Z',
          ...pending,
        });
      }

      const res = await post(payload, 'check_run');

      expect(res.status).toBe(200);
      expect(mockResumePendingExternalReview).not.toHaveBeenCalled();
      expect(mockResumePendingExternalReviewByRevision).not.toHaveBeenCalled();
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    // ── Non-actionable PR actions ─────────────────────────────────────────────

    it('returns 200 without transition when PR is closed but not merged', async () => {
      const body = mergedPrPayload('helm/spec/issue_42', { merged: false });

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).not.toHaveBeenCalled();
    });

    // ── Non-artifact branches ─────────────────────────────────────────────────

    it('returns 200 without transition when branch is not an artifact branch', async () => {
      const body = mergedPrPayload('feature/some-feature');

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).not.toHaveBeenCalled();
    });

    it('returns 200 and does not transition for a dot-traversal headRef (parseArtifactBranch rejects it)', async () => {
      const body = mergedPrPayload('helm/spec/../etc/passwd');

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).not.toHaveBeenCalled();
    });

    it('returns 200 and does not transition for a dot-traversal plan headRef', async () => {
      const body = mergedPrPayload('helm/plan/../etc/passwd');

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).not.toHaveBeenCalled();
    });

    it('returns 200 and does not transition for a dot-traversal impl headRef', async () => {
      const body = mergedPrPayload('helm/impl/../etc/passwd');

      const res = await post(body, 'pull_request');
      expect(res.status).toBe(200);
      expect(mockTransitionIfCurrentStage).not.toHaveBeenCalled();
    });
  });

  // ── ADR-032: release.published bulk-promotes merged → released ─────────────

  describe('dispatch: release_published', () => {
    /** Builds a real GitHub release webhook payload (parsed by parseGitHubWebhook). */
    function releasePayload(opts: { action?: string; tag?: string } = {}): string {
      return JSON.stringify({
        action: opts.action ?? 'published',
        release: { tag_name: opts.tag ?? 'v1.2.0' },
      });
    }

    it('promotes every merged item to released and returns 200', async () => {
      mockList.mockResolvedValue([
        { externalId: 'issue_1', currentStage: 'merged' },
        { externalId: 'issue_2', currentStage: 'code-review' }, // not merged — skipped
        { externalId: 'issue_3', currentStage: 'merged' },
        { externalId: 'issue_4', currentStage: 'released' }, // already released — skipped
      ]);
      mockTransition.mockResolvedValue({ history: [] });

      const res = await post(releasePayload(), 'release');

      expect(res.status).toBe(200);
      expect(mockTransition).toHaveBeenCalledTimes(2);
      expect(mockTransition).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_1',
        toStage: 'released',
        triggeredBy: 'webhook:release',
      });
      expect(mockTransition).toHaveBeenCalledWith({
        productSlug: 'test-app',
        externalId: 'issue_3',
        toStage: 'released',
        triggeredBy: 'webhook:release',
      });
      // Not consulted for repo-level events (parsed by the pure parser).
      expect(getGitHubAdapter).not.toHaveBeenCalled();
    });

    it('is a no-op for a product with final_stage=merged', async () => {
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'playground', name: 'Playground' },
        issue_tracker: {
          provider: 'github_projects',
          org: 'test-org',
          project_number: 1,
          custom_field_name: 'Helm Stage',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
        workflow: { final_stage: 'merged' },
      } as never);

      const res = await post(releasePayload(), 'release');

      expect(res.status).toBe(200);
      expect(mockList).not.toHaveBeenCalled();
      expect(mockTransition).not.toHaveBeenCalled();
    });

    it('ignores a non-published release action (e.g. created)', async () => {
      const res = await post(releasePayload({ action: 'created' }), 'release');

      expect(res.status).toBe(200);
      expect(mockList).not.toHaveBeenCalled();
      expect(mockTransition).not.toHaveBeenCalled();
    });

    it('continues promoting after a per-item error and still returns 200', async () => {
      mockList.mockResolvedValue([
        { externalId: 'issue_1', currentStage: 'merged' },
        { externalId: 'issue_2', currentStage: 'merged' },
      ]);
      const { ItemNotFoundError } = await import('../services/errors.js');
      mockTransition
        .mockRejectedValueOnce(new ItemNotFoundError('issue_1')) // vanished between list and transition
        .mockResolvedValueOnce({ history: [] });

      const res = await post(releasePayload(), 'release');

      expect(res.status).toBe(200);
      expect(mockTransition).toHaveBeenCalledTimes(2);
    });

    it('returns 500 on an unexpected (non-workflow) error during promotion', async () => {
      mockList.mockResolvedValue([{ externalId: 'issue_1', currentStage: 'merged' }]);
      mockTransition.mockRejectedValue(new Error('storage failure'));

      const res = await post(releasePayload(), 'release');
      expect(res.status).toBe(500);
    });

    it('returns 500 with controlled logging when a pre-loop call throws (itemStore.list)', async () => {
      // list() runs before the per-item guard; the branch-level try-catch must
      // turn the throw into a clean 500, not let it escape to the default handler.
      mockList.mockRejectedValue(new Error('store unavailable'));

      const res = await post(releasePayload(), 'release');
      expect(res.status).toBe(500);
      expect(mockTransition).not.toHaveBeenCalled();
    });
  });

  // ── Fix 1: Linear products (knowledge/code repos are still GitHub) ──────────

  describe('Linear product: tracker-agnostic pull_request routing', () => {
    beforeEach(() => {
      // A Linear product's getGitHubAdapter() throws — its config doesn't match
      // the GitHub Projects schema. The route must not call it for PR events.
      vi.mocked(getProductConfig).mockResolvedValue({
        product: { slug: 'mome', name: 'MOME' },
        issue_tracker: {
          provider: 'linear',
          webhook_secret_env: 'LINEAR_WEBHOOK_SECRET',
        },
        code_repos: [{ name: 'test-repo', url: 'https://github.com/test-org/test-repo' }],
        knowledge_repo: { url: 'https://github.com/test-org/test-repo', branch: 'main' },
      } as never);
      vi.mocked(getGitHubAdapter).mockRejectedValue(
        new Error('GitHub Projects adapter is not available for a linear product'),
      );
    });

    it('processes a pull_request_merged for a Linear product without the GitHub adapter', async () => {
      const body = mergedPrPayload('helm/impl/issue_42');
      mockGet.mockResolvedValue({
        externalId: 'issue_42',
        productSlug: 'mome',
        currentStage: 'code-review',
        history: [],
      });
      mockTransitionIfCurrentStage.mockResolvedValue({
        state: { currentStage: 'merged', history: [] },
        applied: true,
      });

      const res = await post(body, 'pull_request');

      expect(res.status).toBe(200);
      expect(getGitHubAdapter).not.toHaveBeenCalled();
      expect(mockTransitionIfCurrentStage).toHaveBeenCalledWith({
        productSlug: 'mome',
        externalId: 'issue_42',
        fromStage: 'code-review',
        toStage: 'merged',
        triggeredBy: 'webhook:code-repo',
        note: expect.stringContaining('merge-reconciliation:test-org/test-repo#id:1042:merged'),
        idempotencyKey: 'merge-reconciliation:test-org/test-repo#id:1042:merged',
      });
    });

    it('an issues event is rejected with a controlled 400 for a Linear product (issues arrive via /linear)', async () => {
      const body = JSON.stringify({ action: 'opened', issue: { number: 1, node_id: 'I_1' } });

      const res = await post(body, 'issues');

      // The provider mismatch is detected up front → explicit 400 (not an opaque
      // framework 500) so GitHub does not retry a misrouted delivery. The adapter
      // is never consulted — genuine adapter/token faults are reserved for 500.
      expect(res.status).toBe(400);
      expect(getGitHubAdapter).not.toHaveBeenCalled();
      expect(mockTransition).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('acknowledges GitHub ping with 200 for a Linear product (hook health)', async () => {
      const body = JSON.stringify({ zen: 'Design for failure.', hook_id: 1 });

      const res = await post(body, 'ping');

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ processed: true, ignored: 'ping' });
      expect(getGitHubAdapter).not.toHaveBeenCalled();
      expect(mockTransition).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    });
  });

  // ── Genuine server-side adapter faults must NOT be masked as 400 ────────────

  describe('GitHub Projects product: adapter faults surface as 500 (delivery retried)', () => {
    it('returns 500 when the adapter fails for a correctly-routed issues event (e.g. missing token)', async () => {
      // Provider IS github_projects (default config), so the route proceeds to the
      // adapter — a genuine fault here must stay 500 so GitHub retries the delivery,
      // not be collapsed into the provider-mismatch 400.
      vi.mocked(getGitHubAdapter).mockRejectedValue(
        new Error('GITHUB_TOKEN environment variable is not set or blank'),
      );
      const body = JSON.stringify({ action: 'opened', issue: { number: 7, node_id: 'I_7' } });

      const res = await post(body, 'issues');

      expect(res.status).toBe(500);
      expect(getGitHubAdapter).toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    });
  });

  // ── Server-owned approval marker (#175) ────────────────────────────────────

  describe('approval marker', () => {
    const key = { owner: 'test-org', repo: 'test-repo', prNumber: 77 };
    const LABEL = 'test-repo#77';
    let dataRoot: string;
    let github: FakeReviewGitHub;
    let approvals: ReviewApprovalService;

    beforeEach(() => {
      dataRoot = join(tmpdir(), `helm-webhook-approval-${randomUUID()}`);
      github = fakeReviewGitHub();
      github.heads.set(77, 'sha-a');
      approvals = new ReviewApprovalService({
        dataRoot,
        github: github.client,
        sleep: async () => {},
      });
      installReviewApprovalService(approvals);
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'code-review',
        history: [],
      });
    });

    afterEach(async () => {
      installReviewApprovalService(null);
      await approvals.whenIdle();
      await rm(dataRoot, { recursive: true, force: true });
    });

    async function approve(): Promise<void> {
      const generation = await approvals.queuePass(key, {
        productSlug: 'test-app',
        externalId: 'LEA-192',
        artifact: 'impl',
        specialistId: 'reviewer-fanout',
        head: 'sha-a',
        dedupeKey: 'sha-a#key',
      });
      await approvals.completePass(key, generation, { verdict: 'clean', reviewedSha: 'sha-a' });
      await approvals.whenIdle();
    }

    function syncPayload(before: string, after: string, senderLogin?: string): string {
      return JSON.stringify({
        ...(JSON.parse(
          mergedPrPayload('helm/impl/LEA-192', {
            action: 'synchronize',
            merged: false,
            prNumber: 77,
            headSha: after,
            senderLogin,
          }),
        ) as object),
        before,
      });
    }

    function labeledPayload(sender: string, label = 'ready-for-human-review'): string {
      return JSON.stringify({
        ...(JSON.parse(
          mergedPrPayload('helm/impl/LEA-192', {
            action: 'labeled',
            merged: false,
            prNumber: 77,
            headSha: 'sha-a',
            senderLogin: sender,
          }),
        ) as object),
        label: { name: label },
      });
    }

    it.each([undefined, 'helm-bot'])(
      'invalidates and schedules a foreign push from sender %s',
      async (sender) => {
        await approve();

        const res = await post(syncPayload('sha-a', 'sha-b', sender), 'pull_request');
        await approvals.whenIdle();

        expect(res.status).toBe(200);
        expect(await approvals.getApproval(key)).toMatchObject({
          state: 'pending',
          reason: 'new_head',
          headSha: 'sha-b',
        });
        expect(github.statuses.get('sha-b')?.state).toBe('pending');
        expect(github.labels.has(LABEL)).toBe(false);
        expect(mockScheduleItemDispatch).toHaveBeenCalledWith(
          expect.objectContaining({ specialistId: 'reviewer-fanout', targetRevision: 'sha-b' }),
        );
      },
    );

    it('creates the record for a known item and leaves it pending outside review', async () => {
      mockGet.mockResolvedValue({
        externalId: 'LEA-192',
        productSlug: 'test-app',
        currentStage: 'remediation',
        history: [],
      });

      await post(syncPayload('sha-a', 'sha-b'), 'pull_request');

      expect(await approvals.getApproval(key)).toMatchObject({
        state: 'pending',
        headSha: 'sha-b',
      });
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it("neither invalidates nor schedules for the pass's own push", async () => {
      const generation = await approvals.queuePass(key, {
        productSlug: 'test-app',
        externalId: 'LEA-192',
        artifact: 'impl',
        specialistId: 'reviewer-fanout',
        head: 'sha-a',
        dedupeKey: 'sha-a#key',
      });
      await approvals.onBeforeOwnPush(key, generation, 'sha-b', 'sha-a');

      await post(syncPayload('sha-a', 'sha-b'), 'pull_request');

      expect(await approvals.getApproval(key)).toMatchObject({ lifecycle: 0, headSha: 'sha-b' });
      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
    });

    it('queues a pass when its own push arrives after the approval', async () => {
      const generation = await approvals.queuePass(key, {
        productSlug: 'test-app',
        externalId: 'LEA-192',
        artifact: 'impl',
        specialistId: 'reviewer-fanout',
        head: 'sha-a',
        dedupeKey: 'sha-a#key',
      });
      await approvals.onBeforeOwnPush(key, generation, 'sha-b', 'sha-a');
      await approvals.completePass(key, generation, { verdict: 'clean', reviewedSha: 'sha-a' });
      github.heads.set(77, 'sha-b');
      mockScheduleItemDispatch.mockResolvedValue({ scheduled: false, reason: 'busy' });

      await post(syncPayload('sha-a', 'sha-b'), 'pull_request');

      expect(mockScheduleItemDispatch).toHaveBeenCalledWith(
        expect.objectContaining({ targetRevision: 'sha-b' }),
      );
      expect(mockPersistReviewDispatchIntent).toHaveBeenCalledWith(
        expect.objectContaining({ targetRevision: 'sha-b' }),
      );
    });

    it('schedules nothing for a redelivery once the head has a pass', async () => {
      await post(syncPayload('sha-a', 'sha-b'), 'pull_request');
      await approvals.queuePass(key, {
        productSlug: 'test-app',
        externalId: 'LEA-192',
        artifact: 'impl',
        specialistId: 'reviewer-fanout',
        head: 'sha-b',
        dedupeKey: 'sha-b#1#sync',
      });
      mockScheduleItemDispatch.mockClear();

      await post(syncPayload('sha-a', 'sha-b'), 'pull_request');

      expect(mockScheduleItemDispatch).not.toHaveBeenCalled();
      expect((await approvals.getApproval(key))?.lifecycle).toBe(1);
    });

    it('answers 503 when the new head cannot be queued, and the redelivery retries', async () => {
      await approve();
      mockScheduleItemDispatch.mockRejectedValueOnce(new Error('disk full'));

      const failed = await post(syncPayload('sha-a', 'sha-b'), 'pull_request');
      const retried = await post(syncPayload('sha-a', 'sha-b'), 'pull_request');

      expect(failed.status).toBe(503);
      expect(retried.status).toBe(200);
      expect(mockScheduleItemDispatch).toHaveBeenCalledTimes(2);
      expect((await approvals.getApproval(key))?.lifecycle).toBe(1);
    });

    it('removes a foreign label and comments once', async () => {
      github.labels.add(LABEL);

      await post(labeledPayload('someone'), 'pull_request');
      await post(labeledPayload('someone'), 'pull_request');
      await approvals.whenIdle();

      expect(github.labels.has(LABEL)).toBe(false);
      expect(github.comments.size).toBe(1);
    });

    it("keeps Helm's label on a success record and removes it without one", async () => {
      await approve();
      await post(labeledPayload('helm-operator'), 'pull_request');
      await approvals.whenIdle();
      expect(github.labels.has(LABEL)).toBe(true);

      await post(syncPayload('sha-a', 'sha-b'), 'pull_request');
      await approvals.whenIdle();
      github.labels.add(LABEL);
      await post(labeledPayload('helm-operator'), 'pull_request');
      await approvals.whenIdle();

      expect(github.labels.has(LABEL)).toBe(false);
      expect(
        [...github.comments.keys()].filter((entry) => entry.includes('foreign-ready-label')),
      ).toEqual([]);
    });

    it('ignores other labels, forks and PRs Helm does not handle', async () => {
      await post(labeledPayload('someone', 'bug'), 'pull_request');
      const fork = JSON.parse(labeledPayload('someone')) as {
        pull_request: { head: { repo: { owner: { login: string } } } };
      };
      fork.pull_request.head.repo.owner.login = 'someone';
      await post(JSON.stringify(fork), 'pull_request');
      mockGet.mockResolvedValue(null);
      await post(labeledPayload('someone'), 'pull_request');

      expect(github.calls).toEqual([]);
      expect(await approvals.getApproval(key)).toBeNull();
    });

    it('answers 503 when the label cannot be removed, and retries it', async () => {
      await approve();
      await post(syncPayload('sha-a', 'sha-b'), 'pull_request');
      await approvals.whenIdle();
      github.labels.add(LABEL);
      github.fail('removeLabel', 1);

      const res = await post(labeledPayload('someone'), 'pull_request');
      await approvals.whenIdle();

      expect(res.status).toBe(503);
      expect(github.labels.has(LABEL)).toBe(false);
    });
  });
});
