/**
 * Verdict a review pass hands to the server-owned approval marker (#175).
 *
 * The loop only reports; it never writes the marker. Anything that is not
 * provably a clean review of one head maps to a non-clean verdict.
 */
import type { ReviewerFanoutResult } from '../specialists/reviewer-fanout.js';
import type { StopRuleEscalationReason } from './stop-rule.js';

export type ReviewApprovalVerdict =
  | 'clean'
  | 'needs_fixes'
  | 'escalated'
  | 'reviewer_unavailable'
  | 'reviewer_timeout'
  | 'missing_evidence'
  | 'deferred'
  | 'held';

export type ReviewApproval = {
  verdict: ReviewApprovalVerdict;
  /** Set for `escalated`. */
  reason?: StopRuleEscalationReason;
  /** Head the pass's last reviewer fan-out looked at, when it could be established. */
  reviewedSha?: string;
};

/** Answer of `onReviewHead`: `held` means the pending marker could not be written. */
export type ReviewHeadOutcome = 'proceed' | 'held';

/** Provider details that mean "no usable evidence for this head", not "reviewer down". */
const EVIDENCE_SKIP_REASONS: ReadonlySet<string> = new Set([
  'head_changed',
  'head_mismatch',
  'missing_evidence',
  'invalid_evidence',
  'missing_target_revision',
]);

export function approvalOf(
  verdict: ReviewApprovalVerdict,
  reviewedSha?: string,
  reason?: StopRuleEscalationReason,
): ReviewApproval {
  return {
    verdict,
    ...(reason ? { reason } : {}),
    ...(reviewedSha ? { reviewedSha } : {}),
  };
}

/** Verdict for a fan-out that reported an error (incomplete reviewer coverage). */
export function fanoutFailureApproval(fanout: ReviewerFanoutResult): ReviewApproval {
  const timedOut = fanout.reviewerResults.some((result) => result.timedOut);
  return approvalOf(timedOut ? 'reviewer_timeout' : 'reviewer_unavailable', fanout.reviewedHead);
}

/**
 * Verdict for a pass that ended on the external reviewer's escalation. A
 * repeated skip is a reviewer that never answered, so it is reported as such.
 */
export function externalEscalationApproval(
  reason: StopRuleEscalationReason,
  skipReason: string | undefined,
  reviewedSha: string | undefined,
): ReviewApproval {
  if (reason !== 'external_repeated_skip') return approvalOf('escalated', reviewedSha, reason);
  if (skipReason && EVIDENCE_SKIP_REASONS.has(skipReason)) {
    return approvalOf('missing_evidence', reviewedSha);
  }
  if (skipReason && /timeout|timed_out/.test(skipReason)) {
    return approvalOf('reviewer_timeout', reviewedSha);
  }
  return approvalOf('reviewer_unavailable', reviewedSha);
}
