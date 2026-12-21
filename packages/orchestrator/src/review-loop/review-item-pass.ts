/**
 * Findings-only review pass for a review item (#174, ADR-048): a PR made
 * outside the Helm workflow, with no tracker issue, spec or plan.
 *
 * Built from the tracked loop's pieces, with no behaviour change for tracked
 * items:
 * - internal reviewers through `fanoutReviewers` with `pushPatches: false`;
 * - the external reviewer once through `runExternalReviewWithStopRule`, with
 *   no deferral intent or outbox entry;
 * - `adjudicateFindings` when there are blockers, without remediation.
 *
 * It never dispatches remediation, never pushes, takes no `transition`
 * callback and never writes the ADR-042 ledger. It always upserts the
 * `helm:review-loop-summary` comment with the outcome. Nothing calls it yet;
 * the API wires it in a later PR.
 */
import type { CodeRepo, Product } from '@helm/shared';
import type { IAgentRuntime } from '../runtime.js';
import { fanoutReviewers, type ReviewerResult } from '../specialists/reviewer-fanout.js';
import type { FetchFn } from '../specialists/fetch-product-context.js';
import { defaultRunGh, type RunGit, type RunGh } from '../specialists/git-helpers.js';
import type { RunExternalReviewDeps } from '../external-review/run.js';
import type { NormalizedFinding } from '../external-review/types.js';
import {
  adjudicateFindings,
  buildFalsePositiveReviewerCommentTransform,
  formatExternalBlockersForRemediation,
  resolveAcceptedFindings,
  runExternalReviewWithStopRule,
  suppressFalsePositiveExternalFindings,
  suppressFalsePositiveReviewerResults,
} from './code-review-loop.js';
import {
  approvalOf,
  externalEscalationApproval,
  type ReviewApproval,
  type ReviewHeadOutcome,
} from './approval.js';
import { resolveReviewLoopConfig } from './config.js';
import { fetchFalsePositivesCatalog } from './false-positives.js';
import { catalogEntriesForStage } from './catalog-prompt.js';
import { collectGateFindings } from './finding-fingerprint.js';
import type { StoredAcceptedFinding } from './accept-finding.js';
import type { StoredResolvedProductDecision } from './adjudication.js';
import {
  loadReviewKnowledgeContext,
  withKnowledgeFetchTimeout,
  type ReviewPrContext,
} from './pr-context.js';
import {
  upsertReviewItemSummaryComment,
  type ReviewItemBlockingFinding,
  type ReviewItemOutcome,
} from './summary.js';

/** The PR range a pass reviews, read by the caller at pass start. */
export type PullRequestRange = {
  headSha: string;
  /** Base branch name (`base.ref`). */
  baseRef: string;
  /** Base commit (`base.sha`). */
  baseSha: string;
};

export type RunReviewItemPassParams = {
  externalId: string;
  product: Product;
  prUrl: string;
  /**
   * The PR's own repo (never assumed to be `code_repos[0]`). The caller only
   * runs a pass for a same-repo head: fork PRs are refused before any agent
   * runs (spec #174, eligibility 2), so the head branch is cloned from here.
   */
  codeRepo: CodeRepo;
  /** The PR's head branch. */
  branchName: string;
  /** Head and base read from GitHub when the pass started. */
  target: PullRequestRange;
  /** PR title and body: passed to the prompts as data, not instructions. */
  pr: { title: string; body: string };
  githubToken: string;
  runtime: IAgentRuntime;
  runGit?: RunGit;
  runGh?: RunGh;
  externalReviewDeps?: RunExternalReviewDeps;
  sleep?: (ms: number) => Promise<void>;
  fetchFn?: FetchFn;
  resolvedProductDecisions?: StoredResolvedProductDecision[];
  loadResolvedProductDecisions?: () => Promise<StoredResolvedProductDecision[]>;
  acceptedFindings?: StoredAcceptedFinding[];
  loadAcceptedFindings?: () => Promise<StoredAcceptedFinding[]>;
  /**
   * Awaited with the cloned commit once it matches `target.headSha`, before
   * any reviewer runs (#175 shape). `held` or a rejection ends the pass
   * `unavailable`.
   */
  onReviewHead?: (sha: string) => Promise<ReviewHeadOutcome> | ReviewHeadOutcome;
  /**
   * Reads the PR's current range after the reviews, to detect a push or a
   * base re-target during the pass. Defaults to `gh pr view`.
   */
  readPullRequestRange?: () => Promise<PullRequestRange>;
};

export type ReviewItemPassResult = {
  outcome: ReviewItemOutcome;
  /** Head the pass targeted. */
  targetHeadSha: string;
  /** Head every reviewer workspace was confirmed at, when established. */
  reviewedSha?: string;
  blockingFindings: ReviewItemBlockingFinding[];
  /** Why the outcome is `unavailable` (generic, safe to show on the PR). */
  unavailableReasons: string[];
  /** The adjudicator asked for a human product or documentation decision. */
  humanRequired: boolean;
  knowledgeUnavailable: boolean;
  summaryPosted: boolean;
  costUsd: number;
  durationMs: number;
  /** The same verdict vocabulary as the tracked loop's approval (#175). */
  approval: ReviewApproval;
  /** Operator-facing detail for logs and the job record; never posted on the PR. */
  error?: string;
};

const RANGE_LOOKUP_TIMEOUT_MS = 20_000;
/** Deadline for every `gh` call the pass makes (comments, PR files, summary, range). */
export const REVIEW_ITEM_GH_TIMEOUT_MS = 60_000;

/**
 * Wraps a gh runner so no call can stall the pass: `timeoutMs` kills the
 * default runner's subprocess, and the race bounds injected runners too. A
 * caller's own, shorter `timeoutMs` wins.
 */
export function boundRunGh(runGh: RunGh, timeoutMs = REVIEW_ITEM_GH_TIMEOUT_MS): RunGh {
  return async (args, opts) => {
    const limit = Math.min(opts.timeoutMs ?? timeoutMs, timeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        runGh(args, { ...opts, timeoutMs: limit }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`gh ${args[0] ?? ''} timed out after ${limit} ms`)),
            limit,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}
const FULL_SHA_RE = /^[a-f\d]{40}$/;

async function defaultReadPullRequestRange(
  params: RunReviewItemPassParams,
): Promise<PullRequestRange> {
  const { stdout } = await (params.runGh ?? defaultRunGh)(
    ['pr', 'view', params.prUrl, '--json', 'headRefOid,baseRefName,baseRefOid'],
    { env: { GITHUB_TOKEN: params.githubToken }, timeoutMs: RANGE_LOOKUP_TIMEOUT_MS },
  );
  const parsed = JSON.parse(stdout) as {
    headRefOid?: unknown;
    baseRefName?: unknown;
    baseRefOid?: unknown;
  };
  if (
    typeof parsed.headRefOid !== 'string' ||
    typeof parsed.baseRefName !== 'string' ||
    typeof parsed.baseRefOid !== 'string'
  ) {
    throw new Error('unexpected PR range response');
  }
  return {
    headSha: parsed.headRefOid,
    baseRef: parsed.baseRefName,
    baseSha: parsed.baseRefOid,
  };
}

/** Current range, or `undefined` when it cannot be read in time. */
async function readCurrentRange(
  params: RunReviewItemPassParams,
): Promise<PullRequestRange | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = params.readPullRequestRange ?? (() => defaultReadPullRequestRange(params));
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('range lookup timed out')),
          RANGE_LOOKUP_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (err) {
    console.error(
      '[review-item] Could not read the PR range after the pass:',
      err instanceof Error ? err.message : String(err),
    );
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sameRange(a: PullRequestRange, b: PullRequestRange): boolean {
  return a.headSha === b.headSha && a.baseRef === b.baseRef && a.baseSha === b.baseSha;
}

function internalBlockers(
  results: readonly ReviewerResult[],
  severity: ReturnType<typeof resolveReviewLoopConfig>['remediateSeverity'],
): ReviewItemBlockingFinding[] {
  return results.flatMap((result) =>
    collectGateFindings([result], severity).map((finding) => ({
      source: result.kind,
      severity: finding.severity.toLowerCase(),
      title: finding.title,
    })),
  );
}

function externalBlockers(
  findings: readonly NormalizedFinding[],
  provider: string,
): ReviewItemBlockingFinding[] {
  return findings.map((finding) => ({
    source: provider,
    severity: finding.severity,
    title: finding.summary,
    ...(finding.path ? { path: finding.path } : {}),
  }));
}

function reviewerUnavailableReason(result: ReviewerResult): string | undefined {
  const name = `${result.kind} reviewer`;
  if (result.timedOut) return `The ${name} timed out.`;
  if (result.status !== 'done') return `The ${name} did not finish.`;
  if (!result.commentPosted) return `The ${name}'s review could not be posted.`;
  if (result.evidenceMissing) return `The ${name} produced no usable review.`;
  return undefined;
}

/**
 * Runs one findings-only review pass on a review item's PR at `target.headSha`.
 * Never throws for expected failures: they end the pass `unavailable`.
 */
export async function runReviewItemPass(
  input: RunReviewItemPassParams,
): Promise<ReviewItemPassResult> {
  const params: RunReviewItemPassParams = {
    ...input,
    runGh: boundRunGh(input.runGh ?? defaultRunGh),
  };
  const { product, target, githubToken } = params;
  const loopConfig = resolveReviewLoopConfig(product);
  const externalProvider = product.review?.external?.provider;

  let totalCost = 0;
  let maxDuration = 0;
  let superseded = false;
  let humanRequired = false;
  const unavailableReasons: string[] = [];
  /** First verdict that made the pass unavailable, for the #175 approval shape. */
  let unavailableApproval: ReviewApproval | undefined;
  const errors: string[] = [];
  const markUnavailable = (reason: string, approval: ReviewApproval): void => {
    unavailableReasons.push(reason);
    unavailableApproval ??= approval;
  };

  const knowledge = await loadReviewKnowledgeContext(product, githubToken, params.fetchFn);
  const prContext: ReviewPrContext = {
    title: params.pr.title,
    body: params.pr.body,
    baseRef: target.baseRef,
    baseSha: target.baseSha,
    headSha: target.headSha,
    knowledge,
  };

  // Bounded: a stalled request falls back to the built-in catalog.
  const catalog = await fetchFalsePositivesCatalog(
    product,
    githubToken,
    withKnowledgeFetchTimeout(params.fetchFn ?? fetch),
  );
  const acceptedFindings = await resolveAcceptedFindings(params);
  const transformReviewComment = await buildFalsePositiveReviewerCommentTransform(
    {},
    catalog,
    acceptedFindings,
  );

  // The workspace must be at the target head: a push that landed between the
  // range read and the clone ends the pass superseded (#174).
  let headMismatch = false;
  const fanout = await fanoutReviewers(
    params.externalId,
    product,
    params.prUrl,
    githubToken,
    params.runtime,
    params.runGit,
    params.runGh,
    {
      fetchFn: params.fetchFn,
      selectedCodeRepo: params.codeRepo,
      selectedBranchName: params.branchName,
      transformReviewComment,
      pushPatches: false,
      prContext,
      onReviewHead: async (sha) => {
        if (sha !== target.headSha) {
          headMismatch = true;
          return 'held';
        }
        return params.onReviewHead ? params.onReviewHead(sha) : 'proceed';
      },
    },
  );
  totalCost += fanout.costUsd;
  maxDuration = Math.max(maxDuration, fanout.durationMs);
  const reviewedSha = fanout.reviewedHead;

  let blockingFindings: ReviewItemBlockingFinding[] = [];
  const reviewersRan = fanout.reviewerResults.length > 0;

  if (fanout.held && headMismatch) {
    superseded = true;
  } else if (fanout.held) {
    markUnavailable(
      'The reviewed head could not be confirmed or was not cleared for review.',
      approvalOf('held'),
    );
  } else if (!reviewersRan) {
    if (fanout.error) errors.push(fanout.error);
    markUnavailable(
      fanout.baseUnavailable
        ? 'The PR base could not be fetched, or it shares no merge base with the head.'
        : 'The reviewer workspaces could not be prepared.',
      fanout.baseUnavailable
        ? approvalOf('missing_evidence', reviewedSha)
        : approvalOf('reviewer_unavailable', reviewedSha),
    );
  }

  let gateResults: ReviewerResult[] = [];
  let externalBlockerFindings: NormalizedFinding[] = [];

  if (reviewersRan) {
    gateResults = await suppressFalsePositiveReviewerResults(
      {},
      fanout.reviewerResults,
      catalog,
      acceptedFindings,
    );
    blockingFindings = internalBlockers(gateResults, loopConfig.remediateSeverity);
    for (const result of gateResults) {
      const reason = reviewerUnavailableReason(result);
      if (!reason) continue;
      if (result.error) errors.push(`[${result.kind}] ${result.error}`);
      markUnavailable(
        reason,
        approvalOf(
          result.timedOut
            ? 'reviewer_timeout'
            : result.evidenceMissing && result.status === 'done'
              ? 'missing_evidence'
              : 'reviewer_unavailable',
          reviewedSha,
        ),
      );
    }

    // External reviewer: once, with its built-in waits, and no deferral
    // intent or outbox entry. Pending after the waits is `unavailable` (#174).
    const externalOutcome = await runExternalReviewWithStopRule(
      {
        product,
        prUrl: params.prUrl,
        githubToken,
        externalReviewDeps: params.externalReviewDeps,
        targetRevision: target.headSha,
        sleep: params.sleep,
        runGh: params.runGh,
      },
      loopConfig,
      undefined,
      { stopOnHeadChange: true },
    );
    if (externalOutcome.targetRevision && externalOutcome.targetRevision !== target.headSha) {
      superseded = true;
    } else if (externalOutcome.kind === 'defer') {
      markUnavailable(
        'The external reviewer was still pending when the waits ran out.',
        approvalOf('reviewer_unavailable', reviewedSha),
      );
    } else if (externalOutcome.kind === 'escalate') {
      errors.push(externalOutcome.message);
      markUnavailable(
        externalOutcome.reason === 'external_escalate'
          ? 'The external reviewer failed to produce a review.'
          : 'The external reviewer was unavailable.',
        externalEscalationApproval(externalOutcome.reason, externalOutcome.skipReason, reviewedSha),
      );
    } else {
      const external = externalOutcome.external;
      if (external.status === 'skipped' && external.reason !== 'not_configured') {
        markUnavailable(
          'The external reviewer was unavailable.',
          approvalOf('reviewer_unavailable', reviewedSha),
        );
      } else if (external.status === 'needs_fixes') {
        const { blockers } = await suppressFalsePositiveExternalFindings(
          {},
          external.blockers,
          catalog,
          acceptedFindings,
        );
        externalBlockerFindings = blockers;
        blockingFindings = [
          ...blockingFindings,
          ...externalBlockers(blockers, externalProvider ?? 'external'),
        ];
      }
    }

    // Adjudication without remediation: a HUMAN_REQUIRED result becomes the
    // product-decision comment, as today. Its plan is guidance for the author.
    if (!superseded && blockingFindings.length > 0 && loopConfig.adjudicationEnabled) {
      const adjudication = await adjudicateFindings({
        externalId: params.externalId,
        product,
        prUrl: params.prUrl,
        codeRepo: params.codeRepo,
        branchName: params.branchName,
        githubToken,
        runtime: params.runtime,
        runGit: params.runGit,
        runGh: params.runGh,
        fanoutResult: { ...fanout, reviewerResults: gateResults },
        totalCost,
        maxDuration,
        ...(externalBlockerFindings.length > 0
          ? { externalFindingsBody: formatExternalBlockersForRemediation(externalBlockerFindings) }
          : {}),
        fetchFn: params.fetchFn,
        loopConfig,
        resolvedProductDecisions: params.resolvedProductDecisions,
        loadResolvedProductDecisions: params.loadResolvedProductDecisions,
        catalogEntries: catalogEntriesForStage(catalog, 'code-review'),
        prContext,
      });
      if (adjudication.status !== 'skipped') {
        totalCost = adjudication.totalCost;
        maxDuration = adjudication.maxDuration;
      }
      if (adjudication.status === 'human_required') humanRequired = true;
      if (adjudication.status === 'error') errors.push(adjudication.error);
    }
  }

  // A push or a base re-target during the pass makes this result stale.
  // An unconfirmed range is never a verdict: the findings stay in the result,
  // but the outcome is unavailable, whatever they are.
  if (!superseded) {
    const current = await readCurrentRange(params);
    if (current && !sameRange(current, target)) {
      superseded = true;
    } else if (!current) {
      markUnavailable(
        'The PR head could not be confirmed after the pass.',
        approvalOf('missing_evidence', reviewedSha),
      );
    }
  }

  let outcome: ReviewItemOutcome;
  if (superseded) {
    outcome = 'superseded';
  } else if (unavailableReasons.length > 0) {
    outcome = 'unavailable';
  } else if (blockingFindings.length > 0) {
    outcome = 'needs_fixes';
  } else if (reviewedSha === target.headSha && FULL_SHA_RE.test(reviewedSha)) {
    outcome = 'clean';
  } else {
    markUnavailable(
      'The reviewed head could not be confirmed.',
      approvalOf('missing_evidence', reviewedSha),
    );
    outcome = 'unavailable';
  }

  let approval: ReviewApproval =
    outcome === 'clean'
      ? approvalOf('clean', reviewedSha)
      : outcome === 'needs_fixes'
        ? approvalOf('needs_fixes', reviewedSha)
        : outcome === 'superseded'
          ? approvalOf('missing_evidence', reviewedSha)
          : (unavailableApproval ?? approvalOf('reviewer_unavailable', reviewedSha));

  let summaryPosted = false;
  try {
    await upsertReviewItemSummaryComment({
      prUrl: params.prUrl,
      githubToken,
      runGh: params.runGh,
      outcome,
      headSha: target.headSha,
      baseRef: target.baseRef,
      baseSha: target.baseSha,
      ...(reviewedSha ? { reviewedSha } : {}),
      ...(externalProvider ? { externalProvider } : {}),
      blockingFindings,
      unavailableReasons: outcome === 'unavailable' ? unavailableReasons : [],
      knowledgeUnavailable: knowledge.unavailable,
      humanRequired,
    });
    summaryPosted = true;
  } catch (err) {
    console.error(
      '[review-item] Summary comment not posted:',
      err instanceof Error ? err.message : String(err),
    );
    // The summary is the pass's required evidence on the PR: without it a
    // verdict is never reported. Findings stay in the result.
    if (outcome === 'clean' || outcome === 'needs_fixes') {
      outcome = 'unavailable';
      unavailableReasons.push('The review summary could not be posted on the PR.');
      approval = approvalOf('reviewer_unavailable', reviewedSha);
    }
  }

  return {
    outcome,
    targetHeadSha: target.headSha,
    ...(reviewedSha ? { reviewedSha } : {}),
    blockingFindings,
    unavailableReasons: outcome === 'unavailable' ? unavailableReasons : [],
    humanRequired,
    knowledgeUnavailable: knowledge.unavailable,
    summaryPosted,
    costUsd: totalCost,
    durationMs: maxDuration,
    approval,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
  };
}
