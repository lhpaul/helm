/** Runs one review-item pass with the product's runtime and usage capture (#174). */
import { join } from 'node:path';
import {
  runReviewItemPass,
  UsageRecordingRuntime,
  type ReviewItemPassResult,
} from '@helm/orchestrator';
import { readGitHubTokenFromEnv } from '../lib/github-token.js';
import { externalReviewDepsForProduct } from './dispatch-scheduler.js';
import { getItemStore, getJobStore } from './index.js';
import type { RunReviewPassInput } from './review-items.js';
import { createRuntimeForProduct } from './runtime-factory.js';

export async function runReviewPass(input: RunReviewPassInput): Promise<ReviewItemPassResult> {
  const { product, codeRepo, externalId, jobId, pr } = input;
  const githubToken = readGitHubTokenFromEnv();
  if (!githubToken) throw new Error('GitHub credentials are not configured');
  const slug = product.product.slug;
  const [store, jobStore] = await Promise.all([getItemStore(slug), getJobStore()]);
  const loadItem = async () => {
    const item = await store.get(externalId);
    if (!item) throw new Error(`Item not found: ${externalId}`);
    return item;
  };
  const item = await loadItem();

  const dataRoot = process.env.HELM_DATA_DIR?.trim() || join(process.cwd(), 'data');
  const runtime = new UsageRecordingRuntime(
    createRuntimeForProduct(product, externalId, join(dataRoot, 'worktrees', slug, externalId)),
    {
      jobId,
      stage: 'review',
      runtime: product.specialists['spec-writer'].runtime === 'codex' ? 'codex' : 'claude-code',
      onUsage: (record) => jobStore.appendUsage(jobId, record),
      onCaptureFailure: () => jobStore.recordUsageCaptureFailure(jobId),
    },
  );
  try {
    return await runReviewItemPass({
      externalId,
      product,
      prUrl: pr.htmlUrl,
      codeRepo,
      branchName: pr.headRef,
      target: { headSha: pr.headSha, baseRef: pr.baseRef, baseSha: pr.baseSha },
      pr: { title: pr.title, body: pr.body },
      githubToken,
      runtime,
      externalReviewDeps: externalReviewDepsForProduct(product, githubToken),
      resolvedProductDecisions: item.resolvedProductDecisions ?? [],
      loadResolvedProductDecisions: async () => (await loadItem()).resolvedProductDecisions ?? [],
      acceptedFindings: item.acceptedFindings ?? [],
      loadAcceptedFindings: async () => (await loadItem()).acceptedFindings ?? [],
      onReviewHead: input.onReviewHead,
      readPullRequestRange: input.readRange,
    });
  } finally {
    await runtime.flush();
  }
}
