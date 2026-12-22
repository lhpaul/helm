/**
 * The server-owned approval marker (#175). Every write to an approval record
 * and to its GitHub mirrors goes through this service.
 *
 * Record mutations take effect at once: the record is the gate. Mirror writes
 * (status, label, summary line) never go out from the operation that asked for
 * them: they run one at a time per PR and always write what the latest record
 * implies, so a late write cannot leave GitHub ahead of the record.
 */
import type { ReviewApproval } from '@helm/orchestrator';
import { READY_LABEL, type ReviewGitHubClient } from './github-review.js';
import {
  appendSuperseded,
  HANDLED_DELIVERIES_CAP,
  normalizePrKey,
  ReviewApprovalStore,
  approvalsDir,
  type ApprovalArtifact,
  type ApprovalRecord,
  type MirrorAttempt,
  type PrKey,
  type StatusTarget,
} from './review-approval-store.js';

export const REVIEW_SUMMARY_MARKER = '<!-- helm:review-loop-summary -->';
export const FOREIGN_LABEL_MARKER = '<!-- helm:foreign-ready-label -->';
export const DEFAULT_PASS_TIMEOUT_SEC = 3 * 60 * 60;
/** Bound on passes Helm queues by itself for its own unreviewed pushes. */
export const MAX_AUTO_REQUEUES = 2;

const PENDING_WRITE_ATTEMPTS = 3;
const PENDING_WRITE_BACKOFF_MS = 1_000;
const MIRROR_BACKOFF_BASE_MS = 60_000;
const MIRROR_BACKOFF_CAP_MS = 15 * 60_000;
const APPROVAL_LINE_PREFIX = '**Approval:**';

export type PassIdentity = {
  productSlug: string;
  externalId: string;
  artifact: ApprovalArtifact;
};

export type QueuePassInput = PassIdentity & {
  head: string;
  specialistId: string;
  dedupeKey: string;
  /** Set when a job was already accepted for the pass. */
  jobId?: string;
};

export type StartPassOutcome = 'started' | 'superseded' | 'status_write_failed';

export type CompletePassOutcome =
  | { kind: 'applied' | 'superseded' | 'deferred' | 'held' }
  /** Helm's own push left an unreviewed head: queue a pass for it. */
  | { kind: 'requeue'; head: string };

/**
 * `unreviewed`: Helm's own push left an approval behind; the new head needs a
 * pass. `unqueued`: a redelivery for a new head that still has none.
 */
export type SynchronizeOutcome =
  | 'own'
  | 'redelivery'
  | 'foreign'
  | 'stale'
  | 'unreviewed'
  | 'unqueued';

/** Reasons a pass is closed without a loop result. */
export type ClosePassReason = 'pass_timeout' | 'pass_interrupted' | 'reviewer_timeout';

export type ReviewApprovalServiceOptions = {
  dataRoot: string;
  github: ReviewGitHubClient;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const FAILURE_DESCRIPTIONS: Record<string, string> = {
  needs_fixes: 'Review found blocking findings',
  'escalated:max_cycles': 'Escalated: max review cycles reached (ADR-036)',
  'escalated:max_cycles_cumulative': 'Escalated: lifetime review budget exhausted (ADR-042)',
  'escalated:no_progress': 'Escalated: no progress (ADR-036)',
  'escalated:adjudication_conflict': 'Escalated: adjudication needs a human decision',
  'escalated:external_escalate': 'Escalated: external reviewer asked for a human',
  'escalated:external_repeated_skip': 'Escalated: external review skipped repeatedly',
  reviewer_unavailable: 'A reviewer was unavailable',
  reviewer_timeout: 'A reviewer timed out',
  missing_evidence: 'No review evidence for this head',
  pass_timeout: 'The review pass exceeded its timeout',
  pass_interrupted: 'The review pass was interrupted by a restart',
  pass_error: 'The review pass failed',
  head_unverified: 'The PR head could not be verified',
};

export function statusDescription(target: Pick<StatusTarget, 'state' | 'reason'>): string {
  if (target.state === 'success') return 'Helm review clean for this head';
  if (target.state === 'pending') return 'Helm review pending';
  return FAILURE_DESCRIPTIONS[target.reason ?? ''] ?? 'Helm review did not pass';
}

/** A pass may still move the record only while nobody else has pushed. */
export function isPassBound(record: ApprovalRecord): boolean {
  return (
    record.pass !== null &&
    record.pass.generation === record.generation &&
    record.pass.lifecycle === record.lifecycle &&
    !record.pass.unbound
  );
}

function newRecord(key: PrKey, identity: PassIdentity, head: string, at: string): ApprovalRecord {
  return {
    ...key,
    productSlug: identity.productSlug,
    externalId: identity.externalId,
    artifact: identity.artifact,
    headSha: head,
    lifecycle: 0,
    lifecycleStart: null,
    handledDeliveries: [],
    generation: 0,
    state: 'pending',
    reason: 'new_head',
    reviewedSha: null,
    pass: null,
    statusTarget: null,
    mirror: { dirty: false },
    superseded: [],
    foreignLabelComment: null,
    autoRequeues: 0,
    revision: 0,
    updatedAt: at,
  };
}

function pendingTarget(sha: string): StatusTarget {
  return { sha, state: 'pending', reason: null };
}

function failureReason(approval: ReviewApproval | undefined): string {
  if (!approval) return 'pass_error';
  if (approval.verdict === 'escalated') return `escalated:${approval.reason ?? 'unknown'}`;
  return approval.verdict === 'clean' ? 'missing_evidence' : approval.verdict;
}

/** The "Approval" line the record calls for, or `null` when there is none. */
function approvalLine(record: ApprovalRecord): string | null {
  if (record.generation === 0) return null;
  const sha = (record.reviewedSha ?? record.headSha).slice(0, 7);
  if (record.state === 'success') return `${APPROVAL_LINE_PREFIX} success at \`${sha}\``;
  if (record.state === 'failure') {
    const description = statusDescription({ state: 'failure', reason: record.reason });
    return `${APPROVAL_LINE_PREFIX} failure at \`${record.headSha.slice(0, 7)}\` — ${description}`;
  }
  // Only rewrites a line already posted, so it cannot keep claiming a result.
  return record.mirror.summary
    ? `${APPROVAL_LINE_PREFIX} pending at \`${record.headSha.slice(0, 7)}\``
    : null;
}

export function withApprovalLine(body: string | null, line: string): string {
  if (body === null) {
    return [REVIEW_SUMMARY_MARKER, '## Review Loop Summary', '', line].join('\n');
  }
  const lines = body.split('\n');
  const at = lines.findIndex((entry) => entry.startsWith(APPROVAL_LINE_PREFIX));
  if (at >= 0) {
    lines[at] = line;
    return lines.join('\n');
  }
  return `${body.trimEnd()}\n\n${line}`;
}

function sameStatus(
  written: ApprovalRecord['mirror']['status'],
  record: ApprovalRecord,
  target: StatusTarget,
): boolean {
  return (
    written !== undefined &&
    written.sha === target.sha &&
    written.state === target.state &&
    written.reason === target.reason &&
    written.generation === record.generation &&
    written.lifecycle === record.lifecycle
  );
}

export class ReviewApprovalService {
  readonly store: ReviewApprovalStore;
  readonly github: ReviewGitHubClient;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly mirrorQueues = new Map<string, Promise<unknown>>();

  constructor(options: ReviewApprovalServiceOptions) {
    this.store = new ReviewApprovalStore(approvalsDir(options.dataRoot));
    this.github = options.github;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  getApproval(pr: PrKey): Promise<ApprovalRecord | null> {
    return this.store.get(pr);
  }

  list(): Promise<ApprovalRecord[]> {
    return this.store.list();
  }

  /** Marks a mutated record: newer revision, and a reconcile owed. */
  private touched(record: ApprovalRecord): ApprovalRecord {
    record.revision += 1;
    record.updatedAt = this.at();
    record.mirror.dirty = true;
    return record;
  }

  // ── Pass lifecycle ─────────────────────────────────────────────────────────

  /** New generation, record `pending`, written before any GitHub call. */
  async queuePass(pr: PrKey, input: QueuePassInput): Promise<number> {
    const generation = await this.store.update(pr, (existing) => {
      const record = existing ?? newRecord(normalizePrKey(pr)!, input, input.head, this.at());
      const carried = record.pass?.ownPushes.filter((push) => !push.consumed) ?? [];
      const keepCarried = record.pass?.lifecycle === record.lifecycle && !record.pass.unbound;
      record.productSlug = input.productSlug;
      record.externalId = input.externalId;
      record.artifact = input.artifact;
      record.generation += 1;
      record.state = 'pending';
      record.reason = 'queued';
      record.headSha = input.head;
      record.reviewedSha = null;
      record.statusTarget = pendingTarget(input.head);
      record.pass = {
        generation: record.generation,
        queuedHead: input.head,
        queuedAt: this.at(),
        startedAt: null,
        deadlineAt: null,
        jobId: input.jobId ?? null,
        specialistId: input.specialistId,
        dedupeKey: input.dedupeKey,
        lifecycle: record.lifecycle,
        unbound: false,
        // A delayed own-push webhook must still be recognised as Helm's.
        ownPushes: keepCarried ? carried : [],
        closed: false,
      };
      return { record: this.touched(record), value: record.generation };
    });
    this.scheduleReconcile(pr);
    return generation;
  }

  /** Writes `pending` for the pass's head; the pass does not start without it. */
  async startPass(
    pr: PrKey,
    generation: number,
    input: { jobId: string; timeoutSec: number },
  ): Promise<StartPassOutcome> {
    const record = await this.store.get(pr);
    if (
      !record ||
      record.generation !== generation ||
      !isPassBound(record) ||
      record.pass!.closed
    ) {
      return 'superseded';
    }
    if (!(await this.ensurePending(pr, generation))) return 'status_write_failed';

    const started = await this.store.update(pr, (current) => {
      if (!current || current.generation !== generation || !isPassBound(current)) {
        return { record: null, value: false };
      }
      const now = this.now();
      current.pass!.jobId = input.jobId;
      current.pass!.startedAt = new Date(now).toISOString();
      current.pass!.deadlineAt = new Date(now + input.timeoutSec * 1000).toISOString();
      current.reason = 'running';
      return { record: this.touched(current), value: true };
    });
    this.scheduleReconcile(pr);
    return started ? 'started' : 'superseded';
  }

  /**
   * Writes `helm/review` `pending` on the record's head, with retries. True when
   * written, or when the pass no longer owns the record.
   */
  async ensurePending(pr: PrKey, generation: number): Promise<boolean> {
    return this.onMirrorQueue(pr, async () => {
      for (let attempt = 1; attempt <= PENDING_WRITE_ATTEMPTS; attempt += 1) {
        const record = await this.store.get(pr);
        if (!record || record.generation !== generation) return true;
        const target = pendingTarget(record.headSha);
        try {
          await this.github.setCommitStatus({
            owner: record.owner,
            repo: record.repo,
            sha: target.sha,
            state: target.state,
            description: statusDescription(target),
          });
          await this.saveMirror(pr, (mirror) => {
            mirror.status = {
              ...target,
              generation: record.generation,
              lifecycle: record.lifecycle,
              ok: true,
              attempts: attempt,
              nextAttemptAt: null,
            };
          });
          return true;
        } catch (err) {
          logFailure('pending status write', err);
          if (attempt < PENDING_WRITE_ATTEMPTS) {
            await this.sleep(PENDING_WRITE_BACKOFF_MS * attempt);
          }
        }
      }
      return false;
    });
  }

  /**
   * The loop is about to review `sha`. `held` means the pending marker could not
   * be written. A pass that no longer owns the record proceeds without writing:
   * its result will be superseded.
   */
  async onReviewHead(pr: PrKey, generation: number, sha: string): Promise<'proceed' | 'held'> {
    const bound = await this.store.update(pr, (record) => {
      if (
        !record ||
        record.generation !== generation ||
        !isPassBound(record) ||
        record.pass!.closed
      ) {
        return { record: null, value: false };
      }
      const pass = record.pass!;
      if (sha !== pass.queuedHead && !pass.ownPushes.some((push) => push.sha === sha)) {
        pass.unbound = true;
        return { record: this.touched(record), value: false };
      }
      record.headSha = sha;
      record.state = 'pending';
      record.statusTarget = pendingTarget(sha);
      return { record: this.touched(record), value: true };
    });
    if (!bound) return 'proceed';
    const written = await this.ensurePending(pr, generation);
    this.scheduleReconcile(pr);
    return written ? 'proceed' : 'held';
  }

  /**
   * Records a push the pass is about to make. `false` when the pass no longer
   * owns the record (superseded, closed or unbound) or the push does not extend
   * the head it knows: the caller must not push then.
   */
  async onBeforeOwnPush(
    pr: PrKey,
    generation: number,
    sha: string,
    before: string,
  ): Promise<boolean> {
    const recorded = await this.store.update(pr, (record) => {
      if (
        !record ||
        record.generation !== generation ||
        !isPassBound(record) ||
        record.pass!.closed
      ) {
        return { record: null, value: false };
      }
      const pushes = record.pass!.ownPushes;
      // The push must extend the head Helm knows, or its own previous push.
      if (before !== record.headSha && before !== pushes.at(-1)?.sha) {
        return { record: null, value: false };
      }
      pushes.push({ before, sha, consumed: false });
      return { record: this.touched(record), value: true };
    });
    this.scheduleReconcile(pr);
    return recorded;
  }

  async completePass(
    pr: PrKey,
    generation: number,
    approval: ReviewApproval | undefined,
  ): Promise<CompletePassOutcome> {
    const resultName = approval?.verdict ?? 'pass_error';
    const before = await this.store.get(pr);
    if (!before) return { kind: 'superseded' };

    let head: string | null = null;
    const current = before.generation === generation && isPassBound(before) && !before.pass!.closed;
    if (current && (resultName === 'deferred' || resultName === 'held')) {
      return { kind: resultName };
    }
    if (current) {
      try {
        head = await this.github.getPullRequestHead(before.owner, before.repo, before.prNumber);
      } catch (err) {
        logFailure('live head read', err);
      }
    }

    const outcome = await this.store.update<CompletePassOutcome>(pr, (record) => {
      if (!record) return { record: null, value: { kind: 'superseded' } };
      const supersede = (): { record: ApprovalRecord; value: CompletePassOutcome } => {
        appendSuperseded(record, {
          generation,
          result: resultName,
          reviewedSha: approval?.reviewedSha ?? null,
          at: this.at(),
        });
        if (record.pass?.generation === generation) record.pass.closed = true;
        record.updatedAt = this.at();
        return { record, value: { kind: 'superseded' } };
      };
      if (record.generation !== generation || !isPassBound(record) || record.pass!.closed) {
        return supersede();
      }
      const pass = record.pass!;
      const reviewed = approval?.reviewedSha ?? null;

      if (head === null) {
        pass.closed = true;
        record.state = 'failure';
        record.reason = 'head_unverified';
        record.reviewedSha = reviewed;
        record.statusTarget = null;
        return { record: this.touched(record), value: { kind: 'applied' } };
      }

      // Helm's own push whose webhook has not arrived yet.
      if (head !== record.headSha && pass.ownPushes.some((push) => push.sha === head)) {
        record.headSha = head;
      }
      if (head !== record.headSha) return supersede();
      const passHeads = [pass.queuedHead, ...pass.ownPushes.map((push) => push.sha)];
      if (reviewed && reviewed !== head && !passHeads.includes(reviewed)) return supersede();

      pass.closed = true;
      if (approval?.verdict === 'clean' && reviewed === head) {
        record.state = 'success';
        record.reason = null;
        record.reviewedSha = head;
        record.autoRequeues = 0;
        record.statusTarget = { sha: head, state: 'success', reason: null };
        return { record: this.touched(record), value: { kind: 'applied' } };
      }

      const reason = failureReason(approval);
      const unreviewedOwnPush =
        reviewed !== head && pass.ownPushes.some((push) => push.sha === head);
      if (
        reason === 'missing_evidence' &&
        unreviewedOwnPush &&
        record.autoRequeues < MAX_AUTO_REQUEUES
      ) {
        record.autoRequeues += 1;
        record.state = 'pending';
        record.reason = 'unreviewed_own_push';
        record.statusTarget = pendingTarget(head);
        return { record: this.touched(record), value: { kind: 'requeue', head } };
      }
      record.state = 'failure';
      record.reason = reason;
      record.reviewedSha = reviewed;
      record.statusTarget = { sha: head, state: 'failure', reason };
      return { record: this.touched(record), value: { kind: 'applied' } };
    });
    this.scheduleReconcile(pr);
    return outcome;
  }

  /** Abandonment, restart or an expired external wait take the result slot. */
  async closePass(pr: PrKey, generation: number, reason: ClosePassReason): Promise<void> {
    await this.store.update(pr, (record) => {
      if (
        !record ||
        record.generation !== generation ||
        record.pass?.generation !== generation ||
        record.pass.closed
      ) {
        return { record: null, value: undefined };
      }
      const bound = isPassBound(record);
      record.pass.closed = true;
      // A newer head already made the record pending; keep it that way.
      if (bound) {
        record.state = 'failure';
        record.reason = reason;
        record.reviewedSha = null;
        record.statusTarget = { sha: record.headSha, state: 'failure', reason };
      }
      return { record: this.touched(record), value: undefined };
    });
    this.scheduleReconcile(pr);
  }

  // ── Review items (#174) ────────────────────────────────────────────────────

  /**
   * Takes back a review item's approval: its request was withdrawn, or nothing
   * can confirm it any more. Leaves a record that approves nothing alone, so a
   * pass that is still running keeps its place.
   */
  async revokeApproval(pr: PrKey, reason: string): Promise<void> {
    await this.takeBack(pr, reason, (record) => record.state === 'success');
  }

  /**
   * Starts a review item's record over: the PR's range changed, or its queued
   * pass was dropped. Whatever pass owned the record is superseded.
   */
  async resetApproval(pr: PrKey, input: { reason: string; head?: string }): Promise<void> {
    await this.takeBack(pr, input.reason, () => true, input.head);
  }

  private async takeBack(
    pr: PrKey,
    reason: string,
    applies: (record: ApprovalRecord) => boolean,
    head?: string,
  ): Promise<void> {
    const changed = await this.store.update(pr, (record) => {
      // Other artifacts have their own head tracking (`onSynchronize`).
      if (!record || record.artifact !== 'review' || !applies(record)) {
        return { record: null, value: false };
      }
      record.lifecycle += 1;
      record.lifecycleStart = null;
      record.state = 'pending';
      record.reason = reason;
      record.headSha = head ?? record.headSha;
      record.reviewedSha = null;
      record.statusTarget = pendingTarget(record.headSha);
      if (record.pass) record.pass.closed = true;
      return { record: this.touched(record), value: true };
    });
    if (changed) this.scheduleReconcile(pr);
  }

  // ── Webhooks ───────────────────────────────────────────────────────────────

  async onSynchronize(
    pr: PrKey,
    input: PassIdentity & { before: string; after: string; deliveryId?: string },
  ): Promise<SynchronizeOutcome> {
    const { before, after, deliveryId } = input;
    // Deliveries can arrive out of order. An unreadable head invalidates anyway.
    const live = await this.github
      .getPullRequestHead(pr.owner, pr.repo, pr.prNumber)
      .catch((err) => {
        logFailure('head read for a push', err);
        return null;
      });
    const outcome = await this.store.update<SynchronizeOutcome>(pr, (existing) => {
      const record = existing ?? newRecord(normalizePrKey(pr)!, input, before, this.at());
      const redelivered =
        (deliveryId !== undefined && record.handledDeliveries.includes(deliveryId)) ||
        (existing !== null &&
          after === record.headSha &&
          record.lifecycleStart?.before === before &&
          record.lifecycleStart.after === after);
      if (redelivered) {
        // The first attempt may have failed to queue this head (503): while it
        // has no pass, the redelivery schedules one.
        const pass = record.pass;
        const queued = pass !== null && !pass.closed && pass.lifecycle === record.lifecycle;
        if (record.state !== 'pending' || record.headSha !== after || queued) {
          return { record: null, value: 'redelivery' };
        }
        return {
          record: null,
          value: record.reason === 'missing_evidence' ? 'unreviewed' : 'unqueued',
        };
      }
      if (deliveryId !== undefined) {
        record.handledDeliveries = [...record.handledDeliveries, deliveryId].slice(
          -HANDLED_DELIVERIES_CAP,
        );
      }

      const pass = record.pass;
      const bound = pass !== null && pass.lifecycle === record.lifecycle && pass.unbound === false;
      const own = bound
        ? pass.ownPushes.find(
            (push) => !push.consumed && push.before === before && push.sha === after,
          )
        : undefined;
      if (own) {
        own.consumed = true;
        if (record.headSha !== before) {
          record.updatedAt = this.at();
          return { record, value: 'own' };
        }
        record.headSha = after;
        // The pass may have ended before the API showed this push: its verdict
        // was then written for the head it left behind.
        const noEvidence =
          record.state === 'failure' &&
          record.reason === 'missing_evidence' &&
          record.autoRequeues < MAX_AUTO_REQUEUES;
        const unreviewed =
          record.reviewedSha !== after && (record.state === 'success' || noEvidence);
        if (unreviewed) {
          if (noEvidence) record.autoRequeues += 1;
          record.state = 'pending';
          record.reason = 'missing_evidence';
          record.reviewedSha = null;
        }
        if (record.state === 'pending') record.statusTarget = pendingTarget(after);
        else if (record.statusTarget) record.statusTarget = { ...record.statusTarget, sha: after };
        return { record: this.touched(record), value: unreviewed ? 'unreviewed' : 'own' };
      }

      // A head matching neither side means a later push replaced this one.
      // `before` is not proof: the API may still lag behind this delivery.
      const stale = live !== null && live !== after && live !== before;
      if (stale && existing && record.headSha === live) {
        record.updatedAt = this.at();
        return { record, value: 'stale' };
      }
      const head = stale ? live : after;
      record.lifecycle += 1;
      record.lifecycleStart = { before, after };
      record.headSha = head;
      record.state = 'pending';
      record.reason = 'new_head';
      record.reviewedSha = null;
      record.autoRequeues = 0;
      record.statusTarget = pendingTarget(head);
      return { record: this.touched(record), value: stale ? 'stale' : 'foreign' };
    });
    this.scheduleReconcile(pr);
    return outcome;
  }

  /** A `ready-for-human-review` label appeared on a PR Helm handles (D2). */
  async onReadyLabeled(pr: PrKey, senderLogin: string | null): Promise<void> {
    const key = normalizePrKey(pr);
    if (!key) return;
    const helm = (await this.github.helmLogin()).toLowerCase();
    const foreign = senderLogin?.toLowerCase() !== helm;
    let commentId: number | null = null;
    const forget = async () => {
      await this.store.update(key, (record) => {
        if (!record) return { record: null, value: undefined };
        // What GitHub shows is no longer what was last written.
        delete record.mirror.label;
        if (commentId !== null) record.foreignLabelComment = commentId;
        return { record: this.touched(record), value: undefined };
      });
      this.scheduleReconcile(key);
    };
    try {
      await this.onMirrorQueue(key, async () => {
        if (!foreign) return;
        await this.github.removeLabel(key.owner, key.repo, key.prNumber, READY_LABEL);
        commentId = await this.github.upsertMarkerComment({
          ...key,
          marker: FOREIGN_LABEL_MARKER,
          render: () =>
            [
              FOREIGN_LABEL_MARKER,
              `Only Helm applies \`${READY_LABEL}\`. A label added by another account was removed.`,
            ].join('\n'),
        });
      });
    } finally {
      // Also after a failure: the sweep then retries the removal.
      await forget();
    }
  }

  // ── Mirrors ────────────────────────────────────────────────────────────────

  private onMirrorQueue<T>(pr: PrKey, task: () => Promise<T>): Promise<T> {
    const id = `${pr.owner}/${pr.repo}#${pr.prNumber}`.toLowerCase();
    const run = (this.mirrorQueues.get(id) ?? Promise.resolve()).then(task, task);
    const tail = run.catch(() => undefined);
    this.mirrorQueues.set(id, tail);
    void tail.then(() => {
      if (this.mirrorQueues.get(id) === tail) this.mirrorQueues.delete(id);
    });
    return run;
  }

  private scheduleReconcile(pr: PrKey): void {
    void this.reconcileMirrors(pr).catch((err) => logFailure('mirror reconcile', err));
  }

  /** Resolves once every queued mirror write has run. */
  async whenIdle(): Promise<void> {
    while (this.mirrorQueues.size > 0) await Promise.all([...this.mirrorQueues.values()]);
  }

  private async saveMirror(
    pr: PrKey,
    edit: (mirror: ApprovalRecord['mirror']) => void,
  ): Promise<void> {
    await this.store.update(pr, (record) => {
      if (!record) return { record: null, value: undefined };
      edit(record.mirror);
      return { record, value: undefined };
    });
  }

  private attempt(previous: MirrorAttempt | undefined, ok: boolean): MirrorAttempt {
    if (ok) return { ok: true, attempts: 0, nextAttemptAt: null };
    const attempts = (previous && !previous.ok ? previous.attempts : 0) + 1;
    const delay = Math.min(MIRROR_BACKOFF_BASE_MS * 2 ** (attempts - 1), MIRROR_BACKOFF_CAP_MS);
    return { ok: false, attempts, nextAttemptAt: new Date(this.now() + delay).toISOString() };
  }

  private backingOff(previous: MirrorAttempt | undefined): boolean {
    return (
      previous !== undefined &&
      !previous.ok &&
      previous.nextAttemptAt !== null &&
      Date.parse(previous.nextAttemptAt) > this.now()
    );
  }

  /**
   * A success write takes time, and a newer request or push may have taken the
   * record meanwhile. Nothing more may then be published as approved.
   */
  private async stillApproved(snapshot: ApprovalRecord): Promise<boolean> {
    const latest = await this.store.get(snapshot);
    return (
      latest !== null &&
      latest.state === 'success' &&
      latest.generation === snapshot.generation &&
      latest.lifecycle === snapshot.lifecycle &&
      latest.reviewedSha === latest.headSha
    );
  }

  /** Writes the status, label and summary line the latest record implies. */
  async reconcileMirrors(pr: PrKey): Promise<void> {
    await this.onMirrorQueue(pr, async () => {
      const record = await this.store.get(pr);
      if (!record) return;
      const { owner, repo, prNumber, generation, lifecycle } = record;
      let clean = true;

      const target = record.statusTarget;
      let statusWritten = target !== null;
      if (target) {
        const written = record.mirror.status;
        const same = sameStatus(written, record, target);
        if (!same || !written!.ok) {
          statusWritten = false;
          if (!(same && this.backingOff(written))) {
            try {
              await this.github.setCommitStatus({
                owner,
                repo,
                sha: target.sha,
                state: target.state,
                description: statusDescription(target),
              });
              statusWritten = true;
            } catch (err) {
              logFailure('status write', err);
            }
            const result = this.attempt(same ? written : undefined, statusWritten);
            await this.saveMirror(pr, (mirror) => {
              mirror.status = { ...target, generation, lifecycle, ...result };
            });
          }
          clean = clean && statusWritten;
        }
      }

      const wanted = record.state === 'success' && record.reviewedSha === record.headSha;
      const label = record.mirror.label;
      const stale = wanted
        ? !label || !label.ok || !label.applied
        : !label ||
          !label.ok ||
          label.applied ||
          label.generation !== generation ||
          label.lifecycle !== lifecycle;
      if (stale) {
        // The label follows a `success` status, never precedes it.
        if (
          (wanted && !(statusWritten && (await this.stillApproved(record)))) ||
          (label?.applied === wanted && this.backingOff(label))
        ) {
          clean = false;
        } else {
          let ok = true;
          try {
            if (wanted) await this.github.addLabel(owner, repo, prNumber, READY_LABEL);
            else await this.github.removeLabel(owner, repo, prNumber, READY_LABEL);
          } catch (err) {
            ok = false;
            clean = false;
            logFailure('label write', err);
          }
          const result = this.attempt(label?.applied === wanted ? label : undefined, ok);
          await this.saveMirror(pr, (mirror) => {
            mirror.label = { applied: wanted, generation, lifecycle, ...result };
          });
        }
      }

      const line = approvalLine(record);
      const summary = record.mirror.summary;
      if (line !== null && (summary?.line !== line || !summary.ok)) {
        if (
          (wanted && !(await this.stillApproved(record))) ||
          (summary?.line === line && this.backingOff(summary))
        ) {
          clean = false;
        } else {
          let ok = true;
          try {
            await this.github.upsertMarkerComment({
              owner,
              repo,
              prNumber,
              marker: REVIEW_SUMMARY_MARKER,
              render: (body) => withApprovalLine(body, line),
            });
          } catch (err) {
            ok = false;
            clean = false;
            logFailure('approval line write', err);
          }
          const result = this.attempt(summary?.line === line ? summary : undefined, ok);
          await this.saveMirror(pr, (mirror) => {
            mirror.summary = { line, ...result };
          });
        }
      }

      if (!clean) return;
      await this.store.update(pr, (latest) => {
        if (!latest || latest.revision !== record.revision) {
          return { record: null, value: undefined };
        }
        latest.mirror.dirty = false;
        return { record: latest, value: undefined };
      });
    });
  }

  /** Reconciles every record that owes a mirror write. */
  async reconcileDirty(): Promise<void> {
    for (const record of await this.store.list()) {
      if (!record.mirror.dirty) continue;
      await this.reconcileMirrors(record).catch((err) => logFailure('mirror sweep', err));
    }
  }
}

function logFailure(scope: string, err: unknown): void {
  console.error(
    `[review-approval] ${scope} failed: ${err instanceof Error ? err.message : String(err)}`,
  );
}

// ── Installed instance ───────────────────────────────────────────────────────

let installed: ReviewApprovalService | null = null;

/**
 * Wired once by the server entrypoint. Without it the scheduler and the
 * webhooks behave as before #175 and nothing is ever marked approved.
 */
export function installReviewApprovalService(service: ReviewApprovalService | null): void {
  installed = service;
}

export function getReviewApprovalService(): ReviewApprovalService | null {
  return installed;
}
