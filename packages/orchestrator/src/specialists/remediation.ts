/**
 * Remediation specialist — spawned by the dispatcher's remediation gate when a
 * security or test reviewer surfaced CRITICAL/HIGH findings on the open
 * implementation PR (see ADR-019).
 *
 * Structural mirror of the implementer specialist:
 *   - `buildRemediationParams` builds the SpawnParams (prompt + runtime config).
 *   - `handleRemediationResult` runs after the agent finishes: it reads the
 *     agent's `remediation.md`, pushes any file changes to the impl branch as
 *     helm-bot, and posts the summary as a PR comment.
 *
 * Single-pusher invariant (ADR-017/018): remediation runs *sequentially* after
 * the parallel reviewer fan-out, so it is the only writer to the impl branch at
 * its moment in time. It reuses `pushReviewerPatches` with a remediation commit
 * message rather than introducing a second push path.
 *
 * The agent never commits or pushes and never receives GITHUB_TOKEN — the
 * orchestrator owns git/gh, mirroring the reviewer fan-out design.
 */
import { readFile } from 'node:fs/promises';
import { implBranchName, type CodeRepo, type Product } from '@helm/shared';
import type { AgentResult, SpawnParams } from '../runtime.js';
import { resolveSpecialistPermissions } from './permissions.js';
import { isSessionTimeout, resolveSpecialistTimeoutMs } from './timeout.js';
import type { ReviewerKind } from './reviewer-fanout.js';
import { pushReviewerPatches, artifactFileFor, type OnBeforeOwnPush } from './code-workspace.js';
import { APPROVAL_MARKER_RULE } from './approval-marker-rule.js';
import { postPRComment } from './pr-helpers.js';
import { sanitizeToken } from './git-helpers.js';
import type { RunGit, RunGh } from './git-helpers.js';
import { buildExtraHintsSection } from './extra-hints.js';
import { resolveReviewLoopConfig } from '../review-loop/config.js';
import { formatCataloguedAdjudicationSection } from '../review-loop/catalog-prompt.js';
import { formatStickyFindingsSection } from '../review-loop/sticky-prompt.js';
import type { StickyFindingRecord } from '../review-loop/finding-fingerprint.js';
import type { FalsePositiveEntry } from '../review-loop/false-positives.js';

// ── Timeout ───────────────────────────────────────────────────────────────────

/**
 * 15 minutes — between the reviewer (10 min) and implementer (20 min) budgets.
 * Remediation applies mechanical fixes to an existing implementation, so it
 * needs less than a from-scratch implementer run but more than a read-only
 * reviewer.
 */
export const REMEDIATION_TIMEOUT_MS = 15 * 60 * 1_000;

// ── Result type ───────────────────────────────────────────────────────────────

export type RemediationResult = {
  /** The agent session exceeded its timeout (#175). */
  timedOut?: boolean;
  status: 'done' | 'error' | 'cancelled';
  costUsd: number;
  durationMs: number;
  commentPosted: boolean;
  pushed: boolean;
  commitSha?: string;
  error?: string;
};

// ── buildRemediationParams ──────────────────────────────────────────────────

/**
 * Builds SpawnParams for the remediation specialist.
 *
 * The full code, security, and test review bodies are injected (not just the
 * CRITICAL/HIGH counts) so the agent has the context it needs to apply fixes.
 * The gate fired on CRITICAL/HIGH, but the agent may also address MEDIUM
 * findings at its discretion.
 *
 * As of ADR-025 the remediator is the unified safety net behind ALL three
 * reviewers (code, security, test): the code-reviewer gets the first chance to
 * self-apply its mechanical fixes, but any CRITICAL/HIGH it does not fix flows
 * here. The fixes are idempotent — if the code-reviewer already applied a fix,
 * the remediator sees the current branch state and reports a no-op rather than
 * re-applying a redundant diff.
 */
export function buildRemediationParams(
  externalId: string,
  product: Product,
  workspacePath: string,
  prUrl: string,
  findingsByKind: Map<ReviewerKind, string>,
  adjudicationPlan?: string,
  codeRepo?: CodeRepo,
  branchName = implBranchName(externalId),
  options: {
    /** Catalogued adjudications for this stage (issue #64 tie-breaker surface). */
    catalogEntries?: readonly FalsePositiveEntry[];
    /** Findings still open after two or more cycles of this lane (ADR-043 §3). */
    stickyFindings?: readonly StickyFindingRecord[];
  } = {},
): SpawnParams {
  const specialistCfg = product.specialists['code-remediator'];
  const defaultBranch = codeRepo?.default_branch ?? product.code_repos[0]?.default_branch ?? 'main';

  const reviewSections: string[] = [];
  if (adjudicationPlan?.trim()) {
    reviewSections.push(
      '',
      '## Unified remediation plan (from review-adjudicator)',
      '',
      adjudicationPlan.trim(),
    );
  } else {
    for (const kind of ['code', 'security', 'test'] as const) {
      const body = findingsByKind.get(kind);
      if (body) {
        const label = kind.charAt(0).toUpperCase() + kind.slice(1);
        reviewSections.push('', `## ${label} Review`, '', body);
      }
    }
  }

  const hintsSection = buildExtraHintsSection(specialistCfg.extra_hints);
  const cataloguedSection = formatCataloguedAdjudicationSection(
    options.catalogEntries ?? [],
    'remediator',
  );
  const stickySection = formatStickyFindingsSection(options.stickyFindings ?? [], 'remediator');
  const remediateSeverity = resolveReviewLoopConfig(product).remediateSeverity;
  const taskSeverityLabel =
    remediateSeverity === 'medium_and_above' ? 'CRITICAL, HIGH, and MEDIUM' : 'CRITICAL and HIGH';

  // The remediator writes its summary to a SIBLING artifacts directory, OUTSIDE
  // the git clone (ADR-025), so it can never be staged onto the impl branch.
  const artifactPath = artifactFileFor(workspacePath, 'code-remediator');

  const prompt = [
    `You are Helm's remediation specialist. Your task is to remediate review findings on item \`${externalId}\`.`,
    '',
    `The implementation PR is available at: ${prUrl} (for context only — do not merge or close it).`,
    '',
    `The working directory is a shallow clone of the \`${branchName}\` review branch, including any mechanical fixes the code-reviewer already pushed.`,
    '',
    `To inspect the diff: \`git fetch --depth 1 origin ${defaultBranch}\` then \`git diff origin/${defaultBranch}...HEAD\``,
    '',
    'The unified remediation plan below (when present) or the raw review sections contain the findings to remediate.',
    'A finding may already be fixed if the code-reviewer self-applied it — inspect the current state of the files before changing anything, and treat an already-satisfied finding as a no-op rather than re-applying it.',
    ...reviewSections,
    '',
    ...(cataloguedSection ? [cataloguedSection, ''] : []),
    ...(stickySection ? [stickySection, ''] : []),
    ...(hintsSection ? [hintsSection] : []),
    `**Your task — remediate ${taskSeverityLabel} findings:**`,
    `- Apply mechanical, low-risk fixes to the files in the working directory that resolve the ${taskSeverityLabel} findings.`,
    remediateSeverity === 'medium_and_above'
      ? '- MEDIUM findings in the plan are in scope — do not defer them unless they require a product decision or ambiguous spec change.'
      : '- You MAY also address MEDIUM findings if the fix is mechanical and low-risk; the gate fired on CRITICAL/HIGH only.',
    '- For findings that require design changes or human judgment (non-mechanical), DO NOT modify files. Document them as "deferred" in your summary so a human can decide.',
    '- For findings already settled by the catalogued-adjudication block (when present), DO NOT modify files and never revert the code the other side of that entry depends on — document them as "deferred" citing the catalogue title.',
    '- Prefer sticky/repeated findings from earlier cycles (same path + theme) before inventing fixes for newly worded LOW/MEDIUM nits.',
    '',
    '## Checklist (required)',
    '',
    'Before finishing, verify every AUTO item (or every CRITICAL/HIGH finding when no plan is present):',
    '1. Either there is a verifiable source diff that addresses it, or',
    '2. It is listed under **Deferred** with an explicit blocked reason (product decision / ambiguous / already satisfied).',
    'Do not claim progress with a commit that leaves sticky AUTO items untouched without a Deferred note.',
    '',
    '## Output',
    '',
    'Write your summary to this exact absolute path with two sections:',
    '',
    `    ${artifactPath}`,
    '',
    '- **Applied:** each fix you made, referencing the original finding (severity + title) and the files touched.',
    '- **Deferred:** each finding you did NOT fix, with a one-line reason (already satisfied, design decision, ambiguous, out of scope).',
    '',
    `Write the summary ONLY to that absolute path — it is outside the working directory on purpose. Do NOT create a \`remediation.md\` inside the working directory, and do not commit or push. The orchestrator reads that file, commits and pushes your source changes, and posts the summary as a PR comment.`,
    '',
    APPROVAL_MARKER_RULE,
  ].join('\n');

  return {
    specialistId: 'code-remediator',
    prompt,
    workdir: workspacePath,
    productSlug: product.product.slug,
    externalId,
    model: specialistCfg.model,
    permissionMode: 'bypassPermissions',
    timeoutMs: resolveSpecialistTimeoutMs(product, 'code-remediator', REMEDIATION_TIMEOUT_MS),
    permissions: resolveSpecialistPermissions(product, 'code-remediator'),
  };
}

// ── handleRemediationResult ──────────────────────────────────────────────────

/**
 * Post-completion handler for the remediation specialist.
 *
 * 1. If the agent did not finish 'done' → return error (push nothing).
 * 2. Read `remediation.md` from the workspace (placeholder fallback if absent).
 * 3. Push file changes to the impl branch via pushReviewerPatches with a
 *    remediation commit message.
 * 4. If pushed, append the commit SHA to the summary body.
 * 5. Post the summary as a PR comment.
 * 6. Return a RemediationResult.
 *
 * Never throws; all errors are captured in RemediationResult.error.
 */
export async function handleRemediationResult(
  externalId: string,
  agentResult: AgentResult,
  workspacePath: string,
  prUrl: string,
  githubToken: string,
  codeRepo: CodeRepo,
  runGit?: RunGit,
  runGh?: RunGh,
  branchName?: string,
  onBeforeOwnPush?: OnBeforeOwnPush,
): Promise<RemediationResult> {
  const baseResult = {
    costUsd: agentResult.totalCostUsd,
    durationMs: agentResult.durationMs,
  };

  if (agentResult.status !== 'done') {
    return {
      ...baseResult,
      status: agentResult.status,
      commentPosted: false,
      pushed: false,
      error: `Agent finished with status '${agentResult.status}'`,
      ...(isSessionTimeout(agentResult) ? { timedOut: true } : {}),
    };
  }

  // Read the remediation summary from the sibling artifacts directory (ADR-025)
  // — fall back to a placeholder if the agent didn't write one.
  let summaryBody: string;
  try {
    summaryBody = await readFile(artifactFileFor(workspacePath, 'code-remediator'), 'utf-8');
  } catch {
    summaryBody = [
      `# Remediation: ${externalId}`,
      '',
      '_No remediation summary was produced by the remediation agent._',
    ].join('\n');
  }

  // Push any file changes to the impl branch (single-pusher: remediation runs
  // sequentially after the parallel reviewers, so it is the only writer now).
  let pushed = false;
  let commitSha: string | undefined;
  try {
    const pushResult = await pushReviewerPatches(
      {
        externalId,
        codeRepo,
        workspacePath,
        githubToken,
        branchName,
        commitMessage: `chore(remediation): apply fixes for ${externalId}`,
        ...(onBeforeOwnPush ? { onBeforeOwnPush } : {}),
      },
      runGit,
    );
    pushed = pushResult.pushed;
    commitSha = pushResult.commitSha;
    if (pushed && commitSha) {
      summaryBody += `\n\n---\n🤖 _Remediation specialist applied fixes — commit \`${commitSha}\`_`;
    }
  } catch (err) {
    console.error('[remediation] pushReviewerPatches failed:', err);
    return {
      ...baseResult,
      status: 'error',
      commentPosted: false,
      pushed: false,
      error: `Failed to push remediation patches: ${sanitizeToken(
        err instanceof Error ? err.message : String(err),
        githubToken,
      )}`,
    };
  }

  // Post the summary as a PR comment.
  try {
    await postPRComment({ prUrl, body: summaryBody, githubToken }, runGh);
  } catch (err) {
    return {
      ...baseResult,
      status: 'error',
      commentPosted: false,
      pushed,
      commitSha,
      error: `Failed to post PR comment: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return {
    ...baseResult,
    status: 'done',
    commentPosted: true,
    pushed,
    commitSha,
  };
}
