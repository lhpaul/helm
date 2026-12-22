import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ReviewLoopLane,
  ReviewLoopLedgerEntry,
  ReviewLoopLedgerUpdate,
} from '@helm/orchestrator';
import { readJson, writeJsonAtomic } from '@helm/storage';
import { INITIAL_STAGE, validateTransition } from '@helm/workflow';
import type { WorkflowStage } from '@helm/workflow';
import {
  ItemAlreadyExistsError,
  ItemNotFoundError,
  ReviewItemNotAllowedError,
  StageMismatchError,
} from './errors.js';
import { EXTERNAL_ID_REGEX, isReviewItem } from './types.js';
import type {
  AcceptedFinding,
  ItemState,
  ResolvedProductDecision,
  ReviewItem,
  ReviewItemData,
  WorkflowEvent,
} from './types.js';

/** Lowest of two optional counters — undefined only when both are absent. */
function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/** Product slugs are path segments: same shape the product schema enforces. */
export const PRODUCT_SLUG_REGEX = /^[a-z0-9-]+$/;

/**
 * File-based persistence for item workflow state, scoped to one product.
 * Each item is stored as data/items/{productSlug}/{externalId}.json using
 * atomic writes, so two products sharing a data root never collide on
 * externalId (ADR-004). Legacy flat files are moved by migrateLegacyItems.
 */
export class ItemStore {
  private readonly itemLocks = new Map<string, Promise<unknown>>();
  private readonly itemsDir: string;

  constructor(
    itemsRoot: string,
    private readonly productSlug: string,
  ) {
    if (!PRODUCT_SLUG_REGEX.test(productSlug)) {
      throw new Error(`Invalid productSlug: "${productSlug}". Must match [a-z0-9-]+`);
    }
    this.itemsDir = join(itemsRoot, productSlug);
  }

  /**
   * Rejects externalIds that could escape itemsDir via path traversal or
   * produce dotfiles that list() would silently skip.
   * Allows typical tracker formats: MOM-142, HLM-7, issue_3, feature.v2
   * Blocks: slashes, backslashes, spaces, leading dots, and other specials.
   */
  private assertSafeExternalId(externalId: string): void {
    // EXTERNAL_ID_REGEX is the single source of truth (defined in types.ts).
    // This check is defense-in-depth — route handlers validate first.
    if (!EXTERNAL_ID_REGEX.test(externalId)) {
      throw new Error(
        `Invalid externalId: "${externalId}". Must match [A-Za-z0-9._-]+ and must not start with "."`,
      );
    }
  }

  private itemPath(externalId: string): string {
    this.assertSafeExternalId(externalId);
    return join(this.itemsDir, `${externalId}.json`);
  }

  /** Returns the item's current state, or null if the item does not exist. */
  async get(externalId: string): Promise<ItemState | null> {
    return readJson<ItemState>(this.itemPath(externalId));
  }

  /**
   * Creates a new item at INITIAL_STAGE ('discovery') with a creation event.
   * Throws ItemAlreadyExistsError if an item with this externalId already exists.
   *
   * Uses writeFile with flag 'wx' (exclusive create) for atomic check-and-create:
   * the OS rejects the write with EEXIST if the file already exists, eliminating
   * the read-then-write race of a readJson+writeJsonAtomic sequence.
   */
  async create(input: {
    externalId: string;
    productSlug: string;
    triggeredBy: string;
  }): Promise<ItemState> {
    if (input.productSlug !== this.productSlug) {
      throw new Error(
        `ItemStore for "${this.productSlug}" cannot create an item for "${input.productSlug}"`,
      );
    }
    const now = new Date().toISOString();
    const creationEvent: WorkflowEvent = {
      fromStage: null,
      toStage: INITIAL_STAGE,
      triggeredBy: input.triggeredBy,
      at: now,
    };

    const state: ItemState = {
      externalId: input.externalId,
      productSlug: input.productSlug,
      currentStage: INITIAL_STAGE,
      history: [creationEvent],
      createdAt: now,
      updatedAt: now,
    };

    await this.writeNew(state);
    return state;
  }

  /**
   * Creates a review item (ADR-048) in `code-review`, where it stays. Writes the
   * file directly: it has no tracker issue, so it never goes through `createItem`.
   * Throws ItemAlreadyExistsError like {@link create}.
   */
  async createReviewItem(input: {
    externalId: string;
    triggeredBy: 'webhook:review-label' | 'api:reviews';
    review: ReviewItemData;
  }): Promise<ReviewItem> {
    const now = new Date().toISOString();
    const state: ReviewItem = {
      externalId: input.externalId,
      productSlug: this.productSlug,
      kind: 'review',
      currentStage: 'code-review',
      history: [
        { fromStage: null, toStage: 'code-review', triggeredBy: input.triggeredBy, at: now },
      ],
      review: structuredClone(input.review),
      createdAt: now,
      updatedAt: now,
    };
    await this.writeNew(state);
    return state;
  }

  /** Replaces a review item's `review` block, leaving decisions and accepts alone. */
  async saveReview(externalId: string, review: ReviewItemData): Promise<ReviewItem> {
    return this.withItemLock(externalId, async () => {
      const current = await readJson<ItemState>(this.itemPath(externalId));
      if (current === null || !isReviewItem(current)) throw new ItemNotFoundError(externalId);
      const updated: ReviewItem = {
        ...current,
        review: structuredClone(review),
        updatedAt: new Date().toISOString(),
      };
      await writeJsonAtomic(this.itemPath(externalId), updated);
      return updated;
    });
  }

  private async writeNew(state: ItemState): Promise<void> {
    const filePath = this.itemPath(state.externalId);
    await mkdir(this.itemsDir, { recursive: true });
    try {
      await writeFile(filePath, JSON.stringify(state, null, 2), { encoding: 'utf-8', flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new ItemAlreadyExistsError(state.externalId);
      }
      throw err;
    }
  }

  /**
   * Advances an item to a new workflow stage.
   *
   * Concurrent writers for the same externalId are serialized via withItemLock
   * (same queue as transitionIfCurrentStage / upsertResolvedProductDecision).
   *
   * Throws ItemNotFoundError if the item does not exist.
   * Throws WorkflowTransitionError if the transition is not permitted.
   */
  async transition(input: {
    externalId: string;
    toStage: WorkflowStage;
    triggeredBy: string;
    note?: string;
  }): Promise<ItemState> {
    return this.withItemLock(input.externalId, async () => {
      const current = await readJson<ItemState>(this.itemPath(input.externalId));
      if (current === null) {
        throw new ItemNotFoundError(input.externalId);
      }
      if (isReviewItem(current)) throw new ReviewItemNotAllowedError(input.externalId);

      // Throws WorkflowTransitionError if the transition is not in VALID_TRANSITIONS.
      // The file is NOT written until after this check — invalid transitions are a no-op.
      validateTransition(current.currentStage, input.toStage);

      return this.applyTransition(current, input);
    });
  }

  /**
   * Advances an item only if its persisted current stage still matches the
   * caller's expected predecessor. When `idempotencyKey` is set, it is stored
   * on the history event and matched by exact equality on replay, so replaying
   * the same external event is a durable no-op even after process restart.
   *
   * Concurrency: the per-item lock serializes read/check/write only within a
   * single Node process. Multi-instance deployments are out of scope for v0
   * (self-hosted single-user); durable safety still comes from the persisted
   * stage + exact history `idempotencyKey` once one writer wins.
   */
  async transitionIfCurrentStage(input: {
    externalId: string;
    fromStage: WorkflowStage;
    toStage: WorkflowStage;
    triggeredBy: string;
    note?: string;
    idempotencyKey?: string;
  }): Promise<{ state: ItemState; applied: boolean }> {
    return this.withItemLock(input.externalId, async () => {
      const current = await readJson<ItemState>(this.itemPath(input.externalId));
      if (current === null) {
        throw new ItemNotFoundError(input.externalId);
      }
      if (isReviewItem(current)) throw new ReviewItemNotAllowedError(input.externalId);

      const idempotencyKey = input.idempotencyKey;
      if (
        idempotencyKey &&
        current.history.some((event) => event.idempotencyKey === idempotencyKey)
      ) {
        return { state: current, applied: false };
      }

      if (current.currentStage !== input.fromStage) {
        throw new StageMismatchError(input.externalId, input.fromStage, current.currentStage);
      }

      validateTransition(current.currentStage, input.toStage);
      return { state: await this.applyTransition(current, input), applied: true };
    });
  }

  /**
   * Applies a workflow transition WITHOUT the validateTransition guard.
   *
   * This deliberately bypasses the state machine's VALID_TRANSITIONS map and is
   * reserved for explicit operator escape valves — specifically rolling a failed
   * implementer dispatch back from 'in-development' to 'plan-ready' (see ADR-029).
   * It is NOT part of the happy-path workflow: normal/forward edges MUST use
   * transition(), which keeps the state-machine guard intact. Callers of this
   * method are security-sensitive and should be enforced by their own allow-list
   * (the rollback route pins the pair via strict Zod literals).
   *
   * Asserts the item's current stage matches `fromStage` to guard against races
   * (the item moved since the operator read its state). The file is NOT written
   * unless the guard passes.
   *
   * Throws ItemNotFoundError if the item does not exist.
   * Throws StageMismatchError if the current stage does not match `fromStage`.
   */
  async forceTransition(input: {
    externalId: string;
    fromStage: WorkflowStage;
    toStage: WorkflowStage;
    triggeredBy: string;
    note?: string;
  }): Promise<ItemState> {
    return this.withItemLock(input.externalId, async () => {
      const current = await readJson<ItemState>(this.itemPath(input.externalId));
      if (current === null) {
        throw new ItemNotFoundError(input.externalId);
      }
      if (isReviewItem(current)) throw new ReviewItemNotAllowedError(input.externalId);

      if (current.currentStage !== input.fromStage) {
        throw new StageMismatchError(input.externalId, input.fromStage, current.currentStage);
      }

      return this.applyTransition(current, input);
    });
  }

  async upsertResolvedProductDecision(input: {
    externalId: string;
    decision: Omit<ResolvedProductDecision, 'recordedAt'> & { recordedAt?: string };
    triggeredBy: string;
  }): Promise<{ state: ItemState; inserted: boolean }> {
    return this.withItemLock(input.externalId, async () => {
      const current = await readJson<ItemState>(this.itemPath(input.externalId));
      if (current === null) {
        throw new ItemNotFoundError(input.externalId);
      }

      const existing = current.resolvedProductDecisions ?? [];
      if (existing.some((decision) => decision.fingerprint === input.decision.fingerprint)) {
        return { state: structuredClone(current), inserted: false };
      }

      const now = new Date().toISOString();
      const decision: ResolvedProductDecision = {
        ...input.decision,
        recordedAt: input.decision.recordedAt ?? now,
      };
      const auditEvent: WorkflowEvent = {
        fromStage: current.currentStage,
        toStage: current.currentStage,
        triggeredBy: input.triggeredBy,
        at: now,
        note: `resolved_product_decision:${decision.fingerprint}: chose ${decision.chosenOption}`,
        idempotencyKey: `resolved-product-decision:${decision.fingerprint}`,
      };
      const updated: ItemState = {
        ...current,
        resolvedProductDecisions: [...existing, decision],
        history: [...current.history, auditEvent],
        updatedAt: now,
      };

      await writeJsonAtomic(this.itemPath(current.externalId), updated);
      return { state: structuredClone(updated), inserted: true };
    });
  }

  /**
   * Records a finding a maintainer accepted on this item (ADR-043 §4).
   *
   * Mirrors {@link upsertResolvedProductDecision}: same item lock, idempotent by
   * fingerprint so a webhook redelivery does not double-record, and an audit
   * event on the item's history. Unlike a product decision it settles no
   * conflict — it dismisses one finding, so the caller is responsible for the
   * severity ceiling before it gets here.
   *
   * Throws ItemNotFoundError if the item does not exist.
   */
  async upsertAcceptedFinding(input: {
    externalId: string;
    finding: Omit<AcceptedFinding, 'recordedAt'> & { recordedAt?: string };
    triggeredBy: string;
  }): Promise<{ state: ItemState; inserted: boolean }> {
    return this.withItemLock(input.externalId, async () => {
      const current = await readJson<ItemState>(this.itemPath(input.externalId));
      if (current === null) {
        throw new ItemNotFoundError(input.externalId);
      }

      const existing = current.acceptedFindings ?? [];
      if (existing.some((entry) => entry.fingerprint === input.finding.fingerprint)) {
        return { state: structuredClone(current), inserted: false };
      }

      const now = new Date().toISOString();
      const finding: AcceptedFinding = {
        ...input.finding,
        recordedAt: input.finding.recordedAt ?? now,
      };
      const auditEvent: WorkflowEvent = {
        fromStage: current.currentStage,
        toStage: current.currentStage,
        triggeredBy: input.triggeredBy,
        at: now,
        note: `accepted_finding:${finding.fingerprint}: ${finding.severity} accepted by ${finding.source.authorLogin}`,
        idempotencyKey: `accepted-finding:${finding.fingerprint}`,
      };
      const updated: ItemState = {
        ...current,
        acceptedFindings: [...existing, finding],
        history: [...current.history, auditEvent],
        updatedAt: now,
      };

      await writeJsonAtomic(this.itemPath(current.externalId), updated);
      return { state: structuredClone(updated), inserted: true };
    });
  }

  /**
   * Records one review-loop lane's cross-dispatch counters (ADR-042).
   *
   * `cyclesTotal` is clamped monotonically and `bestBlockerCount` to its lowest
   * seen value: a stale or concurrent writer must never hand budget back, which
   * is the reset this ledger exists to prevent. `noProgressStreak` is
   * last-writer-wins because a legitimate reset to 0 (real progress) has to be
   * able to lower it.
   *
   * Escalations append a history event; ordinary cycle ticks do not, so a long
   * loop does not bloat the item's history.
   *
   * Throws ItemNotFoundError if the item does not exist.
   */
  async updateReviewLoopLedger(input: {
    externalId: string;
    lane: ReviewLoopLane;
    update: ReviewLoopLedgerUpdate;
    triggeredBy: string;
  }): Promise<ItemState> {
    return this.withItemLock(input.externalId, async () => {
      const current = await readJson<ItemState>(this.itemPath(input.externalId));
      if (current === null) {
        throw new ItemNotFoundError(input.externalId);
      }

      const existing = current.reviewLoopLedger?.[input.lane];
      const now = new Date().toISOString();
      const bestBlockerCount = minDefined(
        existing?.bestBlockerCount,
        input.update.bestBlockerCount,
      );
      const entry: ReviewLoopLedgerEntry = {
        ...existing,
        cyclesTotal: Math.max(existing?.cyclesTotal ?? 0, input.update.cyclesTotal),
        noProgressStreak: input.update.noProgressStreak,
        ...(bestBlockerCount !== undefined ? { bestBlockerCount } : {}),
        ...(input.update.escalatedAt !== undefined
          ? {
              escalatedAt: input.update.escalatedAt,
              ...(input.update.escalationReason !== undefined
                ? { escalationReason: input.update.escalationReason }
                : {}),
            }
          : {}),
        updatedAt: now,
      };

      // An item that stays blocked re-escalates on every re-dispatch. Key the
      // event on the budget state that produced it so a retry or duplicate
      // webhook at the same state is a no-op, while a later escalation after
      // more cycles is still recorded.
      const reason = input.update.escalationReason ?? 'stop_rule';
      const idempotencyKey = `review-loop-escalation:${input.lane}:${reason}:${entry.cyclesTotal}`;
      const alreadyRecorded = current.history.some(
        (event) => event.idempotencyKey === idempotencyKey,
      );
      const history =
        input.update.escalatedAt && !alreadyRecorded
          ? [
              ...current.history,
              {
                fromStage: current.currentStage,
                toStage: current.currentStage,
                triggeredBy: input.triggeredBy,
                at: now,
                note: `review_loop_escalated:${input.lane}: ${reason} after ${entry.cyclesTotal} cumulative cycle(s)`,
                idempotencyKey,
              } satisfies WorkflowEvent,
            ]
          : current.history;

      const updated: ItemState = {
        ...current,
        reviewLoopLedger: { ...current.reviewLoopLedger, [input.lane]: entry },
        history,
        updatedAt: now,
      };

      await writeJsonAtomic(this.itemPath(current.externalId), updated);
      return structuredClone(updated);
    });
  }

  /**
   * Shared internals for transition() and forceTransition(): appends the
   * history event and persists atomically. Does NOT validate the edge — the
   * public methods are responsible for whatever guard (or bypass) applies.
   */
  private async applyTransition(
    current: ItemState,
    input: {
      toStage: WorkflowStage;
      triggeredBy: string;
      note?: string;
      idempotencyKey?: string;
    },
  ): Promise<ItemState> {
    const now = new Date().toISOString();
    const event: WorkflowEvent = {
      fromStage: current.currentStage,
      toStage: input.toStage,
      triggeredBy: input.triggeredBy,
      at: now,
      note: input.note,
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
    };

    const updated: ItemState = {
      ...current,
      currentStage: input.toStage,
      history: [...current.history, event],
      updatedAt: now,
    };

    await writeJsonAtomic(this.itemPath(current.externalId), updated);
    return updated;
  }

  private async withItemLock<T>(externalId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.itemLocks.get(externalId) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.catch(() => undefined).then(() => current);
    this.itemLocks.set(externalId, chained);

    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.itemLocks.get(externalId) === chained) {
        this.itemLocks.delete(externalId);
      }
    }
  }

  /**
   * Returns all items in the items directory.
   * Order is not guaranteed — callers should sort if needed.
   *
   * Filters out dotfiles and non-.json entries so .DS_Store, .gitkeep,
   * and temporary files do not cause parse errors.
   *
   * NOTE: In v0 this iterates the full directory on every call. Acceptable
   * for small workloads; add an index if query performance becomes a concern.
   */
  async list(): Promise<ItemState[]> {
    let entries: string[];
    try {
      entries = await readdir(this.itemsDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    const itemFiles = entries.filter((f) => f.endsWith('.json') && !f.startsWith('.'));

    const results = await Promise.all(
      itemFiles.map((f) => readJson<ItemState>(join(this.itemsDir, f))),
    );

    return results.filter((s): s is ItemState => s !== null) as ItemState[];
  }
}
