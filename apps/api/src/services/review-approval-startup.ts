/**
 * Wires the approval marker into the running server (#175): installs the
 * service, recovers what a restart interrupted and starts the retry sweep.
 */
import { join } from 'node:path';
import { readGitHubTokenFromEnv } from '../lib/github-token.js';
import { closeInterruptedReviewPasses, sweepReviewApprovals } from './dispatch-scheduler.js';
import { createReviewGitHubClient, type ReviewGitHubClient } from './github-review.js';
import { installReviewApprovalService, ReviewApprovalService } from './review-approval.js';

export const REVIEW_APPROVAL_SWEEP_MS = 60_000;

export function startReviewApprovals(input: {
  /** The startup orphan sweep; interrupted passes are read from its result. */
  orphansReconciled: Promise<unknown>;
  github?: ReviewGitHubClient;
  intervalMs?: number;
}): { ready: Promise<void>; stop: () => void } {
  const envDataDir = process.env.HELM_DATA_DIR?.trim();
  installReviewApprovalService(
    new ReviewApprovalService({
      dataRoot: envDataDir || join(process.cwd(), 'data'),
      github: input.github ?? createReviewGitHubClient(readGitHubTokenFromEnv),
    }),
  );

  let sweeping = false;
  const sweep = async (): Promise<void> => {
    if (sweeping) return;
    sweeping = true;
    try {
      await sweepReviewApprovals();
    } catch (err) {
      console.error(
        '[review-approval] sweep failed:',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      sweeping = false;
    }
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const ready = input.orphansReconciled
    .then(() => closeInterruptedReviewPasses())
    .catch((err) => {
      console.error(
        '[review-approval] startup recovery failed:',
        err instanceof Error ? err.message : String(err),
      );
    })
    // A first sweep over every record runs before the interval starts.
    .then(sweep)
    .then(() => {
      if (stopped) return;
      timer = setInterval(() => void sweep(), input.intervalMs ?? REVIEW_APPROVAL_SWEEP_MS);
    });

  return {
    ready,
    stop: () => {
      stopped = true;
      if (timer) clearInterval(timer);
      installReviewApprovalService(null);
    },
  };
}
