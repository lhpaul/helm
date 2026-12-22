/**
 * Review items (#174, ADR-048): findings-only reviews of PRs made outside the
 * Helm workflow, requested with the `helm:review` label or `POST /api/reviews`.
 *
 * Events only trigger work. Everything goes through one reconciliation that runs
 * under a per-item lock and reads the PR from GitHub:
 * - cleanup (clear a grant, drop queued work, take an approval back) follows the
 *   current state, whatever triggered it;
 * - granting (queue or start a pass, let a clean result approve) also needs a
 *   grant bound to the latest `helm:review` application. A failed read grants
 *   nothing.
 *
 * The approval service (#175) stays the only writer of the `helm/review` status
 * and the `ready-for-human-review` label: this service only queues, completes,
 * resets and revokes generations of the PR's approval record.
 *
 * Passes run through `runReviewItemPass`, which never remediates or pushes.
 */
import { randomUUID } from 'node:crypto';
import type { ReviewApproval, ReviewItemPassResult } from '@helm/orchestrator';
import type { CodeRepo, Product } from '@helm/shared';
import { isWritePermission } from './github-pr.js';
import {
  GitHubReviewError,
  type LabelApplication,
  type PullRequestState,
  type ReviewItemGitHubClient,
} from './github-review.js';
import { getItemStore, getJobStore, getProductRegistry } from './index.js';
import type { Job } from './job-store.js';
import { findProductByCodeRepo } from './product-repos.js';
import { isPassBound, type ReviewApprovalService } from './review-approval.js';
import { normalizePrKey, type PrKey } from './review-approval-store.js';
import { passTimeoutSec } from './review-pass.js';
import {
  EXTERNAL_ID_REGEX,
  isReviewItem,
  type QueuedReviewPass,
  type ReviewGrant,
  type ReviewItem,
  type ReviewItemData,
  type ReviewRange,
  type RunningReviewPass,
} from './types.js';

export const REVIEW_LABEL = 'helm:review';

const SERVED_REQUEST_KEYS_CAP = 100;
const HANDLED_DELIVERIES_CAP = 50;
/** How long an API call waits for the `labeled` event it caused. */
const API_ECHO_TTL_MS = 10 * 60_000;
/** GitHub's API can lag behind the webhook it just sent. */
const LAG_RETRY_DELAYS_MS = [1_000, 2_000];
/** A payload's `updated_at` can be a little later than the label event it reports. */
const LABEL_EVENT_SKEW_MS = 5_000;

type WebhookSource = {
  deliveryId?: string;
  /** The PR's `updated_at` in the payload: an older API answer is stale. */
  updatedAt?: string;
};

export type ReviewTrigger =
  | ({ kind: 'label'; senderLogin: string | null } & WebhookSource)
  | ({ kind: 'push'; before?: string; after?: string; newBaseRef?: string } & WebhookSource)
  | ({ kind: 'unlabeled' | 'closed' | 'echo' } & WebhookSource)
  | { kind: 'decision'; id: string; recordedAt: string; deliveryId?: string }
  | { kind: 'api' | 'job-ended' | 'sweep' };

export type ReviewRefusal =
  | 'pull_request_closed'
  | 'fork_head'
  | 'helm_branch'
  | 'release_branch'
  | 'review_item_ended'
  | 'no_write_permission'
  | 'label_application_ambiguous';

export type ReconcileResult =
  /** Nothing to do: unknown repo or item, or an event already handled. */
  | { status: 'ignored'; reason: string }
  | { status: 'refused'; reason: ReviewRefusal }
  /** GitHub could not be read or written; nothing was granted. */
  | { status: 'unavailable'; notFound: boolean }
  | {
      status: 'ok';
      item: ReviewItem;
      /** Head of the pass this item now has queued or running, if any. */
      activeHead: string | null;
    };

export type ReviewTarget = { product: Product; codeRepo: CodeRepo; key: PrKey };

/** What a pass needs from the server; see `review-item-pass-runner.ts`. */
export type RunReviewPassInput = ReviewTarget & {
  externalId: string;
  jobId: string;
  pr: PullRequestState;
  onReviewHead: (sha: string) => Promise<'proceed' | 'held'>;
  readRange: () => Promise<ReviewRange>;
};

export type ReviewItemServiceOptions = {
  github: ReviewItemGitHubClient;
  approvals: ReviewApprovalService;
  runPass: (input: RunReviewPassInput) => Promise<ReviewItemPassResult>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export function reviewItemExternalId(pr: PrKey): string {
  const id = `pr.${pr.owner}.${pr.repo}.${pr.prNumber}`.toLowerCase();
  if (!EXTERNAL_ID_REGEX.test(id)) throw new Error('Unsafe review item id');
  return id;
}

const REFUSAL_TEXT: Record<
  'fork_head' | 'helm_branch' | 'release_branch' | 'no_write_permission',
  string
> = {
  fork_head: 'the head branch is not in this repository. Helm does not review forks.',
  helm_branch: "branches starting with `helm/` belong to Helm's own workflow.",
  release_branch: 'release branches are not reviewed.',
  no_write_permission:
    'write permission on this repository could not be confirmed for the account that added the label.',
};

const rangeOf = (pr: PullRequestState): ReviewRange => ({
  baseRef: pr.baseRef,
  baseSha: pr.baseSha,
  headSha: pr.headSha,
});

const sameRange = (a: ReviewRange, b: ReviewRange): boolean =>
  a.headSha === b.headSha && a.baseSha === b.baseSha && a.baseRef === b.baseRef;

const hasReviewLabel = (pr: PullRequestState): boolean =>
  pr.labels.some((label) => label.toLowerCase() === REVIEW_LABEL);

/**
 * Whether the API answer predates the event. A PR updated after the event may
 * contradict it: the event is then the late one, and the current state counts.
 */
function isStale(pr: PullRequestState, trigger: ReviewTrigger): boolean {
  const updatedAt = 'updatedAt' in trigger ? trigger.updatedAt : undefined;
  const age = updatedAt ? Date.parse(pr.updatedAt) - Date.parse(updatedAt) : 0;
  if (age < 0) return true;
  if (trigger.kind === 'push' && trigger.after) {
    // Any other update also moves `updatedAt`, so the old head is never trusted.
    if (pr.headSha === trigger.before && pr.headSha !== trigger.after) return true;
  }
  if (age > 0) return false;
  switch (trigger.kind) {
    case 'label':
      return pr.open && !hasReviewLabel(pr);
    case 'unlabeled':
      return pr.open && hasReviewLabel(pr);
    case 'closed':
      return pr.open;
    case 'push':
      return trigger.newBaseRef !== undefined && pr.baseRef !== trigger.newBaseRef;
    default:
      return false;
  }
}

/** Why Helm must not run agents on this PR, whoever asks. */
function ineligibility(
  pr: PullRequestState,
): 'pull_request_closed' | 'fork_head' | 'helm_branch' | 'release_branch' | null {
  if (!pr.open) return 'pull_request_closed';
  if (pr.headRepo?.toLowerCase() !== pr.baseRepo.toLowerCase()) return 'fork_head';
  if (pr.headRef.startsWith('helm/')) return 'helm_branch';
  if (pr.headRef.startsWith('release/')) return 'release_branch';
  return null;
}

function logFailure(scope: string, err: unknown): void {
  console.error(
    `[review-items] ${scope} failed: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/** A GitHub call failed: grant nothing, and let the caller retry. */
class ReadFailedError extends Error {
  constructor(readonly notFound = false) {
    super('GitHub state is unavailable');
  }
}

type GrantRequest = { key: string; kind: 'explicit' | 'range' | 'decision'; recordedAt?: string };

/** Whether a clean pass may approve. `unknown`: GitHub could not be read. */
type ApprovalStanding = 'yes' | 'no' | 'no-permission' | 'unknown';

/** A label application Helm must refuse: remove the label and comment once. */
type LabelRefusal = { eventId: number };

export class ReviewItemService {
  readonly github: ReviewItemGitHubClient;
  private readonly approvals: ReviewApprovalService;
  private readonly runPass: ReviewItemServiceOptions['runPass'];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly passes = new Set<Promise<void>>();
  /**
   * API calls waiting for their own `labeled` event, by item. In memory: after a
   * restart the echo is an ordinary event for an application already granted.
   */
  private readonly echoes = new Map<string, number>();

  constructor(options: ReviewItemServiceOptions) {
    this.github = options.github;
    this.approvals = options.approvals;
    this.runPass = options.runPass;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  private withLock<T>(
    item: { product: Product; externalId: string },
    task: () => Promise<T>,
  ): Promise<T> {
    const id = `${item.product.product.slug}/${item.externalId}`;
    const run = (this.locks.get(id) ?? Promise.resolve()).then(task, task);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return run;
  }

  /** Resolves once every started pass and reconciliation has finished. */
  async whenIdle(): Promise<void> {
    while (this.passes.size > 0 || this.locks.size > 0) {
      await Promise.allSettled([...this.passes, ...this.locks.values()]);
    }
  }

  // ── Entry points ───────────────────────────────────────────────────────────

  /** Resolves the PR's product and reconciles. Unregistered repos are ignored. */
  async handle(pr: PrKey, trigger: ReviewTrigger): Promise<ReconcileResult> {
    const resolved = await this.resolveTarget(pr, trigger.kind === 'label');
    if ('target' in resolved) return this.reconcile(resolved.target, trigger);
    // The repo left the registry: its marker must not outlive a new head.
    const key = normalizePrKey(pr);
    if (key) await this.approvals.revokeApproval(key, 'review_withdrawn');
    return { status: 'ignored', reason: resolved.reason };
  }

  private async resolveTarget(
    pr: PrKey,
    log: boolean,
  ): Promise<{ target: ReviewTarget } | { reason: string }> {
    const key = normalizePrKey(pr);
    const match = await findProductByCodeRepo(pr.owner, pr.repo);
    if (key && match.kind === 'found') {
      return { target: { product: match.product, codeRepo: match.codeRepo, key } };
    }
    if (match.kind === 'ambiguous') {
      console.error(
        `[review-items] configuration error: ${pr.owner}/${pr.repo} belongs to several products (${match.slugs.join(', ')})`,
      );
      return { reason: 'repository_ambiguous' };
    }
    if (log) {
      console.info(
        `[review-items] request ignored — ${pr.owner}/${pr.repo} is not a registered code repo`,
      );
    }
    return { reason: 'repository_not_registered' };
  }

  /** The active review item behind a PR comment, or `null`. */
  async findActive(pr: PrKey): Promise<{ target: ReviewTarget; item: ReviewItem } | null> {
    const resolved = await this.resolveTarget(pr, false);
    if (!('target' in resolved)) return null;
    const { target } = resolved;
    const store = await getItemStore(target.product.product.slug);
    const item = await store.get(reviewItemExternalId(target.key));
    if (!item || !isReviewItem(item) || item.review.status !== 'active') return null;
    return { target, item };
  }

  async reconcile(target: ReviewTarget, trigger: ReviewTrigger): Promise<ReconcileResult> {
    const externalId = reviewItemExternalId(target.key);
    return this.withLock({ product: target.product, externalId }, async () => {
      try {
        return await this.reconcileLocked(target, trigger);
      } catch (err) {
        if (!(err instanceof ReadFailedError)) throw err;
        // Removing the ready label is always safe; anything else waits.
        await this.approvals.revokeApproval(target.key, 'state_unavailable');
        return { status: 'unavailable', notFound: err.notFound };
      }
    });
  }

  /**
   * Starts queued passes and settles the ones a restart or a deadline cut short.
   * It never creates work of its own, so an idle item is left alone.
   *
   * That includes a PR whose base branch only moved forward. Its reviewed diff,
   * `<base>...<head>`, starts at the merge base and is still the same.
   */
  async sweep(): Promise<void> {
    const jobStore = await getJobStore();
    for (const product of await getProductRegistry()) {
      const store = await getItemStore(product.product.slug);
      for (const item of await store.list()) {
        if (!isReviewItem(item)) continue;
        const { queued, running, owner, repo, prNumber } = item.review;
        if (!queued && !running) continue;
        const key = { owner, repo, prNumber };
        try {
          if (running && isLive(await jobStore.getJob(running.jobId))) continue;
          if (queued?.held) {
            // Retried outside the lock: it can take a while.
            if (!(await this.approvals.ensurePending(key, queued.generation))) continue;
            await this.releaseHeld(product, item.externalId, queued.generation);
          }
          // Resolves the product again: the registry may have changed since.
          await this.handle(key, { kind: 'sweep' });
        } catch (err) {
          logFailure(`sweep of ${item.externalId}`, err);
        }
      }
    }
  }

  private async releaseHeld(
    product: Product,
    externalId: string,
    generation: number,
  ): Promise<void> {
    await this.withLock({ product, externalId }, async () => {
      const store = await getItemStore(product.product.slug);
      const item = await store.get(externalId);
      if (!item || !isReviewItem(item) || item.review.queued?.generation !== generation) return;
      const queued: QueuedReviewPass = { ...item.review.queued };
      delete queued.held;
      await store.saveReview(item.externalId, { ...item.review, queued });
    });
  }

  // ── Reconciliation ─────────────────────────────────────────────────────────

  private async reconcileLocked(
    target: ReviewTarget,
    received: ReviewTrigger,
  ): Promise<ReconcileResult> {
    const { key } = target;
    const productSlug = target.product.product.slug;
    const externalId = reviewItemExternalId(key);
    const store = await getItemStore(productSlug);
    const existing = await store.get(externalId);
    if (existing && !isReviewItem(existing)) {
      console.error(`[review-items] ${externalId} is taken by a tracked item — ignored`);
      return { status: 'ignored', reason: 'item_id_taken' };
    }
    const deliveryId = 'deliveryId' in received ? received.deliveryId : undefined;
    if (deliveryId && existing?.review.handledDeliveries.includes(deliveryId)) {
      return { status: 'ignored', reason: 'delivery_already_handled' };
    }

    const trigger = await this.consumeEcho(externalId, received);
    const requests = trigger.kind === 'label' || trigger.kind === 'api';
    if (!existing && !requests) return { status: 'ignored', reason: 'no_review_item' };

    const pr = await this.readPullRequest(key, trigger);
    const review = existing ? structuredClone(existing.review) : newReviewData(key, pr);
    if (deliveryId) {
      review.handledDeliveries = [...review.handledDeliveries, deliveryId].slice(
        -HANDLED_DELIVERIES_CAP,
      );
    }
    await this.settleInterrupted(review);

    // ── Is the PR reviewable at all? ──
    const blocked = ineligibility(pr) ?? (review.status === 'ended' ? 'review_item_ended' : null);
    if (blocked && trigger.kind === 'label' && hasReviewLabel(pr) && blocked in REFUSAL_TEXT) {
      await this.commentRefusal(key, blocked as keyof typeof REFUSAL_TEXT, blocked);
    }
    if (blocked && !existing) return { status: 'refused', reason: blocked };
    if (!pr.open) review.status = 'ended';

    // ── Did the reviewed diff change? ──
    // `base.sha` is the base commit GitHub recorded for the PR when it was opened
    // or last updated, not the tip of the base branch: merges to the base do not
    // change it, so they neither reset an approval nor queue a pass.
    let rangeKey: string | null = null;
    if (pr.open) {
      const range = rangeOf(pr);
      const seen = review.lastSeenRange;
      if (!seen) {
        review.lastSeenRange = { ...range, seq: 0 };
      } else if (!sameRange(seen, range)) {
        const seq = seen.seq + 1;
        review.lastSeenRange = { ...range, seq };
        rangeKey = `range:${range.baseSha}..${range.headSha}#${seq}`;
        await this.approvals.resetApproval(key, {
          reason: seen.headSha === range.headSha ? 'new_base' : 'new_head',
          head: range.headSha,
        });
      }
    }

    // ── Grant ──
    const pending: GrantRequest[] = [];
    let refusal: LabelRefusal | null = null;
    let ambiguous = false;
    if (blocked) {
      review.grant = null;
    } else if (trigger.kind === 'api') {
      const eventId = await this.applicationForApi(target, externalId, pr);
      if (eventId === null) {
        ambiguous = true;
        review.grant = null;
      } else {
        review.grant = { source: 'operator', eventId, grantedAt: this.at() };
        pending.push({ key: `api:${randomUUID()}`, kind: 'explicit' });
      }
    } else if (!hasReviewLabel(pr)) {
      review.grant = null;
    } else if (trigger.kind === 'label' || review.grant) {
      const application = await this.readApplication(
        key,
        trigger.kind === 'label' ? trigger : undefined,
      );
      const current = application && !application.removed ? application : null;
      if (!current) {
        review.grant = null;
      } else if (current.eventId !== review.grant?.eventId) {
        // Whatever was granted belonged to an older application.
        review.grant = null;
        if (trigger.kind === 'label') {
          review.grant = await this.grantFor(key, current);
          if (review.grant) {
            pending.push({ key: `label:${current.eventId}`, kind: 'explicit' });
          } else {
            refusal = { eventId: current.eventId };
          }
        }
      }
    }
    if (ambiguous && !existing) {
      return { status: 'refused', reason: 'label_application_ambiguous' };
    }
    if (review.grant && rangeKey) pending.push({ key: rangeKey, kind: 'range' });
    if (review.grant && trigger.kind === 'decision') {
      pending.push({
        key: `decision:${trigger.id}`,
        kind: 'decision',
        recordedAt: trigger.recordedAt,
      });
    }

    const known = new Set([...review.servedRequestKeys, ...(review.queued?.requestKeys ?? [])]);
    const fresh = pending.filter((request) => !known.has(request.key));

    // A stored label grant is re-checked before anything is queued or started.
    const justGranted = fresh.some((request) => request.key.startsWith('label:'));
    if (
      review.grant?.source === 'label' &&
      !justGranted &&
      (fresh.length > 0 || review.queued) &&
      !(await this.canWrite(key, review.grant.login))
    ) {
      refusal = { eventId: review.grant.eventId };
      review.grant = null;
    }

    // ── Queue ──
    if (!review.grant) {
      if (review.queued) {
        review.queued = null;
        await this.approvals.resetApproval(key, { reason: 'review_withdrawn' });
      } else {
        await this.approvals.revokeApproval(key, 'review_withdrawn');
      }
    } else {
      await this.queueRequests(target, externalId, review, rangeOf(pr), fresh);
    }

    if (!existing && !review.grant) {
      if (refusal) await this.refuseApplication(key, refusal);
      return refusal
        ? { status: 'refused', reason: 'no_write_permission' }
        : { status: 'ignored', reason: 'label_not_applied' };
    }
    let item = existing
      ? await store.saveReview(externalId, review)
      : await store.createReviewItem({
          externalId,
          triggeredBy: trigger.kind === 'api' ? 'api:reviews' : 'webhook:review-label',
          review,
        });

    if (refusal) {
      try {
        await this.refuseApplication(key, refusal);
      } catch (err) {
        // A retry of this delivery has to reach the removal again.
        await store.saveReview(externalId, {
          ...review,
          handledDeliveries: review.handledDeliveries.filter((id) => id !== deliveryId),
        });
        throw err;
      }
    }
    if (review.queued && !review.queued.held && !review.running) {
      item = (await this.startQueued(target, item, pr)) ?? item;
    }

    if (refusal) return { status: 'refused', reason: 'no_write_permission' };
    if (ambiguous) return { status: 'refused', reason: 'label_application_ambiguous' };
    if (blocked && requests) return { status: 'refused', reason: blocked };
    const { queued, running } = item.review;
    return { status: 'ok', item, activeHead: (queued ?? running)?.headSha ?? null };
  }

  /**
   * The `labeled` event of Helm's own API call grants nothing again: it only
   * reconciles, like any event that creates no work.
   */
  private async consumeEcho(externalId: string, trigger: ReviewTrigger): Promise<ReviewTrigger> {
    if (trigger.kind !== 'label') return trigger;
    const expiresAt = this.echoes.get(externalId);
    if (expiresAt === undefined) return trigger;
    if (expiresAt <= this.now()) {
      this.echoes.delete(externalId);
      return trigger;
    }
    const login = await this.github.helmLogin().catch(() => null);
    if (!login || trigger.senderLogin?.toLowerCase() !== login.toLowerCase()) return trigger;
    this.echoes.delete(externalId);
    return { kind: 'echo', deliveryId: trigger.deliveryId, updatedAt: trigger.updatedAt };
  }

  /**
   * Reads the PR, giving the API a moment to show what the event announced. If
   * it still does not, this fails: acting on the old state would take the event
   * as handled and could leave an approval that no longer holds.
   */
  private async readPullRequest(key: PrKey, trigger: ReviewTrigger): Promise<PullRequestState> {
    const read = () => this.github.getPullRequestState(key.owner, key.repo, key.prNumber);
    try {
      let pr = await read();
      for (const delay of LAG_RETRY_DELAYS_MS) {
        if (!isStale(pr, trigger)) return pr;
        await this.sleep(delay);
        pr = await read();
      }
      if (isStale(pr, trigger)) throw new GitHubReviewError('GitHub does not show the event yet');
      return pr;
    } catch (err) {
      logFailure('pull request read', err);
      throw new ReadFailedError(err instanceof GitHubReviewError && err.status === 404);
    }
  }

  /**
   * The latest `helm:review` application. For a `labeled` event it must be the
   * announced one or a newer one: an older answer would credit the request to
   * whoever applied the label before, so it fails instead.
   */
  private async readApplication(
    key: PrKey,
    announced?: { updatedAt?: string },
  ): Promise<LabelApplication | null> {
    const read = () =>
      this.github.latestLabelApplication(key.owner, key.repo, key.prNumber, REVIEW_LABEL);
    const since = announced?.updatedAt
      ? Date.parse(announced.updatedAt) - LABEL_EVENT_SKEW_MS
      : -Infinity;
    const shown = (application: LabelApplication | null) =>
      application !== null && !application.removed && Date.parse(application.createdAt) >= since;
    try {
      let application = await read();
      if (!announced) return application;
      for (const delay of LAG_RETRY_DELAYS_MS) {
        if (shown(application)) return application;
        await this.sleep(delay);
        application = await read();
      }
      if (!shown(application)) throw new GitHubReviewError('The label event is not visible yet');
      return application;
    } catch (err) {
      logFailure('label event read', err);
      throw new ReadFailedError();
    }
  }

  private async canWrite(key: PrKey, login: string): Promise<boolean> {
    try {
      return isWritePermission(await this.github.getPermission(key.owner, key.repo, login));
    } catch (err) {
      logFailure('permission lookup', err);
      return false;
    }
  }

  /** Credited to whoever made the application, never to the event's sender. */
  private async grantFor(key: PrKey, application: LabelApplication): Promise<ReviewGrant | null> {
    const { actor, eventId } = application;
    if (!actor || !(await this.canWrite(key, actor))) return null;
    return { source: 'label', login: actor, eventId, grantedAt: this.at() };
  }

  /**
   * The label application an API grant binds to: the one it observes, or the one
   * it makes. `null` when that is ambiguous, so nothing is granted.
   */
  private async applicationForApi(
    target: ReviewTarget,
    externalId: string,
    pr: PullRequestState,
  ): Promise<number | null> {
    const { owner, repo, prNumber } = target.key;
    if (hasReviewLabel(pr)) {
      const observed = await this.readApplication(target.key);
      return observed && !observed.removed ? observed.eventId : null;
    }
    const readEvents = () => this.github.listLabelEvents(owner, repo, prNumber, REVIEW_LABEL);
    try {
      const login = (await this.github.helmLogin()).toLowerCase();
      const before = new Set((await readEvents()).map((event) => event.eventId));
      this.echoes.set(externalId, this.now() + API_ECHO_TTL_MS);
      await this.github.addLabel(owner, repo, prNumber, REVIEW_LABEL);
      const readNew = async () =>
        (await readEvents()).filter((event) => !before.has(event.eventId));
      let added = await readNew();
      for (const delay of LAG_RETRY_DELAYS_MS) {
        if (added.length > 0) break;
        await this.sleep(delay);
        added = await readNew();
      }
      // Anything but Helm's own single application may be someone else's.
      const [own] = added;
      if (added.length !== 1 || own?.action !== 'labeled') return null;
      return own.actor?.toLowerCase() === login ? own.eventId : null;
    } catch (err) {
      logFailure('review label', err);
      throw new ReadFailedError();
    }
  }

  /** Decides which requests need a pass of their own, and fills the one slot. */
  private async queueRequests(
    target: ReviewTarget,
    externalId: string,
    review: ReviewItemData,
    range: ReviewRange,
    requests: GrantRequest[],
  ): Promise<void> {
    if (requests.length === 0) return;
    const { running } = review;
    // A running pass someone superseded no longer answers anything.
    const runningCounts =
      running !== null &&
      sameRange(running, range) &&
      (await this.ownsRecord(target.key, running.generation));
    const needsPass = requests.some((request) => {
      if (request.kind === 'range') return true;
      if (review.queued) return false;
      if (!runningCounts) return true;
      return request.kind === 'decision' && !(request.recordedAt! < running.startedAt);
    });
    const keys = requests.map((request) => request.key);
    if (!needsPass) {
      if (review.queued) review.queued.requestKeys.push(...keys);
      else markServed(review, keys);
      return;
    }
    const reason = requests.at(-1)!.key;
    review.queued = {
      ...range,
      requestedAt: this.at(),
      reason,
      requestKeys: [...(review.queued?.requestKeys ?? []), ...keys],
      generation: await this.queueGeneration(target, externalId, range.headSha, reason),
    };
  }

  private queueGeneration(
    target: ReviewTarget,
    externalId: string,
    head: string,
    requestKey: string,
  ): Promise<number> {
    return this.approvals.queuePass(target.key, {
      productSlug: target.product.product.slug,
      externalId,
      artifact: 'review',
      specialistId: 'reviewer-fanout',
      head,
      dedupeKey: `${head}@${requestKey}`,
    });
  }

  private async ownsRecord(key: PrKey, generation: number): Promise<boolean> {
    const record = await this.approvals.getApproval(key);
    return (
      record !== null &&
      record.generation === generation &&
      isPassBound(record) &&
      !record.pass!.closed
    );
  }

  private async refuseApplication(key: PrKey, refusal: LabelRefusal): Promise<void> {
    try {
      await this.github.removeLabel(key.owner, key.repo, key.prNumber, REVIEW_LABEL);
    } catch (err) {
      logFailure('review label removal', err);
      throw new ReadFailedError();
    }
    await this.commentRefusal(key, 'no_write_permission', `event-${refusal.eventId}`);
  }

  /** One comment per `id`, whatever is redelivered. */
  private async commentRefusal(
    key: PrKey,
    reason: keyof typeof REFUSAL_TEXT,
    id: string,
  ): Promise<void> {
    const marker = `<!-- helm:review-refused:${id} -->`;
    try {
      await this.github.upsertMarkerComment({
        ...key,
        marker,
        render: () =>
          [
            marker,
            `Helm did not accept this \`${REVIEW_LABEL}\` request: ${REFUSAL_TEXT[reason]}`,
          ].join('\n'),
      });
    } catch (err) {
      logFailure('refusal comment', err);
      throw new ReadFailedError();
    }
  }

  // ── Passes ─────────────────────────────────────────────────────────────────

  /** A pass whose job is gone (restart, deadline) ended without a result. */
  private async settleInterrupted(review: ReviewItemData): Promise<void> {
    const { running } = review;
    if (!running) return;
    const job = await (await getJobStore()).getJob(running.jobId);
    if (isLive(job)) return;
    review.running = null;
    review.lastPass = {
      ...completedFrom(running),
      completedAt: job?.finishedAt ?? this.at(),
      outcome: 'unavailable',
      reviewedSha: null,
    };
  }

  /** Runs under the lock, right after the grant was validated. */
  private async startQueued(
    target: ReviewTarget,
    item: ReviewItem,
    pr: PullRequestState,
  ): Promise<ReviewItem | null> {
    const queued = item.review.queued!;
    const slug = target.product.product.slug;
    const store = await getItemStore(slug);
    // A restart can close the generation of a pass that never started.
    const generation = (await this.ownsRecord(target.key, queued.generation))
      ? queued.generation
      : await this.queueGeneration(target, item.externalId, queued.headSha, queued.reason);
    const outcome = await (
      await getJobStore()
    ).createJobIfNoRunning({
      productSlug: slug,
      externalId: item.externalId,
      specialistId: 'reviewer-fanout',
      targetRevision: queued.headSha,
      dedupeKey: `${queued.headSha}@${queued.reason}`,
    });
    // Another job holds the item: its end, or the sweep, starts this one.
    if ('conflict' in outcome) {
      return store.saveReview(item.externalId, {
        ...item.review,
        queued: { ...queued, generation },
      });
    }
    const review: ReviewItemData = structuredClone({ ...item.review, queued: null });
    markServed(review, queued.requestKeys);
    if ('duplicate' in outcome) {
      console.info(`[review-items] ${item.externalId}: request already reviewed`);
      await this.approvals.resetApproval(target.key, { reason: 'review_withdrawn' });
      return store.saveReview(item.externalId, review);
    }
    const { job } = outcome;
    const running: RunningReviewPass = {
      ...rangeOf(pr),
      jobId: job.jobId,
      generation,
      startedAt: this.at(),
      requestKeys: queued.requestKeys,
    };
    review.running = running;
    let started: ReviewItem;
    try {
      started = await store.saveReview(item.externalId, review);
    } catch (err) {
      await this.endJob(job.jobId, { status: 'error', error: 'review item could not be saved' });
      throw err;
    }
    console.info(
      `[review-items] ${queued.reason} → job ${job.jobId} for ${slug}/${item.externalId}`,
    );
    const pass = this.run(target, item.externalId, pr, running, queued).catch((err) =>
      logFailure(`pass ${job.jobId}`, err),
    );
    this.passes.add(pass);
    void pass.then(() => this.passes.delete(pass));
    return started;
  }

  private async run(
    target: ReviewTarget,
    externalId: string,
    pr: PullRequestState,
    running: RunningReviewPass,
    queued: QueuedReviewPass,
  ): Promise<void> {
    const { key } = target;
    const { jobId, generation } = running;
    const jobStore = await getJobStore();
    let result: ReviewItemPassResult | undefined;
    let error: string | undefined;
    try {
      const timeoutSec = passTimeoutSec(target.product);
      const started = await this.approvals.startPass(key, generation, { jobId, timeoutSec });
      if (started !== 'started') {
        await this.cancelUnstarted(target, externalId, running, queued, started);
        return;
      }
      await jobStore.updateJob(jobId, {
        deadlineAt: new Date(this.now() + timeoutSec * 1000).toISOString(),
      });
      result = await this.runPass({
        ...target,
        externalId,
        jobId,
        pr,
        onReviewHead: async (sha) =>
          (await jobStore.getJob(jobId))?.abandoned
            ? 'held'
            : this.approvals.onReviewHead(key, generation, sha),
        readRange: async () =>
          rangeOf(await this.github.getPullRequestState(key.owner, key.repo, key.prNumber)),
      });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      logFailure(`pass ${jobId}`, err);
    }
    await this.finish(target, externalId, running, result, error);
    await this.handle(target.key, { kind: 'job-ended' });
  }

  /** The pass may not start: superseded, or `pending` could not be written. */
  private async cancelUnstarted(
    target: ReviewTarget,
    externalId: string,
    running: RunningReviewPass,
    queued: QueuedReviewPass,
    outcome: 'superseded' | 'status_write_failed',
  ): Promise<void> {
    await this.withLock({ product: target.product, externalId }, async () => {
      await this.endJob(running.jobId, { status: 'cancelled', error: outcome });
      const store = await getItemStore(target.product.product.slug);
      const item = await store.get(externalId);
      if (!item || !isReviewItem(item) || item.review.running?.jobId !== running.jobId) return;
      const review = { ...item.review, running: null };
      const waits =
        outcome === 'status_write_failed' &&
        !review.queued &&
        review.grant !== null &&
        (await this.ownsRecord(target.key, running.generation));
      if (waits) {
        review.queued = { ...queued, generation: running.generation, held: true };
      }
      await store.saveReview(externalId, review);
    });
    await this.handle(target.key, { kind: 'job-ended' });
  }

  /** Records the result. Only a grant that is still valid lets it approve. */
  private async finish(
    target: ReviewTarget,
    externalId: string,
    running: RunningReviewPass,
    result: ReviewItemPassResult | undefined,
    error: string | undefined,
  ): Promise<void> {
    await this.withLock({ product: target.product, externalId }, async () => {
      const { key } = target;
      try {
        const store = await getItemStore(target.product.product.slug);
        const stored = await store.get(externalId);
        const item = stored && isReviewItem(stored) ? stored : null;
        const review = item?.review;

        let approval = finalVerdict(result);
        let standing: ApprovalStanding = 'yes';
        if (approval?.verdict === 'clean') {
          standing = await this.mayApprove(key, item, running);
          if (standing === 'unknown') approval = { ...approval, verdict: 'missing_evidence' };
        }
        const withdrawn = standing === 'no' || standing === 'no-permission';
        if (withdrawn && (await this.ownsRecord(key, running.generation))) {
          await this.approvals.resetApproval(key, { reason: 'review_withdrawn' });
        } else {
          await this.approvals.completePass(key, running.generation, approval);
        }

        if (review?.running?.jobId === running.jobId) {
          await store.saveReview(externalId, {
            ...review,
            grant: standing === 'no-permission' ? null : review.grant,
            running: null,
            lastPass: {
              ...completedFrom(running),
              completedAt: this.at(),
              outcome: result?.outcome ?? 'unavailable',
              reviewedSha: result?.reviewedSha ?? null,
            },
          });
        }
        if (standing === 'no-permission' && review?.grant) {
          await this.refuseApplication(key, { eventId: review.grant.eventId });
        }
      } catch (err) {
        logFailure(`result of pass ${running.jobId}`, err);
      } finally {
        const failed = !result || result.outcome === 'unavailable';
        const status = failed ? 'error' : 'done';
        const detail = error ?? result?.error ?? result?.unavailableReasons.join(' ');
        await this.endJob(running.jobId, {
          status,
          ...(failed ? { error: detail || 'review pass failed' } : {}),
          ...(result
            ? {
                result: {
                  specialistId: 'reviewer-fanout',
                  status,
                  costUsd: result.costUsd,
                  durationMs: result.durationMs,
                  approval: result.approval,
                },
              }
            : {}),
        });
      }
    });
  }

  /** The spec's conditions for a clean pass to add the ready label. */
  private async mayApprove(
    key: PrKey,
    item: ReviewItem | null,
    running: RunningReviewPass,
  ): Promise<ApprovalStanding> {
    const review = item?.review;
    const grant = review?.grant;
    if (!item || !grant || review.status !== 'active' || review.queued) return 'no';
    const decided = [...(item.resolvedProductDecisions ?? []), ...(item.acceptedFindings ?? [])];
    if (decided.some(({ recordedAt }) => recordedAt >= running.startedAt)) return 'no';
    try {
      const pr = await this.readPullRequest(key, { kind: 'job-ended' });
      if (ineligibility(pr) || !hasReviewLabel(pr) || !sameRange(rangeOf(pr), running)) return 'no';
      const application = await this.readApplication(key);
      if (!application || application.removed || application.eventId !== grant.eventId) return 'no';
    } catch {
      return 'unknown';
    }
    if (grant.source === 'operator' || (await this.canWrite(key, grant.login))) return 'yes';
    return 'no-permission';
  }

  private async endJob(
    jobId: string,
    update: Partial<Pick<Job, 'status' | 'error' | 'result'>>,
  ): Promise<void> {
    await (await getJobStore())
      .updateJob(jobId, { ...update, finishedAt: this.at() })
      .catch((err) => logFailure(`job ${jobId} update`, err));
  }
}

function isLive(job: Job | null): boolean {
  return job?.status === 'running' && !job.abandoned;
}

function completedFrom(running: RunningReviewPass) {
  const { baseRef, baseSha, headSha, jobId, startedAt } = running;
  return { baseRef, baseSha, headSha, jobId, startedAt };
}

/** A pass that ends `held` is over: there is no parked dispatch to resume it. */
function finalVerdict(result: ReviewItemPassResult | undefined): ReviewApproval | undefined {
  const approval = result?.approval;
  return approval?.verdict === 'held' || approval?.verdict === 'deferred'
    ? { ...approval, verdict: 'reviewer_unavailable' }
    : approval;
}

function markServed(review: ReviewItemData, keys: string[]): void {
  review.servedRequestKeys = [...review.servedRequestKeys, ...keys].slice(-SERVED_REQUEST_KEYS_CAP);
}

function newReviewData(key: PrKey, pr: PullRequestState): ReviewItemData {
  return {
    ...key,
    prUrl: pr.htmlUrl,
    status: 'active',
    grant: null,
    queued: null,
    running: null,
    lastPass: null,
    lastSeenRange: null,
    servedRequestKeys: [],
    handledDeliveries: [],
  };
}

// ── Installed instance ───────────────────────────────────────────────────────

let installed: ReviewItemService | null = null;

/** Wired once by the server entrypoint; without it review requests do nothing. */
export function installReviewItemService(service: ReviewItemService | null): void {
  installed = service;
}

export function getReviewItemService(): ReviewItemService | null {
  return installed;
}
