import type { ReviewItemGitHubClient } from './github-review.js';
import { getReviewApprovalService } from './review-approval.js';
import { runReviewPass } from './review-item-pass-runner.js';
import { installReviewItemService, ReviewItemService } from './review-items.js';

/**
 * Installs the review-item service (#174). Call it right after
 * `startReviewApprovals`: that sweep, which first runs once orphaned jobs are
 * reconciled, also starts the passes a restart left queued.
 */
export function startReviewItems(github: ReviewItemGitHubClient): void {
  const approvals = getReviewApprovalService();
  if (!approvals) throw new Error('Review items need the approval service');
  installReviewItemService(new ReviewItemService({ github, approvals, runPass: runReviewPass }));
}
