import type { NormalizedFinding } from '../external-review/types.js';
import type { WorkflowStage } from '@helm/workflow';
import { upsertPRCommentByMarker } from '../specialists/pr-helpers.js';
import type { RunGh } from '../specialists/git-helpers.js';
import type { AdvisoryWithDisposition } from './advisory-disposition.js';
import { resolveAdvisoryDispositions } from './advisory-disposition.js';
import type { FalsePositiveEntry } from './false-positives.js';
import type { ReviewApprovalVerdict } from './approval.js';

export const REVIEW_LOOP_SUMMARY_MARKER = '<!-- helm:review-loop-summary -->';

export function formatReviewLoopSummaryComment(input: {
  cyclesCompleted: number;
  externalProvider?: string;
  advisories: AdvisoryWithDisposition[];
  verdict: ReviewApprovalVerdict;
  reviewedSha?: string;
}): string {
  const provider = input.externalProvider ?? 'none';
  const at = input.reviewedSha ? `at \`${input.reviewedSha.slice(0, 7)}\`` : '(head not confirmed)';
  const verdict = input.verdict === 'clean' ? 'clean' : `not clean — ${input.verdict}`;
  const lines = [
    REVIEW_LOOP_SUMMARY_MARKER,
    '## Review Loop Summary',
    '',
    `**Review verdict ${at}:** ${verdict} (0 blockers, ${input.advisories.length} advisory/advisories)`,
    "_Merge readiness is Helm's approval record, which `helm/review` mirrors. This comment does not grant approval._",
    '',
    `**Cycles completed:** ${input.cyclesCompleted}`,
    `**External review:** ${provider}`,
    '',
    '### Advisory dispositions',
    '',
    '| ID | Summary | Disposition | Rationale |',
    '| --- | --- | --- | --- |',
  ];

  for (const row of input.advisories) {
    lines.push(
      `| \`${escapeTableCell(row.finding.id)}\` | ${escapeTableCell(row.finding.summary)} | **${row.disposition}** | ${escapeTableCell(row.rationale)} |`,
    );
  }

  lines.push(
    '',
    '_Do not re-run external review solely to clear advisories (ADR-036 §5)._',
    '',
    '*Posted by Helm review loop.*',
  );
  return lines.join('\n');
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
}

export function buildAdvisorySummaryRows(
  advisories: NormalizedFinding[],
  catalog: FalsePositiveEntry[],
  stage: WorkflowStage,
  acceptedFindings: readonly { fingerprint: string; rationale?: string }[] = [],
): AdvisoryWithDisposition[] {
  return resolveAdvisoryDispositions(advisories, catalog, stage, acceptedFindings);
}

export async function upsertReviewLoopSummaryComment(input: {
  prUrl: string;
  githubToken: string;
  cyclesCompleted: number;
  externalProvider?: string;
  advisories: NormalizedFinding[];
  catalog: FalsePositiveEntry[];
  stage: WorkflowStage;
  acceptedFindings?: readonly { fingerprint: string; rationale?: string }[];
  verdict: ReviewApprovalVerdict;
  reviewedSha?: string;
  runGh?: RunGh;
}): Promise<void> {
  if (input.advisories.length === 0) return;

  const rows = buildAdvisorySummaryRows(
    input.advisories,
    input.catalog,
    input.stage,
    input.acceptedFindings ?? [],
  );
  const body = formatReviewLoopSummaryComment({
    cyclesCompleted: input.cyclesCompleted,
    externalProvider: input.externalProvider,
    advisories: rows,
    verdict: input.verdict,
    reviewedSha: input.reviewedSha,
  });

  await upsertPRCommentByMarker(
    {
      prUrl: input.prUrl,
      body,
      githubToken: input.githubToken,
      marker: REVIEW_LOOP_SUMMARY_MARKER,
    },
    input.runGh,
  );
}

// ── Review items (#174) ───────────────────────────────────────────────────────

export type ReviewItemOutcome = 'clean' | 'needs_fixes' | 'unavailable' | 'superseded';

export type ReviewItemBlockingFinding = {
  /** `code` | `security` | `test` for internal reviewers, the provider name for external. */
  source: string;
  severity: string;
  title: string;
  path?: string;
};

export const SPEC_DEPENDENT_CHECKS_LINE = 'Spec-dependent checks: not applicable (no spec)';

const REVIEW_ITEM_OUTCOME_TEXT: Record<ReviewItemOutcome, string> = {
  clean: 'no blocking findings',
  needs_fixes: 'blocking findings below',
  unavailable: 'the review is incomplete, so it is not clean',
  superseded:
    'the PR changed during the pass; no verdict for this head, the new head is reviewed next',
};

/**
 * Summary comment for one review-item pass (#174). Always posted, whatever the
 * outcome, under the same marker as the tracked loop's summary.
 */
export function formatReviewItemSummaryComment(input: {
  outcome: ReviewItemOutcome;
  /** Head the pass targeted. */
  headSha: string;
  baseRef: string;
  baseSha: string;
  /** Head the reviewers confirmed they looked at, when established. */
  reviewedSha?: string;
  externalProvider?: string;
  blockingFindings: readonly ReviewItemBlockingFinding[];
  unavailableReasons?: readonly string[];
  knowledgeUnavailable?: boolean;
  humanRequired?: boolean;
}): string {
  const reviewed = input.reviewedSha ?? input.headSha;
  const lines = [
    REVIEW_LOOP_SUMMARY_MARKER,
    '## Review Summary',
    '',
    `**Reviewed SHA:** \`${reviewed}\`${input.reviewedSha ? '' : ' (not confirmed)'}`,
    `**Range:** \`${input.baseSha}...${input.headSha}\` (base \`${escapeTableCell(input.baseRef)}\`)`,
    `**Outcome:** ${input.outcome} — ${REVIEW_ITEM_OUTCOME_TEXT[input.outcome]}`,
    `**External review:** ${input.externalProvider ?? 'none'}`,
    '',
    SPEC_DEPENDENT_CHECKS_LINE,
  ];
  if (input.knowledgeUnavailable) {
    lines.push(
      'Knowledge context unavailable: reviewers ran without part of the product knowledge.',
    );
  }
  if (input.unavailableReasons && input.unavailableReasons.length > 0) {
    lines.push('', '### Why the review is unavailable', '');
    for (const reason of input.unavailableReasons) lines.push(`- ${escapeTableCell(reason)}`);
  }
  if (input.humanRequired) {
    lines.push(
      '',
      'The review-adjudicator needs a human product or documentation decision: see its comment on this PR.',
    );
  }
  lines.push('', `### Blocking findings (${input.blockingFindings.length})`, '');
  if (input.blockingFindings.length === 0) {
    lines.push('None.');
  } else {
    lines.push('| Source | Severity | Finding |', '| --- | --- | --- |');
    for (const finding of input.blockingFindings) {
      const where = finding.path ? ` (\`${escapeTableCell(finding.path)}\`)` : '';
      lines.push(
        `| ${escapeTableCell(finding.source)} | **${escapeTableCell(finding.severity.toUpperCase())}** | ${escapeTableCell(finding.title)}${where} |`,
      );
    }
  }
  lines.push(
    '',
    "_Helm reviews only and never pushes to this PR. Merge readiness is Helm's approval record; this comment does not grant approval._",
    '',
    '*Posted by Helm review.*',
  );
  return lines.join('\n');
}

export async function upsertReviewItemSummaryComment(
  input: Parameters<typeof formatReviewItemSummaryComment>[0] & {
    prUrl: string;
    githubToken: string;
    runGh?: RunGh;
  },
): Promise<void> {
  await upsertPRCommentByMarker(
    {
      prUrl: input.prUrl,
      body: formatReviewItemSummaryComment(input),
      githubToken: input.githubToken,
      marker: REVIEW_LOOP_SUMMARY_MARKER,
    },
    input.runGh,
  );
}
