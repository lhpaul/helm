/**
 * What a review dispatch means for the approval record (#175): which PR and head
 * it reviews, which generation it belongs to, and its duplicate key.
 */
import { randomUUID } from 'node:crypto';
import { implBranchName, type Product } from '@helm/shared';
import { parseGitHubRepoUrl, type GitHubRepoRef } from './github-pr.js';
import { normalizePrKey, type ApprovalArtifact, type PrKey } from './review-approval-store.js';
import {
  isPassBound,
  DEFAULT_PASS_TIMEOUT_SEC,
  type ReviewApprovalService,
} from './review-approval.js';
import type { ReviewGitHubClient } from './github-review.js';

export type ReviewSpecialistId = 'reviewer-fanout' | 'spec-draft-reviewer' | 'plan-draft-reviewer';

export function isReviewSpecialist(id: string | undefined): id is ReviewSpecialistId {
  return id === 'reviewer-fanout' || id === 'spec-draft-reviewer' || id === 'plan-draft-reviewer';
}

export function reviewArtifact(specialistId: ReviewSpecialistId): ApprovalArtifact {
  if (specialistId === 'spec-draft-reviewer') return 'spec';
  if (specialistId === 'plan-draft-reviewer') return 'plan';
  return 'impl';
}

/** The repository whose PR the specialist reviews, as the dispatcher picks it. */
export function reviewRepo(product: Product, specialistId: ReviewSpecialistId): GitHubRepoRef {
  if (specialistId !== 'reviewer-fanout') return parseGitHubRepoUrl(product.knowledge_repo.url);
  const repo = product.code_repos[0];
  if (!repo) throw new Error('Product has no configured code repo');
  return parseGitHubRepoUrl(repo.url);
}

export function passTimeoutSec(product: Product): number {
  return product.review?.loop?.pass_timeout_sec ?? DEFAULT_PASS_TIMEOUT_SEC;
}

export type ReviewTarget = { pr: PrKey; head: string };

/**
 * `null` when there is no open PR to mark. Reads GitHub only for what the caller
 * does not already know, and throws when that read fails: a review must not
 * start while an earlier approval of its PR may still stand.
 */
export async function resolveReviewTarget(input: {
  product: Product;
  externalId: string;
  specialistId: ReviewSpecialistId;
  prNumber?: number;
  targetRevision?: string;
  github: ReviewGitHubClient;
}): Promise<ReviewTarget | null> {
  const repo = reviewRepo(input.product, input.specialistId);
  let prNumber = input.prNumber;
  let head = prNumber === undefined ? undefined : input.targetRevision;
  if (prNumber === undefined) {
    const branch =
      input.specialistId === 'reviewer-fanout'
        ? implBranchName(input.externalId)
        : `helm/${reviewArtifact(input.specialistId)}/${input.externalId}`;
    const found = await input.github.findOpenPullRequest(repo.owner, repo.repo, branch);
    if (!found) return null;
    prNumber = found.prNumber;
    head = found.headSha;
  }
  const pr = normalizePrKey({ ...repo, prNumber });
  if (!pr) return null;
  head ??= await input.github.getPullRequestHead(pr.owner, pr.repo, pr.prNumber);
  return { pr, head };
}

/** Webhook redeliveries of one push collapse; every other request is its own. */
export function reviewRequestKind(triggeredBy: string, requestId?: string): string {
  if (requestId) return requestId;
  return triggeredBy.includes('-pr-sync') ? 'sync' : `request:${randomUUID()}`;
}

export function reviewDedupeKey(head: string, lifecycle: number, request: string): string {
  return `${head}#${lifecycle}#${request}`;
}

/** The record's pass, when `generation` can still be continued on `head`. */
export async function continuablePass(
  approvals: ReviewApprovalService,
  target: ReviewTarget,
  generation: number,
): Promise<{ dedupeKey: string; jobId: string | null } | null> {
  const record = await approvals.getApproval(target.pr);
  if (
    !record ||
    record.generation !== generation ||
    !isPassBound(record) ||
    record.pass!.closed ||
    record.headSha !== target.head
  ) {
    return null;
  }
  return { dedupeKey: record.pass!.dedupeKey, jobId: record.pass!.jobId };
}

/**
 * Generation for a dispatch parked in the outbox. A parked, not yet started pass
 * for the same head is reused, so persisting a request twice queues it once.
 */
export async function queueParkedPass(input: {
  approvals: ReviewApprovalService;
  target: ReviewTarget;
  productSlug: string;
  externalId: string;
  specialistId: ReviewSpecialistId;
  triggeredBy: string;
  requestId?: string;
}): Promise<number> {
  const record = await input.approvals.getApproval(input.target.pr);
  if (
    record &&
    isPassBound(record) &&
    !record.pass!.closed &&
    record.pass!.jobId === null &&
    record.pass!.specialistId === input.specialistId &&
    record.headSha === input.target.head
  ) {
    return record.generation;
  }
  return input.approvals.queuePass(input.target.pr, {
    productSlug: input.productSlug,
    externalId: input.externalId,
    artifact: reviewArtifact(input.specialistId),
    specialistId: input.specialistId,
    head: input.target.head,
    dedupeKey: reviewDedupeKey(
      input.target.head,
      record?.lifecycle ?? 0,
      reviewRequestKind(input.triggeredBy, input.requestId),
    ),
  });
}
