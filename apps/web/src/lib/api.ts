import type { Product } from '@helm/shared';
import type { WorkflowStage } from '@helm/workflow';

// ── Types mirroring apps/api/src/services/types.ts ───────────────────────────
// These match the JSON shape returned by the API item endpoints.
// Keep in sync when the API response shape changes.

export type WorkflowEvent = {
  fromStage: WorkflowStage | null;
  toStage: WorkflowStage;
  /** 'agent:spec-writer', 'human:lhpaul', 'webhook:github-projects', etc. */
  triggeredBy: string;
  /** ISO 8601 */
  at: string;
  note?: string;
  /** Server-owned replay marker; never set from client request bodies. */
  idempotencyKey?: string;
};

/** The diff a review pass covers. */
export type ReviewRange = { baseRef: string; baseSha: string; headSha: string };

export type ReviewOutcome = 'clean' | 'needs_fixes' | 'unavailable' | 'superseded';

/** What the dashboard reads of a review item's state (#174, ADR-048). */
export type ReviewItemData = {
  owner: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  /** `ended` once the PR was closed or merged. */
  status: 'active' | 'ended';
  queued: (ReviewRange & { requestedAt: string }) | null;
  running: (ReviewRange & { jobId: string; startedAt: string }) | null;
  lastPass:
    | (ReviewRange & {
        jobId: string;
        startedAt: string;
        completedAt: string;
        outcome: ReviewOutcome;
        reviewedSha: string | null;
      })
    | null;
};

export type ItemState = {
  externalId: string;
  productSlug: string;
  /** Absent means `tracked`. `review` is a PR made outside the workflow (#174). */
  kind?: 'tracked' | 'review';
  /** Set when `kind` is `review`. */
  review?: ReviewItemData;
  currentStage: WorkflowStage;
  /** Always has at least one entry (the creation event, fromStage = null). */
  history: WorkflowEvent[];
  createdAt: string;
  updatedAt: string;
};

/** Approval record of one of the item's PRs (#175). Only the item view lists them. */
export type ItemApproval = {
  owner: string;
  repo: string;
  prNumber: number;
  artifact: 'impl' | 'spec' | 'plan' | 'review';
  state: 'pending' | 'success' | 'failure';
  /** Failure reason code, or why the record is pending. */
  reason: string | null;
  headSha: string;
  reviewedSha: string | null;
  generation: number;
  /** A GitHub mirror write (status, label or comment line) is still owed. */
  mirrorPending: boolean;
};

export type ItemDetailState = ItemState & { approvals: ItemApproval[] };

/** The part of the API's usage report the dashboard shows. */
export type UsageSummary = {
  sessions: number;
  costUsd: { total: number; sessionsWithCost: number };
  estimatedCostUsd: { total: number; sessionsEstimated: number };
};

/** Entry of `GET /api/products/:slug/reviews` (#174). */
export type ReviewSummary = {
  externalId: string;
  owner: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  status: 'active' | 'ended';
  lastReviewedSha: string | null;
  outcome: ReviewOutcome | null;
  queuedHead: string | null;
  runningHead: string | null;
  usage: UsageSummary;
  createdAt: string;
  updatedAt: string;
};

/** The part of a job record the dashboard shows. A review pass is one job. */
export type ItemJob = {
  jobId: string;
  status: 'running' | 'done' | 'error' | 'cancelled' | 'deferred';
  targetRevision?: string;
  startedAt: string;
  finishedAt?: string;
  /** Past its deadline: over, even if `status` still says `running`. */
  abandoned?: boolean;
  result?: { approval?: { verdict: string } };
};

export type { Product };

// ── Error types ───────────────────────────────────────────────────────────────

export type ApiError =
  | { type: 'network'; message: string }
  | { type: 'http'; status: number; message: string };

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

// ── Fetch helper ──────────────────────────────────────────────────────────────

const rawApiUrl = (import.meta as { env?: { VITE_API_URL?: string } }).env?.VITE_API_URL;
const BASE_URL = rawApiUrl && rawApiUrl.trim() ? rawApiUrl.trim() : '';

async function fetchJson<T>(path: string): Promise<ApiResult<T>> {
  try {
    const res = await fetch(`${BASE_URL}${path}`);
    if (!res.ok) {
      const body = (await res.json().catch(() => ({ error: res.statusText }))) as {
        error?: string;
      };
      return {
        ok: false,
        error: { type: 'http', status: res.status, message: body.error ?? res.statusText },
      };
    }
    const data = (await res.json()) as T;
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: {
        type: 'network',
        message: err instanceof Error ? err.message : 'Network error',
      },
    };
  }
}

// ── API client ────────────────────────────────────────────────────────────────

export const api = {
  // ── Multi-product routes (Session 8+) ──────────────────────────────────────
  listProducts: (): Promise<ApiResult<Product[]>> => fetchJson<Product[]>('/api/products'),

  getProductBySlug: (slug: string): Promise<ApiResult<Product>> =>
    fetchJson<Product>(`/api/products/${encodeURIComponent(slug)}`),

  listItemsForProduct: (slug: string): Promise<ApiResult<ItemState[]>> =>
    fetchJson<ItemState[]>(`/api/products/${encodeURIComponent(slug)}/items`),

  getItemForProduct: (slug: string, externalId: string): Promise<ApiResult<ItemDetailState>> =>
    fetchJson<ItemDetailState>(
      `/api/products/${encodeURIComponent(slug)}/items/${encodeURIComponent(externalId)}`,
    ),

  listReviewsForProduct: (slug: string): Promise<ApiResult<ReviewSummary[]>> =>
    fetchJson<ReviewSummary[]>(`/api/products/${encodeURIComponent(slug)}/reviews`),

  listJobsForItem: (slug: string, externalId: string): Promise<ApiResult<ItemJob[]>> =>
    fetchJson<ItemJob[]>(
      `/api/products/${encodeURIComponent(slug)}/items/${encodeURIComponent(externalId)}/jobs`,
    ),

  // ── Legacy single-product routes — kept for backward compat, remove after cleanup PR ──
  getProduct: (): Promise<ApiResult<Product>> => fetchJson<Product>('/api/product'),
  listItems: (): Promise<ApiResult<ItemState[]>> => fetchJson<ItemState[]>('/api/items'),
};
