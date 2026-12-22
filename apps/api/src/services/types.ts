import type { ReviewItemOutcome, ReviewLoopLedger } from '@helm/orchestrator';
import type { WorkflowStage } from '@helm/workflow';

/**
 * externalId validation lives in `@helm/shared` (single source of truth, TD-001).
 * Re-exported here so ItemStore and route handlers keep their existing import
 * path; this is a re-export, not a copy of the regex.
 */
export { EXTERNAL_ID_REGEX } from '@helm/shared';

/**
 * Character allowlist for filesystem path inputs — rejects spaces, shell
 * metacharacters, and control characters. It does NOT, on its own, prevent
 * path traversal: `.` and `..` are valid characters, so `../x` matches.
 * Use {@link isSafeFsPath} for the full check.
 */
export const SAFE_FS_PATH_REGEX = /^[A-Za-z0-9._/\-]+$/;

/**
 * Validates filesystem path inputs taken from env vars
 * (`HELM_KNOWLEDGE_REPO_PATH`, `HELM_DATA_DIR`) before they are joined into
 * filesystem operations. Combines the character allowlist with a path-segment
 * check that rejects `.` and `..` segments, so a value cannot resolve to the
 * current working directory or escape the intended directory tree.
 *
 * Single source of truth — shared by the product registry loader and the CLI
 * scripts (sync, writeback-backfill) so the path-safety check cannot drift.
 */
export function isSafeFsPath(value: string): boolean {
  if (!SAFE_FS_PATH_REGEX.test(value)) return false;
  const segments = value.split('/');
  return segments.every((segment, index) => {
    // Allow only a single leading empty segment — the '/' that starts an absolute
    // path ('/abs/path'). Reject the bare root ('/'), trailing and consecutive
    // slashes ('data/', 'a//b'), and '.'/'..' traversal segments.
    if (segment === '') return index === 0;
    return segment !== '.' && segment !== '..';
  });
}

/**
 * A single recorded transition in an item's workflow history.
 * fromStage is null only for the initial creation event.
 */
export type WorkflowEvent = {
  fromStage: WorkflowStage | null;
  toStage: WorkflowStage;
  /** Who triggered the transition: 'agent:spec-writer', 'human:lhpaul', 'webhook:github-projects', etc. */
  triggeredBy: string;
  /** ISO 8601 timestamp */
  at: string;
  /** Optional human-readable context for the transition */
  note?: string;
  /**
   * Server-owned replay marker for idempotent transitions (e.g. merge
   * reconciliation). Never accepted from client request bodies — only set by
   * internal callers of {@link ItemStore.transitionIfCurrentStage}.
   */
  idempotencyKey?: string;
};

export type ResolvedProductDecision = {
  fingerprint: string;
  conflictKind: 'product_decision' | 'doc_conflict';
  conflictTitle: string;
  scope: {
    paths: string[];
    markers: string[];
  };
  chosenOption: string;
  source: {
    provider: 'github';
    owner: string;
    repo: string;
    prNumber: number;
    commentId?: number;
    authorLogin: string;
  };
  /** ISO 8601 timestamp */
  recordedAt: string;
};

/**
 * A finding a maintainer dismissed on this item via the `helm:accept-finding`
 * PR comment (ADR-043 §4). Scoped to one item — a pattern worth suppressing
 * product-wide belongs in the knowledge repo's `false-positives.md`.
 */
export type AcceptedFinding = {
  /** ADR-038 fingerprint of the finding title — what the review loop matches on. */
  fingerprint: string;
  findingTitle: string;
  /** Uppercased; only MEDIUM and below can be accepted. */
  severity: string;
  rationale: string;
  source: {
    provider: 'github';
    owner: string;
    repo: string;
    prNumber: number;
    commentId?: number;
    authorLogin: string;
  };
  /** ISO 8601 timestamp */
  recordedAt: string;
};

/**
 * Permission to review a PR (#174), valid only for the `helm:review` label
 * application (`eventId`) it was given for.
 */
export type ReviewGrant =
  | { source: 'label'; login: string; eventId: number; grantedAt: string }
  | { source: 'operator'; eventId: number; grantedAt: string };

/** The diff a pass reviews. */
export type ReviewRange = { baseRef: string; baseSha: string; headSha: string };

/** The single queue slot of a review item. */
export type QueuedReviewPass = ReviewRange & {
  requestedAt: string;
  reason: string;
  /** Every request this pass answers. */
  requestKeys: string[];
  /** Its generation in the PR's approval record (#175). */
  generation: number;
  /** The `pending` status could not be written; only the sweep retries it. */
  held?: boolean;
};

export type RunningReviewPass = ReviewRange & {
  jobId: string;
  generation: number;
  startedAt: string;
  requestKeys: string[];
};

export type CompletedReviewPass = ReviewRange & {
  jobId: string;
  startedAt: string;
  completedAt: string;
  outcome: ReviewItemOutcome;
  /** Head the reviewers were confirmed at, when established. */
  reviewedSha: string | null;
};

/** State of a review item: a PR made outside the Helm workflow (ADR-048). */
export type ReviewItemData = {
  owner: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  /** `ended` once the PR was seen closed or merged; it never goes back. */
  status: 'active' | 'ended';
  grant: ReviewGrant | null;
  queued: QueuedReviewPass | null;
  running: RunningReviewPass | null;
  lastPass: CompletedReviewPass | null;
  /** Range at the last reconciliation; `seq` counts its changes. */
  lastSeenRange: (ReviewRange & { seq: number }) | null;
  /** Requests already answered by a pass, newest last (capped). */
  servedRequestKeys: string[];
  /** `X-GitHub-Delivery` ids already handled, newest last (capped). */
  handledDeliveries: string[];
};

/**
 * The persisted state of a tracked item in Helm's workflow.
 * Written to data/items/{externalId}.json by ItemStore.
 */
export type ItemState = {
  /** Tracker-agnostic identifier: 'issue_3', 'MOM-142', 'HLM-7', etc. */
  externalId: string;
  /** Slug of the product this item belongs to */
  productSlug: string;
  /**
   * Absent means `tracked`. A `review` item (ADR-048) has no tracker issue: Helm
   * never writes it to the tracker and it never leaves `code-review`.
   */
  kind?: 'tracked' | 'review';
  /** Set when `kind` is `review`. */
  review?: ReviewItemData;
  currentStage: WorkflowStage;
  /** Always contains at least one event (the creation event with fromStage=null) */
  history: WorkflowEvent[];
  /** Durable ledger of human-resolved review adjudication decisions. */
  resolvedProductDecisions?: ResolvedProductDecision[];
  /** Durable ledger of findings a maintainer accepted on this item (ADR-043 §4). */
  acceptedFindings?: AcceptedFinding[];
  /**
   * Lifetime review/remediation counters per loop lane (ADR-042). Survives
   * re-dispatch so `max_cycles` cannot be reset by dispatching again.
   */
  reviewLoopLedger?: ReviewLoopLedger;
  /** ISO 8601 — set on creation, never changes */
  createdAt: string;
  /** ISO 8601 — updated on every transition */
  updatedAt: string;
};

export type ReviewItem = ItemState & { kind: 'review'; review: ReviewItemData };

export function isReviewItem(item: Pick<ItemState, 'kind'>): item is ReviewItem {
  return item.kind === 'review';
}
