import { join } from 'node:path';
import { GitHubNotFoundError, LinearNotFoundError } from '@helm/adapters';
import {
  OwnPushRefusedError,
  dispatchStageHandler,
  resolveSpecialistId,
  stageForJobSpecialist,
  UsageRecordingRuntime,
  type DeferredExternalReviewIntent,
  type DispatchResult,
  type RunExternalReviewDeps,
} from '@helm/orchestrator';
import { parseArtifactBranch, type Product } from '@helm/shared';
import { WORKFLOW_STAGES, type WorkflowStage } from '@helm/workflow';
import { createRuntimeForProduct } from './runtime-factory.js';
import { transitionItem } from './item-service.js';
import { getIssueTrackerAdapter, getJobStore, getProductRegistry, getItemStore } from './index.js';
import { readGitHubTokenFromEnv } from '../lib/github-token.js';
import type { Job } from './job-store.js';
import type { ItemState } from './types.js';
import { EXTERNAL_ID_REGEX, isReviewItem } from './types.js';
import {
  getReviewDispatchOutbox,
  type PendingExternalReviewIntent,
  type ReviewDispatchIntent,
} from './review-dispatch-outbox.js';
import {
  getExternalReviewReadinessStore,
  isExternalReviewReadinessKeySafe,
  type ExternalReviewReadinessNote,
} from './external-review-readiness.js';
import {
  GitHubPrError,
  getPrimaryCodeRepo,
  parseGitHubRepoUrl,
  resolveOpenPrMetadata,
  resolveOpenPrMetadataForRepo,
} from './github-pr.js';
import { createGitHubBugbotReviewLoader } from './bugbot-review-loader.js';
import { createGitHubCodeRabbitReviewLoader } from './coderabbit-review-loader.js';
import { createGitHubCodexGitHubReviewLoader } from './codex-github-review-loader.js';
import { getReviewApprovalService } from './review-approval.js';
import type { PrKey } from './review-approval-store.js';
import { getReviewItemService } from './review-items.js';
import {
  continuablePass,
  isReviewSpecialist,
  passTimeoutSec,
  queueParkedPass,
  resolveReviewTarget,
  reviewArtifact,
  reviewDedupeKey,
  reviewRepo,
  reviewRequestKind,
  type ReviewTarget,
} from './review-pass.js';

const DISPATCH_UNAVAILABLE = 'Unable to schedule dispatch';
export const DUPLICATE_TARGET_REVISION = 'Duplicate target revision';
export const DRAFT_REVIEWER_NO_LONGER_APPLICABLE = 'Draft reviewer no longer applicable';
export const NO_MATCHING_PENDING_EXTERNAL_REVIEW = 'No matching pending external review';
export const REVIEW_PASS_SUPERSEDED = 'Review pass superseded';
/** Review items (#174) are only dispatched by the review-item service. */
export const REVIEW_ITEM_NOT_DISPATCHABLE = 'Review items are not dispatched as tracked items';
/** Parked early-loop intents may be replayed before the item reaches draft stage. */
const DRAFT_REVIEWER_NOT_YET_APPLICABLE = 'Draft reviewer not yet applicable';

function draftReviewerSkipReason(input: {
  earlyLoopEnabled: boolean;
  itemStage: string;
  draftStage: 'spec-draft' | 'plan-draft';
}): typeof DRAFT_REVIEWER_NO_LONGER_APPLICABLE | typeof DRAFT_REVIEWER_NOT_YET_APPLICABLE | null {
  if (!input.earlyLoopEnabled) return DRAFT_REVIEWER_NO_LONGER_APPLICABLE;
  if (input.itemStage === input.draftStage) return null;
  const itemRank = WORKFLOW_STAGES.indexOf(input.itemStage as WorkflowStage);
  const draftRank = WORKFLOW_STAGES.indexOf(input.draftStage);
  // Unknown stages are treated as past-draft so we clear rather than strand forever.
  if (itemRank < 0 || draftRank < 0) return DRAFT_REVIEWER_NO_LONGER_APPLICABLE;
  if (itemRank < draftRank) return DRAFT_REVIEWER_NOT_YET_APPLICABLE;
  return DRAFT_REVIEWER_NO_LONGER_APPLICABLE;
}

/**
 * Builds the loader deps for the product's configured external reviewer.
 *
 * Exactly one provider is wired per product (ADR-036) — an unset provider, an
 * unknown one, or a missing GitHub token yields `undefined`, which the adapter
 * layer reads as `skipped`.
 */
export function externalReviewDepsForProduct(
  product: Product,
  githubToken: string | undefined,
): RunExternalReviewDeps | undefined {
  if (!githubToken) return undefined;
  const provider = product.review?.external?.provider;
  if (provider === 'bugbot') {
    return { loadBugbotReview: createGitHubBugbotReviewLoader({ product, githubToken }) };
  }
  if (provider === 'coderabbit') {
    return { loadCodeRabbitReview: createGitHubCodeRabbitReviewLoader({ product, githubToken }) };
  }
  if (provider === 'codex-github') {
    return {
      loadCodexGitHubReview: createGitHubCodexGitHubReviewLoader({ product, githubToken }),
    };
  }
  return undefined;
}

function isSafeWorkdirSegment(value: string): boolean {
  return EXTERNAL_ID_REGEX.test(value) && value !== '.' && value !== '..';
}

function logErrorMetadata(scope: string, err: unknown): void {
  const name = err instanceof Error ? err.name : 'Error';
  const code =
    err !== null && typeof err === 'object' && 'code' in err
      ? String((err as NodeJS.ErrnoException).code)
      : 'none';
  console.error(`[${scope}] errorType=${name} errorCode=${code}`);
}

export type ScheduleItemDispatchResult =
  | { scheduled: true; jobId: string }
  | { scheduled: false; reason: string };

function dataRootFromEnv(): string {
  const envDataDir = process.env.HELM_DATA_DIR?.trim();
  return envDataDir || join(process.cwd(), 'data');
}

function parseGitHubPrNumber(prUrl: string | undefined): number | null {
  const match = prUrl?.match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)$/);
  if (!match) return null;
  return Number.parseInt(match[1]!, 10);
}

export function inferEarlyLoopDraftReviewer(
  product: Product,
  item: ItemState,
): 'spec-draft-reviewer' | 'plan-draft-reviewer' | undefined {
  if (product.review?.early_loop?.enabled !== true) return undefined;
  if (item.currentStage === 'spec-draft') return 'spec-draft-reviewer';
  if (item.currentStage === 'plan-draft') return 'plan-draft-reviewer';
  return undefined;
}

function draftReviewerFromTriggeredBy(
  triggeredBy: string | undefined,
): 'spec-draft-reviewer' | 'plan-draft-reviewer' | undefined {
  if (!triggeredBy) return undefined;
  if (triggeredBy.includes('spec-pr-sync') || triggeredBy.includes('awaiting-spec-draft')) {
    return 'spec-draft-reviewer';
  }
  if (triggeredBy.includes('plan-pr-sync') || triggeredBy.includes('awaiting-plan-draft')) {
    return 'plan-draft-reviewer';
  }
  return undefined;
}

function looksLikeImplReviewTrigger(triggeredBy: string | undefined): boolean {
  if (!triggeredBy) return false;
  return (
    triggeredBy.includes('impl-pr-sync') ||
    triggeredBy.includes('pr-decision-comment') ||
    triggeredBy.includes('implementer') ||
    triggeredBy.includes('reviewer-fanout')
  );
}

function isDraftReviewSpecialist(
  specialistId: string | undefined,
): specialistId is 'spec-draft-reviewer' | 'plan-draft-reviewer' {
  return specialistId === 'spec-draft-reviewer' || specialistId === 'plan-draft-reviewer';
}

function isTerminalPullRequestLookupError(err: unknown): boolean {
  return err instanceof GitHubPrError && err.code === 'pr_not_open';
}

async function inferPendingReviewSpecialist(input: {
  productSlug: string;
  externalId: string;
  specialistId?: string;
}): Promise<string | undefined> {
  if (input.specialistId) return input.specialistId;

  const [products, store] = await Promise.all([
    getProductRegistry(),
    getItemStore(input.productSlug),
  ]);
  const product = products.find((p) => p.product.slug === input.productSlug);
  if (!product) return undefined;
  const item = await store.get(input.externalId);
  if (!item || item.productSlug !== input.productSlug) return undefined;
  return inferEarlyLoopDraftReviewer(product, item);
}

async function resolveReviewDispatchReplaySpecialist(intent: {
  productSlug: string;
  externalId: string;
  specialistId?: string;
  triggeredBy?: string;
}): Promise<string> {
  if (intent.specialistId) return intent.specialistId;

  const fromTrigger = draftReviewerFromTriggeredBy(intent.triggeredBy);
  if (fromTrigger) return fromTrigger;
  if (looksLikeImplReviewTrigger(intent.triggeredBy)) return 'reviewer-fanout';

  return (
    (await inferPendingReviewSpecialist(intent).catch((err) => {
      logErrorMetadata('dispatch pending replay specialist inference', err);
      return undefined;
    })) ?? 'reviewer-fanout'
  );
}

async function persistPendingReviewDispatch(input: {
  dataRoot: string;
  productSlug: string;
  externalId: string;
  specialistId?: string;
  prNumber?: number;
  targetRevision?: string;
  expiresAt?: string;
  triggeredBy: string;
  requestId?: string;
  approvalGeneration?: number;
  approvalResume?: boolean;
  heldForStatus?: boolean;
}): Promise<void> {
  let approvalGeneration = input.approvalGeneration;
  let queueFailure: { err: unknown } | undefined;
  if (approvalGeneration === undefined) {
    try {
      approvalGeneration = await queuePassForParked(input);
    } catch (err) {
      // Park the dispatch first: its replay queues the pass again.
      queueFailure = { err };
    }
  }
  const outbox = await getReviewDispatchOutbox(input.dataRoot);
  await outbox.put({
    kind: 'review_dispatch',
    productSlug: input.productSlug,
    externalId: input.externalId,
    specialistId: input.specialistId,
    prNumber: input.prNumber,
    targetRevision: input.targetRevision,
    expiresAt: input.expiresAt,
    triggeredBy: input.triggeredBy,
    ...(approvalGeneration !== undefined ? { approvalGeneration } : {}),
    ...(input.approvalResume ? { approvalResume: true } : {}),
    ...(input.heldForStatus ? { heldForStatus: true } : {}),
    ...(input.requestId ? { requestId: input.requestId } : {}),
  });
  if (queueFailure) throw queueFailure.err;
}

/**
 * A parked review is a queued pass: the record turns `pending` now (#175).
 * Throws when the record cannot be written: the request must not read as
 * accepted while an earlier approval stands.
 */
async function queuePassForParked(input: {
  productSlug: string;
  externalId: string;
  specialistId?: string;
  prNumber?: number;
  targetRevision?: string;
  triggeredBy: string;
  requestId?: string;
}): Promise<number | undefined> {
  const approvals = getReviewApprovalService();
  const { specialistId, prNumber, targetRevision } = input;
  if (!approvals || !isReviewSpecialist(specialistId)) return undefined;
  if (prNumber === undefined || !targetRevision) return undefined;
  const product = (await getProductRegistry()).find((p) => p.product.slug === input.productSlug);
  if (!product) return undefined;
  const target = await resolveReviewTarget({
    product,
    externalId: input.externalId,
    specialistId,
    prNumber,
    targetRevision,
    approvals,
  });
  if (!target) return undefined;
  return await queueParkedPass({
    approvals,
    target,
    productSlug: input.productSlug,
    externalId: input.externalId,
    specialistId,
    triggeredBy: input.triggeredBy,
    requestId: input.requestId,
  });
}

async function persistPendingExternalReview(input: {
  dataRoot: string;
  intent: DeferredExternalReviewIntent;
  triggeredBy: string;
  approvalGeneration?: number;
}): Promise<PendingExternalReviewIntent> {
  if (!input.intent.targetRevision) {
    throw new Error('Cannot persist pending external review without target revision');
  }
  const outbox = await getReviewDispatchOutbox(input.dataRoot);
  const now = Date.now();
  const stored = await outbox.put({
    kind: 'pending_external_review',
    productSlug: input.intent.productSlug,
    externalId: input.intent.externalId,
    specialistId: input.intent.specialistId,
    prNumber: input.intent.prNumber,
    targetRevision: input.intent.targetRevision,
    provider: input.intent.provider,
    reason: input.intent.reason,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + input.intent.maxDeferSec * 1000).toISOString(),
    triggeredBy: input.triggeredBy,
    ...(input.approvalGeneration !== undefined
      ? { approvalGeneration: input.approvalGeneration }
      : {}),
  });
  return stored as PendingExternalReviewIntent;
}

/** Exported for webhook handlers that must durable-store before ACK. */
export async function persistReviewDispatchIntent(input: {
  productSlug: string;
  externalId: string;
  specialistId?: string;
  prNumber?: number;
  targetRevision?: string;
  expiresAt?: string;
  triggeredBy: string;
  requestId?: string;
}): Promise<void> {
  await persistPendingReviewDispatch({
    dataRoot: dataRootFromEnv(),
    ...input,
  });
}

export async function resumePendingExternalReview(input: {
  productSlug: string;
  externalId: string;
  specialistId?: string;
  provider: string;
  prNumber: number;
  targetRevision: string;
  triggeredBy: string;
}): Promise<ScheduleItemDispatchResult> {
  const outbox = await getReviewDispatchOutbox(dataRootFromEnv());
  const intent = await outbox.findPendingExternalReview(input);
  if (!intent) {
    return { scheduled: false, reason: NO_MATCHING_PENDING_EXTERNAL_REVIEW };
  }
  return finalizePendingExternalReviewResume(outbox, intent, input.triggeredBy, dataRootFromEnv());
}

/** Look up a pending intent by SHA without scheduling (for webhook preconditions). */
export async function peekPendingExternalReviewByRevision(input: {
  productSlug: string;
  provider: string;
  targetRevision: string;
}): Promise<PendingExternalReviewIntent | null> {
  const outbox = await getReviewDispatchOutbox(dataRootFromEnv());
  return outbox.findPendingExternalReviewByRevision(input);
}

/** Resume when readiness has a SHA but no PR metadata (empty check_run.pull_requests). */
export async function resumePendingExternalReviewByRevision(input: {
  productSlug: string;
  provider: string;
  targetRevision: string;
  triggeredBy: string;
}): Promise<ScheduleItemDispatchResult & { externalId?: string }> {
  const outbox = await getReviewDispatchOutbox(dataRootFromEnv());
  const intent = await outbox.findPendingExternalReviewByRevision(input);
  if (!intent) {
    return { scheduled: false, reason: NO_MATCHING_PENDING_EXTERNAL_REVIEW };
  }
  const outcome = await finalizePendingExternalReviewResume(
    outbox,
    intent,
    input.triggeredBy,
    dataRootFromEnv(),
  );
  return { ...outcome, externalId: intent.externalId };
}

export async function clearPendingExternalReview(input: {
  productSlug: string;
  externalId?: string;
  specialistId?: string;
  provider: string;
  prNumber?: number;
  targetRevision: string;
}): Promise<boolean> {
  return clearPendingExternalReviewIn(await getReviewDispatchOutbox(dataRootFromEnv()), input);
}

/**
 * Same clear, against an explicit outbox. The in-job hook that drops a
 * provisional intent runs with the dispatch context's `dataRoot`, matching the
 * write side, instead of re-reading the environment.
 */
async function clearPendingExternalReviewIn(
  outbox: Awaited<ReturnType<typeof getReviewDispatchOutbox>>,
  input: {
    productSlug: string;
    externalId?: string;
    specialistId?: string;
    provider: string;
    prNumber?: number;
    targetRevision: string;
  },
): Promise<boolean> {
  const intent =
    input.externalId !== undefined && input.prNumber !== undefined
      ? await outbox.findPendingExternalReview({
          productSlug: input.productSlug,
          externalId: input.externalId,
          specialistId: input.specialistId,
          provider: input.provider,
          prNumber: input.prNumber,
          targetRevision: input.targetRevision,
        })
      : await outbox.findPendingExternalReviewByRevision({
          productSlug: input.productSlug,
          provider: input.provider,
          targetRevision: input.targetRevision,
        });
  if (!intent) return false;
  if (input.externalId !== undefined && intent.externalId !== input.externalId) return false;
  if (input.prNumber !== undefined && intent.prNumber !== input.prNumber) return false;
  return outbox.removeIfMatches(intent.productSlug, intent.externalId, {
    kind: 'pending_external_review',
    updatedAt: intent.updatedAt,
    targetRevision: intent.targetRevision,
    specialistId: intent.specialistId,
    provider: intent.provider,
    reason: intent.reason,
    prNumber: intent.prNumber,
  });
}

/** Minimum gap between opportunistic expiry sweeps on the dispatch hot path. */
const PENDING_EXTERNAL_SWEEP_MIN_INTERVAL_MS = 60_000;
let lastPendingExternalSweepAt = 0;

export async function sweepExpiredPendingExternalReviews(): Promise<number> {
  const outbox = await getReviewDispatchOutbox(dataRootFromEnv());
  return outbox.removeExpiredPendingExternalReviews(new Date(), closeExpiredExternalPass);
}

/** A deferred pass whose external wait expired ends as a reviewer timeout. */
async function closeExpiredExternalPass(intent: ReviewDispatchIntent): Promise<void> {
  const approvals = getReviewApprovalService();
  if (!approvals || intent.kind !== 'pending_external_review') return;
  if (intent.approvalGeneration === undefined || intent.prNumber === undefined) return;
  try {
    const pr = await prKeyForIntent(intent);
    if (pr) await approvals.closePass(pr, intent.approvalGeneration, 'reviewer_timeout');
  } catch (err) {
    logErrorMetadata('dispatch expired external review pass', err);
  }
}

async function prKeyForIntent(intent: ReviewDispatchIntent): Promise<PrKey | null> {
  const product = (await getProductRegistry()).find((p) => p.product.slug === intent.productSlug);
  if (!product || intent.prNumber === undefined) return null;
  const specialistId = isReviewSpecialist(intent.specialistId)
    ? intent.specialistId
    : 'reviewer-fanout';
  return { ...reviewRepo(product, specialistId), prNumber: intent.prNumber };
}

async function maybeSweepExpiredPendingExternalReviews(): Promise<void> {
  const now = Date.now();
  if (now - lastPendingExternalSweepAt < PENDING_EXTERNAL_SWEEP_MIN_INTERVAL_MS) return;
  lastPendingExternalSweepAt = now;
  await sweepExpiredPendingExternalReviews();
  await (await getExternalReviewReadinessStore(dataRootFromEnv())).removeExpired();
}

const DEFAULT_EXTERNAL_MAX_DEFER_SEC = 30 * 60;

function shortRevision(revision: string): string {
  return revision.slice(0, 12);
}

function isDraftReviewerSpecialist(specialistId: string | undefined): boolean {
  return specialistId === 'spec-draft-reviewer' || specialistId === 'plan-draft-reviewer';
}

/** The repository whose PR an intent reviews: knowledge repo for drafts, code repo otherwise. */
function expectedRepoForIntent(
  product: Product,
  intent: PendingExternalReviewIntent,
): { owner: string; repo: string } | null {
  try {
    return isDraftReviewerSpecialist(intent.specialistId)
      ? parseGitHubRepoUrl(product.knowledge_repo.url)
      : getPrimaryCodeRepo(product);
  } catch {
    return null;
  }
}

/**
 * A readiness note only stands in for the webhook when everything the webhook
 * carried agrees with the intent. The repository is always required; PR number
 * and head ref are checked when the payload had them (check runs often omit
 * PR metadata).
 */
function readinessNoteMatchesIntent(
  note: ExternalReviewReadinessNote,
  intent: PendingExternalReviewIntent,
  product: Product,
): boolean {
  if (
    note.productSlug !== intent.productSlug ||
    note.provider !== intent.provider ||
    note.targetRevision !== intent.targetRevision
  ) {
    return false;
  }
  if (note.prNumber !== undefined && note.prNumber !== intent.prNumber) return false;
  // Repository identity is mandatory, as on the webhook's own resume path: a
  // note without it could otherwise resume an intent the webhook would reject.
  const expected = expectedRepoForIntent(product, intent);
  if (!expected || note.owner !== expected.owner || note.repo !== expected.repo) return false;
  if (note.headRef !== undefined) {
    const parsed = parseArtifactBranch(note.headRef);
    const expectedKind =
      intent.specialistId === 'spec-draft-reviewer'
        ? 'spec'
        : intent.specialistId === 'plan-draft-reviewer'
          ? 'plan'
          : 'impl';
    if (parsed?.externalId !== intent.externalId || parsed.kind !== expectedKind) return false;
  }
  return true;
}

/**
 * Replays a recorded readiness note against a pending intent through the same
 * resume path the webhook uses, then drops the note. Returns `null` when the
 * note does not belong to this intent (the note is kept for its own intent).
 */
async function replayReadinessNote(input: {
  dataRoot: string;
  product: Product;
  intent: PendingExternalReviewIntent;
  note: ExternalReviewReadinessNote;
  triggeredBy: string;
}): Promise<ScheduleItemDispatchResult | null> {
  const { intent, note } = input;
  if (!readinessNoteMatchesIntent(note, intent, input.product)) {
    console.info(
      `[dispatch-scheduler] early external review readiness kept — does not match the pending intent for ${intent.externalId}`,
    );
    return null;
  }
  const outbox = await getReviewDispatchOutbox(input.dataRoot);
  const outcome = await finalizePendingExternalReviewResume(
    outbox,
    intent,
    input.triggeredBy,
    input.dataRoot,
  );
  const store = await getExternalReviewReadinessStore(input.dataRoot);
  await store.remove(note);
  console.info(
    `[dispatch-scheduler] early external review readiness replayed for ${intent.externalId} (${note.provider} ${shortRevision(note.targetRevision)}): ${
      outcome.scheduled ? `scheduled ${outcome.jobId}` : outcome.reason
    }`,
  );
  return outcome;
}

export type RecordEarlyExternalReviewReadinessResult =
  | { recorded: false; reason: string }
  | { recorded: true; replayed?: ScheduleItemDispatchResult };

/**
 * Called by the readiness webhook when no pending intent matched its revision
 * (#135, TD-002). The provider can finish before the review loop parks its
 * intent — it starts on the push, and the loop parks only when it enters the
 * external wait. Rather than dropping the signal, keep a short-lived note the
 * loop consumes when it defers on this revision.
 *
 * Write-then-check: after the note is stored, look for an intent once more. The
 * loop's defer hook does the mirror image (write intent, then look for a note),
 * so when the two interleave at least one side sees the other.
 */
export async function recordEarlyExternalReviewReadiness(input: {
  product: Product;
  provider: string;
  targetRevision: string;
  prNumber?: number;
  owner?: string | null;
  repo?: string | null;
  headRef?: string;
  triggeredBy: string;
}): Promise<RecordEarlyExternalReviewReadinessResult> {
  const productSlug = input.product.product.slug;
  if (!input.owner || !input.repo) {
    console.info(
      '[dispatch-scheduler] early external review readiness not recorded — missing repository identity',
    );
    return { recorded: false, reason: 'Missing repository identity' };
  }
  if (!isExternalReviewReadinessKeySafe(productSlug, input.provider, input.targetRevision)) {
    console.info('[dispatch-scheduler] early external review readiness not recorded — unsafe key');
    return { recorded: false, reason: 'Unsafe readiness key' };
  }
  const dataRoot = dataRootFromEnv();
  const maxDeferSec =
    input.product.review?.external?.max_defer_sec ?? DEFAULT_EXTERNAL_MAX_DEFER_SEC;
  const now = Date.now();
  const store = await getExternalReviewReadinessStore(dataRoot);
  const note = await store.put({
    productSlug,
    provider: input.provider,
    targetRevision: input.targetRevision,
    ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
    owner: input.owner,
    repo: input.repo,
    ...(input.headRef ? { headRef: input.headRef } : {}),
    receivedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + maxDeferSec * 1000).toISOString(),
  });
  console.info(
    `[dispatch-scheduler] external review readiness recorded before its pending intent (${input.provider} ${shortRevision(input.targetRevision)}) — replayed when the review loop defers on this revision`,
  );

  const outbox = await getReviewDispatchOutbox(dataRoot);
  const intent = await outbox.findPendingExternalReviewByRevision({
    productSlug,
    provider: input.provider,
    targetRevision: input.targetRevision,
  });
  if (!intent) return { recorded: true };
  const replayed = await replayReadinessNote({
    dataRoot,
    product: input.product,
    intent,
    note,
    triggeredBy: `${input.triggeredBy}:recheck`,
  });
  return replayed ? { recorded: true, replayed } : { recorded: true };
}

/**
 * Defer-side half of the rendezvous: the loop just upserted its intent, so a
 * readiness note recorded earlier for this revision is replayed now instead of
 * waiting for a webhook that already came. Best effort — a failure leaves the
 * deferral intact (the next readiness webhook or a re-dispatch still resumes it).
 */
async function replayEarlyReadinessOnDefer(input: {
  dataRoot: string;
  product: Product;
  intent: PendingExternalReviewIntent;
}): Promise<void> {
  try {
    const store = await getExternalReviewReadinessStore(input.dataRoot);
    const note = await store.find({
      productSlug: input.intent.productSlug,
      provider: input.intent.provider,
      targetRevision: input.intent.targetRevision,
    });
    if (!note) return;
    await replayReadinessNote({
      ...input,
      note,
      triggeredBy: 'webhook:external-review-ready:early',
    });
  } catch (err) {
    logErrorMetadata('dispatch early readiness replay', err);
  }
}

/**
 * True when the "duplicate target revision" the scheduler reported is a job
 * that is *still running* on that revision — i.e. the dispatch that parked this
 * pending intent, currently sitting in its external-review wait. A duplicate
 * against a job that already finished means the readiness signal is spent; a
 * duplicate against the running job does not.
 */
async function isRevisionHeldByRunningJob(intent: PendingExternalReviewIntent): Promise<boolean> {
  try {
    const jobStore = await getJobStore();
    const running = await jobStore.getRunningJobForItem(intent.productSlug, intent.externalId);
    if (running?.targetRevision === intent.targetRevision) return true;
    // A pass that pushed waits on its new head, not on the one it was queued for.
    const approvals = getReviewApprovalService();
    if (!running || !approvals || intent.approvalGeneration === undefined) return false;
    const pr = await prKeyForIntent(intent);
    const record = pr ? await approvals.getApproval(pr) : null;
    return record?.generation === intent.approvalGeneration && record.pass?.jobId === running.jobId;
  } catch (err) {
    logErrorMetadata('dispatch running job lookup', err);
    return false;
  }
}

async function finalizePendingExternalReviewResume(
  outbox: Awaited<ReturnType<typeof getReviewDispatchOutbox>>,
  intent: PendingExternalReviewIntent,
  triggeredBy: string,
  /** Root the parked review_dispatch is written to — the same one `outbox` reads. */
  dataRoot: string,
): Promise<ScheduleItemDispatchResult> {
  const pendingIntentMatch = {
    kind: 'pending_external_review' as const,
    updatedAt: intent.updatedAt,
    targetRevision: intent.targetRevision,
    specialistId: intent.specialistId,
    provider: intent.provider,
    reason: intent.reason,
    prNumber: intent.prNumber,
  };

  if (Date.parse(intent.expiresAt) <= Date.now()) {
    await outbox.removeIfMatches(intent.productSlug, intent.externalId, pendingIntentMatch);
    await closeExpiredExternalPass(intent);
    return { scheduled: false, reason: 'Pending external review expired' };
  }

  const specialistId = await inferPendingReviewSpecialist(intent);
  const approval =
    intent.approvalGeneration !== undefined
      ? { approvalGeneration: intent.approvalGeneration, approvalResume: true }
      : {};
  const outcome = await scheduleItemDispatch({
    ...approval,
    productSlug: intent.productSlug,
    externalId: intent.externalId,
    specialistId,
    targetRevision: intent.targetRevision,
    prNumber: intent.prNumber,
    triggeredBy,
  });
  if (outcome.scheduled) {
    await outbox.removeIfMatches(intent.productSlug, intent.externalId, pendingIntentMatch);
    return outcome;
  }
  // Readiness that arrives while the deferring job is still running is reported
  // as a duplicate revision, because that job already holds this revision. It is
  // not spent work — it is the signal that job is waiting for — so it is routed
  // to the same park-and-replay path as a different-revision conflict below.
  const heldByRunningJob =
    outcome.reason === DUPLICATE_TARGET_REVISION && (await isRevisionHeldByRunningJob(intent));
  if (outcome.reason === DUPLICATE_TARGET_REVISION && !heldByRunningJob) {
    await outbox.removeIfMatches(intent.productSlug, intent.externalId, pendingIntentMatch);
    return outcome;
  }
  if (
    outcome.reason === DRAFT_REVIEWER_NO_LONGER_APPLICABLE ||
    outcome.reason === REVIEW_PASS_SUPERSEDED
  ) {
    await outbox.removeIfMatches(intent.productSlug, intent.externalId, pendingIntentMatch);
    return outcome;
  }

  // Draft external readiness arrived before the item reached the matching
  // draft stage. Re-park a review_dispatch intent so the next stage-transition
  // replay can resume instead of leaving the pending_external_review stranded
  // until expiry.
  if (outcome.reason === DRAFT_REVIEWER_NOT_YET_APPLICABLE) {
    await persistPendingReviewDispatch({
      dataRoot,
      productSlug: intent.productSlug,
      externalId: intent.externalId,
      specialistId,
      prNumber: intent.prNumber,
      targetRevision: intent.targetRevision,
      triggeredBy: `${triggeredBy}:awaiting-draft-stage`,
      ...approval,
    });
    await outbox.removeIfMatches(intent.productSlug, intent.externalId, pendingIntentMatch);
    return {
      scheduled: false,
      reason: 'Draft reviewer not yet applicable — queued review dispatch for stage transition',
    };
  }

  // Readiness arrived while another job is still running (often the deferred
  // job exiting). Park a review_dispatch intent so the post-job replay path
  // schedules fanout after the conflict clears — do not drop the signal.
  if (outcome.reason === DISPATCH_UNAVAILABLE || heldByRunningJob) {
    await persistPendingReviewDispatch({
      dataRoot,
      productSlug: intent.productSlug,
      externalId: intent.externalId,
      specialistId,
      prNumber: intent.prNumber,
      targetRevision: intent.targetRevision,
      triggeredBy: `${triggeredBy}:awaiting-job-exit`,
      ...approval,
    });
    await outbox.removeIfMatches(intent.productSlug, intent.externalId, pendingIntentMatch);
    return {
      scheduled: false,
      reason: 'Job already running — queued review dispatch for replay after exit',
    };
  }

  return outcome;
}

async function replayPendingReviewDispatch(input: {
  product: Product;
  productSlug: string;
  externalId: string;
  dataRoot: string;
  githubToken: string | undefined;
}): Promise<void> {
  const githubToken = input.githubToken;
  if (!githubToken) return;
  const outbox = await getReviewDispatchOutbox(input.dataRoot);
  const intents = await outbox.listReviewDispatch(input.productSlug, input.externalId);
  for (const intent of intents) {
    // Only the retry sweep replays these, once the status write succeeds.
    if (intent.heldForStatus) continue;
    try {
      await replayOnePendingReviewDispatch({ ...input, githubToken, outbox, intent });
    } catch (err) {
      logErrorMetadata('dispatch pending replay intent', err);
    }
  }
}

async function replayOnePendingReviewDispatch(input: {
  product: Product;
  productSlug: string;
  externalId: string;
  dataRoot: string;
  githubToken: string;
  outbox: Awaited<ReturnType<typeof getReviewDispatchOutbox>>;
  intent: ReviewDispatchIntent;
}): Promise<void> {
  const { intent, outbox } = input;
  if ((intent.kind ?? 'review_dispatch') !== 'review_dispatch') return;
  const approval = {
    ...(intent.approvalGeneration !== undefined
      ? { approvalGeneration: intent.approvalGeneration }
      : {}),
    ...(intent.approvalResume ? { approvalResume: true } : {}),
    ...(intent.requestId ? { requestId: intent.requestId } : {}),
  };

  const removeIntent = () =>
    outbox.removeIfMatches(intent.productSlug, intent.externalId, {
      updatedAt: intent.updatedAt,
      targetRevision: intent.targetRevision,
      specialistId: intent.specialistId,
    });
  const reparkDraftIntent = async (updatedTargetRevision: string) => {
    if (!isDraftReviewSpecialist(replaySpecialist)) return;
    // Same specialist-scoped slot is overwritten by put. Removing afterward can
    // delete the freshly written row when updatedAt collides within one ms.
    // Only remove first when migrating legacy/unscoped → specialist-scoped.
    if (intent.specialistId !== replaySpecialist) {
      await removeIntent();
    }
    await outbox.put({
      kind: 'review_dispatch',
      productSlug: intent.productSlug,
      externalId: intent.externalId,
      specialistId: replaySpecialist,
      prNumber: intent.prNumber,
      targetRevision: updatedTargetRevision,
      triggeredBy: `outbox:${intent.triggeredBy}:awaiting-draft-stage`,
      ...approval,
    });
  };
  const handleReplayOutcome = async (
    outcome: ScheduleItemDispatchResult,
    updatedTargetRevision: string,
  ) => {
    if (
      outcome.scheduled ||
      outcome.reason === DUPLICATE_TARGET_REVISION ||
      outcome.reason === DRAFT_REVIEWER_NO_LONGER_APPLICABLE ||
      outcome.reason === REVIEW_PASS_SUPERSEDED
    ) {
      await removeIntent();
      return;
    }
    if (outcome.reason === DRAFT_REVIEWER_NOT_YET_APPLICABLE) {
      await reparkDraftIntent(updatedTargetRevision);
    }
  };

  let targetRevision = intent.targetRevision;
  const replaySpecialist = await resolveReviewDispatchReplaySpecialist(intent);
  if (
    isDraftReviewSpecialist(replaySpecialist) &&
    input.product.review?.early_loop?.enabled !== true
  ) {
    console.info(
      `[dispatch-scheduler] pending replay skipped — ${replaySpecialist} requires review.early_loop.enabled=true`,
    );
    await removeIntent();
    return;
  }
  if (intent.prNumber !== undefined) {
    if (replaySpecialist !== 'reviewer-fanout') {
      const artifactKind =
        replaySpecialist === 'spec-draft-reviewer'
          ? 'spec'
          : replaySpecialist === 'plan-draft-reviewer'
            ? 'plan'
            : undefined;
      if (artifactKind) {
        let pr: Awaited<ReturnType<typeof resolveOpenPrMetadataForRepo>>;
        try {
          pr = await resolveOpenPrMetadataForRepo({
            repo: parseGitHubRepoUrl(input.product.knowledge_repo.url),
            prNumber: intent.prNumber,
            githubToken: input.githubToken,
          });
        } catch (err) {
          if (isTerminalPullRequestLookupError(err)) {
            console.info(
              `[dispatch-scheduler] pending replay skipped — artifact PR #${intent.prNumber} is no longer open`,
            );
            await removeIntent();
            return;
          }
          throw err;
        }
        const expectedHeadRef = `helm/${artifactKind}/${intent.externalId}`;
        if (pr.headRef !== expectedHeadRef) {
          // Never reuse a knowledge-repo PR number against the code repo.
          // Impl intents without a specialistId are routed to reviewer-fanout
          // before this draft branch via looksLikeImplReviewTrigger.
          console.info(
            `[dispatch-scheduler] pending replay skipped — headRef '${pr.headRef}' !== '${expectedHeadRef}'`,
          );
          await removeIntent();
          return;
        }
        targetRevision = pr.headSha;
        if (!targetRevision) return;
        const outcome = await scheduleItemDispatch({
          productSlug: intent.productSlug,
          externalId: intent.externalId,
          specialistId: replaySpecialist,
          targetRevision,
          prNumber: intent.prNumber,
          triggeredBy: `outbox:${intent.triggeredBy}`,
          ...approval,
        });
        await handleReplayOutcome(outcome, targetRevision);
        return;
      } else {
        if (!targetRevision) return;
        const outcome = await scheduleItemDispatch({
          productSlug: intent.productSlug,
          externalId: intent.externalId,
          specialistId: replaySpecialist,
          targetRevision,
          prNumber: intent.prNumber,
          triggeredBy: `outbox:${intent.triggeredBy}`,
          ...approval,
        });
        await handleReplayOutcome(outcome, targetRevision);
        return;
      }
    }
    if (replaySpecialist === 'reviewer-fanout') {
      let pr: Awaited<ReturnType<typeof resolveOpenPrMetadata>>;
      try {
        pr = await resolveOpenPrMetadata({
          product: input.product,
          prNumber: intent.prNumber,
          githubToken: input.githubToken,
        });
      } catch (err) {
        if (isTerminalPullRequestLookupError(err)) {
          console.info(
            `[dispatch-scheduler] pending replay skipped — implementation PR #${intent.prNumber} is no longer open`,
          );
          await removeIntent();
          return;
        }
        throw err;
      }
      const expectedHeadRef = `helm/impl/${intent.externalId}`;
      if (pr.headRef !== expectedHeadRef) {
        console.info(
          `[dispatch-scheduler] pending replay skipped — headRef '${pr.headRef}' !== '${expectedHeadRef}'`,
        );
        await removeIntent();
        return;
      }
      // Prefer the live PR head so replay tracks the newest SHA after headRef validation.
      targetRevision = pr.headSha;
    }
  }
  if (!targetRevision) return;

  const outcome = await scheduleItemDispatch({
    productSlug: intent.productSlug,
    externalId: intent.externalId,
    specialistId: replaySpecialist,
    targetRevision,
    prNumber: intent.prNumber,
    triggeredBy: `outbox:${intent.triggeredBy}`,
    ...approval,
  });
  await handleReplayOutcome(outcome, targetRevision);
}

/** Replay a parked review dispatch after an external state transition. */
export async function replayPendingReviewDispatchForItem(input: {
  product: Product;
  productSlug: string;
  externalId: string;
}): Promise<void> {
  await replayPendingReviewDispatch({
    product: input.product,
    productSlug: input.productSlug,
    externalId: input.externalId,
    dataRoot: dataRootFromEnv(),
    githubToken: readGitHubTokenFromEnv(),
  });
}

async function scheduleReviewAfterImplementerCompletion(input: {
  product: Product;
  item: ItemState;
  dataRoot: string;
  prUrl: string | undefined;
  githubToken: string | undefined;
}): Promise<void> {
  const prNumber = parseGitHubPrNumber(input.prUrl);
  if (!input.githubToken) {
    await persistPendingReviewDispatch({
      dataRoot: input.dataRoot,
      productSlug: input.item.productSlug,
      externalId: input.item.externalId,
      specialistId: 'reviewer-fanout',
      prNumber: prNumber ?? undefined,
      triggeredBy: 'agent:implementer:missing-token',
    });
    return;
  }
  if (prNumber === null) {
    await persistPendingReviewDispatch({
      dataRoot: input.dataRoot,
      productSlug: input.item.productSlug,
      externalId: input.item.externalId,
      specialistId: 'reviewer-fanout',
      triggeredBy: 'agent:implementer:missing-pr-url',
    });
    return;
  }

  try {
    const pr = await resolveOpenPrMetadata({
      product: input.product,
      prNumber,
      githubToken: input.githubToken,
    });
    const expectedHeadRef = `helm/impl/${input.item.externalId}`;
    if (pr.headRef !== expectedHeadRef) {
      await persistPendingReviewDispatch({
        dataRoot: input.dataRoot,
        productSlug: input.item.productSlug,
        externalId: input.item.externalId,
        specialistId: 'reviewer-fanout',
        prNumber,
        triggeredBy: 'agent:implementer:head-ref-mismatch',
      });
      return;
    }
    const outcome = await scheduleItemDispatch({
      productSlug: input.item.productSlug,
      externalId: input.item.externalId,
      specialistId: 'reviewer-fanout',
      targetRevision: pr.headSha,
      prNumber,
      triggeredBy: 'agent:implementer:code-review',
    });
    if (!outcome.scheduled && outcome.reason !== DUPLICATE_TARGET_REVISION) {
      await persistPendingReviewDispatch({
        dataRoot: input.dataRoot,
        productSlug: input.item.productSlug,
        externalId: input.item.externalId,
        specialistId: 'reviewer-fanout',
        prNumber,
        targetRevision: pr.headSha,
        triggeredBy: 'agent:implementer:code-review',
      });
    }
  } catch {
    await persistPendingReviewDispatch({
      dataRoot: input.dataRoot,
      productSlug: input.item.productSlug,
      externalId: input.item.externalId,
      specialistId: 'reviewer-fanout',
      prNumber,
      triggeredBy: 'agent:implementer:lookup-failed',
    });
  }
}

type ReviewPassRef = { pr: PrKey; generation: number };

type ReviewPassContext = {
  product: Product;
  item: ItemState;
  dataRoot: string;
  specialistId: string | undefined;
  githubToken: string | undefined;
  approvalPass?: ReviewPassRef;
};

/** Parks a dispatch that continues `pass`, or queues a new one for its PR. */
async function parkReviewPass(
  ctx: ReviewPassContext,
  pass: ReviewPassRef,
  input: { triggeredBy: string; head?: string; held?: boolean },
): Promise<void> {
  const record = await getReviewApprovalService()?.getApproval(pass.pr);
  // A newer request owns the outbox slot; do not overwrite it.
  if (record && record.generation !== pass.generation) return;
  const head = input.head ?? record?.headSha;
  await persistPendingReviewDispatch({
    dataRoot: ctx.dataRoot,
    productSlug: ctx.item.productSlug,
    externalId: ctx.item.externalId,
    specialistId: ctx.specialistId,
    prNumber: pass.pr.prNumber,
    targetRevision: head,
    triggeredBy: input.triggeredBy,
    ...(input.held
      ? { approvalGeneration: pass.generation, approvalResume: true, heldForStatus: true }
      : {}),
  });
}

/** A job whose pass may not start: superseded, or `pending` could not be written. */
async function cancelUnstartedPass(
  job: Job,
  ctx: ReviewPassContext,
  pass: ReviewPassRef,
  outcome: 'superseded' | 'status_write_failed',
): Promise<void> {
  if (outcome === 'status_write_failed') {
    await parkReviewPass(ctx, pass, { triggeredBy: 'approval:status-write-failed', held: true });
  }
  await (
    await getJobStore()
  ).updateJob(job.jobId, {
    status: 'cancelled',
    error: outcome,
    finishedAt: new Date().toISOString(),
  });
  try {
    await replayPendingReviewDispatch({
      product: ctx.product,
      productSlug: ctx.item.productSlug,
      externalId: ctx.item.externalId,
      dataRoot: ctx.dataRoot,
      githubToken: ctx.githubToken,
    });
  } catch (err) {
    logErrorMetadata('dispatch pending replay', err);
  }
}

/** Hands the loop's verdict to the approval record. Never throws. */
async function finishReviewPass(
  ctx: ReviewPassContext,
  approval: DispatchResult['approval'],
): Promise<void> {
  const approvals = getReviewApprovalService();
  const pass = ctx.approvalPass;
  if (!approvals || !pass) return;
  try {
    const outcome = await approvals.completePass(pass.pr, pass.generation, approval);
    if (outcome.kind === 'held') {
      await parkReviewPass(ctx, pass, { triggeredBy: 'approval:review-held', held: true });
    } else if (outcome.kind === 'requeue') {
      await parkReviewPass(ctx, pass, {
        triggeredBy: 'approval:unreviewed-own-push',
        head: outcome.head,
      });
    }
  } catch (err) {
    logErrorMetadata('dispatch review approval', err);
  }
}

/**
 * Abandons passes past their deadline, replays dispatches held by a failed
 * status write, expires external waits and retries owed mirror writes (#175).
 */
export async function sweepReviewApprovals(): Promise<void> {
  const approvals = getReviewApprovalService();
  if (!approvals) return;
  const dataRoot = dataRootFromEnv();
  const jobStore = await getJobStore();
  const now = Date.now();
  const freed = new Map<string, { productSlug: string; externalId: string }>();
  const free = (owner: { productSlug: string; externalId: string }) =>
    freed.set(`${owner.productSlug}/${owner.externalId}`, owner);

  for (const job of await jobStore.listRunningJobs()) {
    if (!job.deadlineAt || Date.parse(job.deadlineAt) > now) continue;
    if (await jobStore.abandonJob(job.jobId, 'abandoned: pass timeout')) free(job);
  }
  for (const record of await approvals.list()) {
    const pass = record.pass;
    if (!pass || pass.closed || !pass.deadlineAt || Date.parse(pass.deadlineAt) > now) continue;
    await approvals.closePass(record, pass.generation, 'pass_timeout');
    free(record);
  }

  await sweepExpiredPendingExternalReviews();

  const outbox = await getReviewDispatchOutbox(dataRoot);
  for (const intent of await outbox.list()) {
    if (!intent.heldForStatus || intent.approvalGeneration === undefined) continue;
    try {
      const pr = await prKeyForIntent(intent);
      if (!pr || !(await approvals.ensurePending(pr, intent.approvalGeneration))) continue;
      await outbox.put({ ...intent, heldForStatus: undefined });
      free(intent);
    } catch (err) {
      logErrorMetadata('approval sweep held dispatch', err);
    }
  }

  const products = await getProductRegistry();
  for (const { productSlug, externalId } of freed.values()) {
    const product = products.find((p) => p.product.slug === productSlug);
    if (!product) continue;
    try {
      await replayPendingReviewDispatchForItem({ product, productSlug, externalId });
    } catch (err) {
      logErrorMetadata('approval sweep replay', err);
    }
  }

  // Review items queue their passes on the item, not in the outbox (#174).
  await getReviewItemService()
    ?.sweep()
    .catch((err) => logErrorMetadata('review item sweep', err));

  await approvals.reconcileDirty();
}

/** Closes the passes of jobs the startup orphan sweep marked (#175). */
export async function closeInterruptedReviewPasses(): Promise<void> {
  const approvals = getReviewApprovalService();
  if (!approvals) return;
  const jobStore = await getJobStore();
  for (const record of await approvals.list()) {
    const pass = record.pass;
    if (!pass || pass.closed) continue;
    // A restart can hit before `startPass`: the pass then has no `startedAt`,
    // and a continued one still names its previous job.
    const jobs = await jobStore.listJobsForItem(record.productSlug, record.externalId);
    const interrupted = jobs.some(
      (job) =>
        job.error?.startsWith('orphaned:') &&
        (job.jobId === pass.jobId ||
          (job.dedupeKey === pass.dedupeKey && job.startedAt >= pass.queuedAt)),
    );
    if (interrupted) {
      await approvals.closePass(record, pass.generation, 'pass_interrupted');
    }
  }
}

/**
 * Creates the job for a dispatch and, for a review, queues or continues its
 * approval pass. A refused duplicate queues nothing and leaves the record alone.
 */
export async function acceptDispatchJob(input: {
  product: Product;
  productSlug: string;
  externalId: string;
  specialistId: string;
  targetRevision?: string;
  prNumber?: number;
  triggeredBy: string;
  requestId?: string;
  approvalGeneration?: number;
  approvalResume?: boolean;
}) {
  const jobStore = await getJobStore();
  const jobInput = {
    productSlug: input.productSlug,
    externalId: input.externalId,
    specialistId: input.specialistId,
    targetRevision: input.targetRevision,
  };
  const approvals = getReviewApprovalService();
  const specialistId = input.specialistId;
  let target: ReviewTarget | null = null;
  if (approvals && isReviewSpecialist(specialistId)) {
    target = await resolveReviewTarget({
      product: input.product,
      externalId: input.externalId,
      specialistId,
      prNumber: input.prNumber,
      targetRevision: input.targetRevision,
      approvals,
    });
  }
  if (!approvals || !target || !isReviewSpecialist(specialistId)) {
    const outcome = await jobStore.createJobIfNoRunning(jobInput);
    return { outcome, target: null, approvalPass: undefined };
  }

  const continued =
    input.approvalGeneration === undefined
      ? null
      : await continuablePass(approvals, target, input.approvalGeneration);
  if (input.approvalResume && !continued) return { superseded: true as const };
  const dedupeKey =
    continued?.dedupeKey ??
    reviewDedupeKey(
      target.head,
      (await approvals.getApproval(target.pr))?.lifecycle ?? 0,
      reviewRequestKind(input.triggeredBy, input.requestId),
    );
  const outcome = await jobStore.createJobIfNoRunning({
    ...jobInput,
    targetRevision: target.head,
    dedupeKey,
  });
  if (!('job' in outcome)) {
    return { outcome, target, approvalPass: undefined };
  }
  let generation: number;
  try {
    generation = continued
      ? input.approvalGeneration!
      : await approvals.queuePass(target.pr, {
          productSlug: input.productSlug,
          externalId: input.externalId,
          artifact: reviewArtifact(specialistId),
          specialistId,
          head: target.head,
          dedupeKey,
          jobId: outcome.job.jobId,
        });
  } catch (err) {
    await jobStore.updateJob(outcome.job.jobId, {
      status: 'error',
      error: 'approval record could not be written',
      finishedAt: new Date().toISOString(),
    });
    throw err;
  }
  return { outcome, target, approvalPass: { pr: target.pr, generation } };
}

/**
 * Runs a dispatch job asynchronously. Must never throw — a job must never stay
 * stuck in 'running' status.
 */
export async function runDispatchJob(
  job: Job,
  ctx: {
    product: Product;
    item: ItemState;
    workdir: string;
    dataRoot: string;
    specialistId: string | undefined;
    feedback: string | undefined;
    githubToken: string | undefined;
    /** The approval generation this job runs (#175), for review specialists. */
    approvalPass?: ReviewPassRef;
  },
): Promise<void> {
  const jobStore = await getJobStore();
  let usageRuntime: UsageRecordingRuntime | undefined;
  const approvals = getReviewApprovalService();
  const pass = approvals ? ctx.approvalPass : undefined;
  try {
    if (approvals && pass) {
      const timeoutSec = passTimeoutSec(ctx.product);
      const started = await approvals.startPass(pass.pr, pass.generation, {
        jobId: job.jobId,
        timeoutSec,
      });
      if (started !== 'started') {
        await cancelUnstartedPass(job, ctx, pass, started);
        return;
      }
      await jobStore.updateJob(job.jobId, {
        deadlineAt: new Date(Date.now() + timeoutSec * 1000).toISOString(),
      });
    }

    const baseRuntime = createRuntimeForProduct(ctx.product, ctx.item.externalId, ctx.workdir);
    // #151: record usage per session without touching any specialist. Jobs for
    // specialists with no usage stage run no sessions and are left unwrapped.
    const usageStage = stageForJobSpecialist(job.specialistId);
    usageRuntime =
      usageStage === undefined
        ? undefined
        : new UsageRecordingRuntime(baseRuntime, {
            jobId: job.jobId,
            stage: usageStage,
            runtime:
              ctx.product.specialists['spec-writer'].runtime === 'codex' ? 'codex' : 'claude-code',
            onUsage: (record) => jobStore.appendUsage(job.jobId, record),
            onCaptureFailure: () => jobStore.recordUsageCaptureFailure(job.jobId),
          });
    const runtime = usageRuntime ?? baseRuntime;
    const fetchTask = async (
      taskExternalId: string,
    ): Promise<{ title: string; body?: string } | null> => {
      try {
        const adapter = await getIssueTrackerAdapter();
        const trackerItem = await adapter.getItem(taskExternalId);
        if (!trackerItem) return null;
        return { title: trackerItem.title, body: trackerItem.body };
      } catch (err) {
        if (err instanceof GitHubNotFoundError || err instanceof LinearNotFoundError) {
          return null;
        }
        logErrorMetadata('dispatch fetchTask', err);
        throw err;
      }
    };

    // An abandoned review job may still be running (#175). Another may already
    // hold its slot, so it gets no further side effects.
    const isAbandoned = async (): Promise<boolean> =>
      pass !== undefined && (await jobStore.getJob(job.jobId))?.abandoned === true;

    // Re-read item state so decisions recorded after enqueue are visible in this run.
    const store = await getItemStore(ctx.item.productSlug);
    const freshItem = (await store.get(ctx.item.externalId)) ?? ctx.item;

    const result = await dispatchStageHandler(
      {
        externalId: freshItem.externalId,
        productSlug: freshItem.productSlug,
        currentStage: freshItem.currentStage,
      },
      ctx.product,
      runtime,
      async (transition) => {
        if (await isAbandoned()) throw new Error('abandoned job: transition refused');
        return transitionItem({ ...transition, productSlug: freshItem.productSlug });
      },
      {
        workdir: ctx.workdir,
        dataRoot: ctx.dataRoot,
        specialistId: ctx.specialistId,
        githubToken: ctx.githubToken,
        fetchTask,
        feedback: ctx.feedback,
        resolvedProductDecisions: [...(freshItem.resolvedProductDecisions ?? [])],
        loadResolvedProductDecisions: async () => {
          const latest = await store.get(freshItem.externalId);
          if (latest === null) {
            throw new Error(
              `Item not found while reloading settled decisions: ${freshItem.externalId}`,
            );
          }
          return [...(latest.resolvedProductDecisions ?? [])];
        },
        // ADR-043 §4 — an accept posted while this job runs lands next cycle.
        acceptedFindings: [...(freshItem.acceptedFindings ?? [])],
        loadAcceptedFindings: async () => {
          const latest = await store.get(freshItem.externalId);
          if (latest === null) {
            throw new Error(
              `Item not found while reloading accepted findings: ${freshItem.externalId}`,
            );
          }
          return [...(latest.acceptedFindings ?? [])];
        },
        targetRevision: job.targetRevision,
        ...(approvals && pass
          ? {
              // `held` ends the loop before its next review cycle.
              onReviewHead: async (sha: string) =>
                (await isAbandoned())
                  ? ('held' as const)
                  : approvals.onReviewHead(pass.pr, pass.generation, sha),
              // Only the pass that owns the record may push (#175, owner decision).
              onBeforeOwnPush: async (sha: string, before: string) => {
                if (await isAbandoned()) {
                  throw new OwnPushRefusedError('abandoned job: push refused');
                }
                let recorded: boolean;
                try {
                  recorded = await approvals.onBeforeOwnPush(pass.pr, pass.generation, sha, before);
                } catch (err) {
                  // Unrecorded, its webhook would read as someone else's push.
                  logErrorMetadata('dispatch record own push', err);
                  throw new OwnPushRefusedError('own push could not be recorded');
                }
                if (!recorded) {
                  throw new OwnPushRefusedError('pass no longer owns the record: push refused');
                }
              },
            }
          : {}),
        // ADR-042 — lifetime review budget: seeded from the item and written
        // back per cycle so a manual re-dispatch cannot restart it at zero.
        reviewLoopLedger: freshItem.reviewLoopLedger,
        persistReviewLoopLedger: async ({ lane, update }) => {
          await store.updateReviewLoopLedger({
            externalId: freshItem.externalId,
            lane,
            update,
            triggeredBy: 'review-loop:cumulative-budget',
          });
        },
        // Provisional park: written before the loop's first provider poll so a
        // readiness webhook that lands mid-poll has an intent to match. Same
        // outbox slot as the defer write below, so that one is an upsert.
        onExternalReviewPending: async (intent) => {
          if (await isAbandoned()) return;
          await persistPendingExternalReview({
            dataRoot: ctx.dataRoot,
            intent,
            approvalGeneration: pass?.generation,
            triggeredBy: 'external-review:analysis-wait',
          });
        },
        onExternalReviewSettled: async (intent) => {
          const targetRevision = intent.targetRevision;
          if (!targetRevision || (await isAbandoned())) return;
          await clearPendingExternalReviewIn(await getReviewDispatchOutbox(ctx.dataRoot), {
            productSlug: intent.productSlug,
            externalId: intent.externalId,
            specialistId: intent.specialistId,
            provider: intent.provider,
            prNumber: intent.prNumber,
            targetRevision,
          });
          // This pass saw the provider finish, so an early readiness note for
          // the revision has nothing left to resume (#135).
          await (
            await getExternalReviewReadinessStore(ctx.dataRoot)
          ).remove({
            productSlug: intent.productSlug,
            provider: intent.provider,
            targetRevision,
          });
        },
        onExternalReviewDeferred: async (intent) => {
          if (await isAbandoned()) return;
          const stored = await persistPendingExternalReview({
            dataRoot: ctx.dataRoot,
            intent,
            approvalGeneration: pass?.generation,
            triggeredBy: 'external-review:analysis-pending',
          });
          // Readiness may have arrived before any intent existed (#135): replay it.
          await replayEarlyReadinessOnDefer({
            dataRoot: ctx.dataRoot,
            product: ctx.product,
            intent: stored,
          });
        },
        externalReviewDeps: externalReviewDepsForProduct(ctx.product, ctx.githubToken),
      },
    );

    // Let in-flight usage records land before the final status write.
    await usageRuntime?.flush();
    await finishReviewPass(ctx, result.approval);
    const now = new Date().toISOString();
    await jobStore.updateJob(job.jobId, {
      status: result.status,
      result,
      finishedAt: now,
    });
    try {
      if (
        result.status === 'done' &&
        result.newStage === 'code-review' &&
        ctx.specialistId === 'implementer'
      ) {
        await scheduleReviewAfterImplementerCompletion({
          product: ctx.product,
          item: { ...ctx.item, currentStage: 'code-review' },
          dataRoot: ctx.dataRoot,
          prUrl: result.prUrl,
          githubToken: ctx.githubToken,
        });
      }
      // Always replay parked review_dispatch intents — including after a
      // deferred external-review job — so readiness that raced the exit is not lost.
      await replayPendingReviewDispatch({
        product: ctx.product,
        productSlug: ctx.item.productSlug,
        externalId: ctx.item.externalId,
        dataRoot: ctx.dataRoot,
        githubToken: ctx.githubToken,
      });
    } catch (handoffErr) {
      logErrorMetadata('dispatch review handoff', handoffErr);
    }
  } catch (err) {
    const now = new Date().toISOString();
    const message = err instanceof Error ? err.message : String(err);
    await finishReviewPass(ctx, undefined);
    try {
      await usageRuntime?.flush();
      await jobStore.updateJob(job.jobId, {
        status: 'error',
        error: message,
        finishedAt: now,
      });
    } catch (updateErr) {
      logErrorMetadata('dispatch job update', updateErr);
    }
    try {
      await replayPendingReviewDispatch({
        product: ctx.product,
        productSlug: ctx.item.productSlug,
        externalId: ctx.item.externalId,
        dataRoot: ctx.dataRoot,
        githubToken: ctx.githubToken,
      });
    } catch (replayErr) {
      logErrorMetadata('dispatch pending replay', replayErr);
    }
  }
}

/**
 * Enqueues a background dispatch when preconditions are met. Used by webhook
 * re-dispatch on impl PR synchronize (item must be in `code-review`).
 */
export async function scheduleItemDispatch(input: {
  productSlug: string;
  externalId: string;
  specialistId?: string;
  targetRevision?: string;
  prNumber?: number;
  triggeredBy: string;
  /** Identifies one request, so its redelivery is not a second pass. */
  requestId?: string;
  approvalGeneration?: number;
  approvalResume?: boolean;
}): Promise<ScheduleItemDispatchResult> {
  if (!isSafeWorkdirSegment(input.externalId) || !isSafeWorkdirSegment(input.productSlug)) {
    console.info('[dispatch-scheduler] skip: unsafe path segment in dispatch request');
    return { scheduled: false, reason: DISPATCH_UNAVAILABLE };
  }

  await maybeSweepExpiredPendingExternalReviews();

  const products = await getProductRegistry();
  const product = products.find((p) => p.product.slug === input.productSlug);
  if (!product) {
    console.info(`[dispatch-scheduler] skip: product not found (${input.productSlug})`);
    return { scheduled: false, reason: DISPATCH_UNAVAILABLE };
  }

  const store = await getItemStore(input.productSlug);
  const item = await store.get(input.externalId);
  if (!item || item.productSlug !== input.productSlug) {
    console.info(
      `[dispatch-scheduler] skip: item not found (${input.productSlug}/${input.externalId})`,
    );
    return { scheduled: false, reason: DISPATCH_UNAVAILABLE };
  }

  if (isReviewItem(item)) {
    console.info(`[dispatch-scheduler] skip: ${input.externalId} is a review item`);
    return { scheduled: false, reason: REVIEW_ITEM_NOT_DISPATCHABLE };
  }

  const requestedSpecialist = input.specialistId ?? inferEarlyLoopDraftReviewer(product, item);
  const resolvedSpecialist = resolveSpecialistId(item.currentStage, requestedSpecialist);
  const dispatchSpecialist = resolvedSpecialist ?? requestedSpecialist;
  const draftReviewerStage =
    dispatchSpecialist === 'spec-draft-reviewer'
      ? 'spec-draft'
      : dispatchSpecialist === 'plan-draft-reviewer'
        ? 'plan-draft'
        : undefined;
  if (draftReviewerStage) {
    const skipReason = draftReviewerSkipReason({
      earlyLoopEnabled: product.review?.early_loop?.enabled === true,
      itemStage: item.currentStage,
      draftStage: draftReviewerStage,
    });
    if (skipReason) {
      console.info(
        `[dispatch-scheduler] skip: ${dispatchSpecialist} ${skipReason} (stage '${item.currentStage}', need '${draftReviewerStage}') (${input.productSlug}/${input.externalId})`,
      );
      return {
        scheduled: false,
        reason: skipReason,
      };
    }
  }
  if (!dispatchSpecialist) {
    console.info(
      `[dispatch-scheduler] skip: no specialist for stage '${item.currentStage}' (${input.productSlug}/${input.externalId})`,
    );
    return {
      scheduled: false,
      reason: DISPATCH_UNAVAILABLE,
    };
  }

  const githubToken = readGitHubTokenFromEnv();
  if (!githubToken) {
    console.error('[dispatch-scheduler] GITHUB_TOKEN is not configured — dispatch skipped');
    if (input.targetRevision || input.prNumber !== undefined) {
      try {
        await persistPendingReviewDispatch({
          dataRoot: dataRootFromEnv(),
          productSlug: input.productSlug,
          externalId: input.externalId,
          specialistId: dispatchSpecialist,
          prNumber: input.prNumber,
          targetRevision: input.targetRevision,
          triggeredBy: input.triggeredBy,
          requestId: input.requestId,
          approvalGeneration: input.approvalGeneration,
          approvalResume: input.approvalResume,
        });
      } catch (err) {
        logErrorMetadata('dispatch-scheduler persist pending (no token)', err);
      }
    }
    return { scheduled: false, reason: DISPATCH_UNAVAILABLE };
  }

  const dataRoot = dataRootFromEnv();
  const workdir = join(dataRoot, 'worktrees', input.productSlug, input.externalId);

  const park = (approval: { approvalGeneration?: number; targetRevision?: string }) =>
    persistPendingReviewDispatch({
      dataRoot,
      productSlug: input.productSlug,
      externalId: input.externalId,
      specialistId: dispatchSpecialist,
      prNumber: input.prNumber,
      targetRevision: approval.targetRevision ?? input.targetRevision,
      triggeredBy: input.triggeredBy,
      requestId: input.requestId,
      // A resume stays one; anything else queues a pass of its own.
      ...(input.approvalResume
        ? { approvalResume: true, approvalGeneration: input.approvalGeneration }
        : {}),
    });

  let accepted: Awaited<ReturnType<typeof acceptDispatchJob>>;
  try {
    accepted = await acceptDispatchJob({
      ...input,
      product,
      specialistId: dispatchSpecialist,
    });
  } catch (err) {
    if (!getReviewApprovalService()) throw err;
    // The PR could not be read or the record written: nothing may start yet.
    logErrorMetadata('dispatch-scheduler accept', err);
    if (input.targetRevision || input.prNumber !== undefined) await park({});
    return { scheduled: false, reason: DISPATCH_UNAVAILABLE };
  }
  if ('superseded' in accepted) {
    return { scheduled: false, reason: REVIEW_PASS_SUPERSEDED };
  }
  const { outcome, target, approvalPass } = accepted;
  if ('duplicate' in outcome) {
    console.info(
      `[dispatch-scheduler] dispatch skipped — target revision already scheduled (${outcome.existingJobId})`,
    );
    return {
      scheduled: false,
      reason: DUPLICATE_TARGET_REVISION,
    };
  }
  if ('conflict' in outcome) {
    if (input.targetRevision || input.prNumber !== undefined) {
      await park({ targetRevision: target?.head });
    }
    console.info(
      `[dispatch-scheduler] dispatch skipped — job already running (${outcome.runningJobId})`,
    );
    return {
      scheduled: false,
      reason: DISPATCH_UNAVAILABLE,
    };
  }

  console.info(
    `[dispatch-scheduler] ${input.triggeredBy} → job ${outcome.job.jobId} for ${input.productSlug}/${input.externalId} (${dispatchSpecialist})`,
  );

  void runDispatchJob(outcome.job, {
    product,
    item,
    workdir,
    dataRoot,
    specialistId: dispatchSpecialist,
    feedback: undefined,
    githubToken,
    ...(approvalPass ? { approvalPass } : {}),
  }).catch((err) => {
    logErrorMetadata('dispatch-scheduler runDispatchJob', err);
  });

  return { scheduled: true, jobId: outcome.job.jobId };
}
