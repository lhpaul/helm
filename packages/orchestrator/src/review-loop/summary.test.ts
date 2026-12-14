import { describe, expect, it } from 'vitest';
import {
  REVIEW_LOOP_SUMMARY_MARKER,
  buildAdvisorySummaryRows,
  formatReviewLoopSummaryComment,
} from './summary.js';
import type { ReviewApprovalVerdict } from './approval.js';
import { builtInFalsePositiveEntries } from './false-positives.js';

describe('formatReviewLoopSummaryComment', () => {
  it('includes marker, disposition table, and ADR-036 note', () => {
    const body = formatReviewLoopSummaryComment({
      cyclesCompleted: 2,
      verdict: 'clean',
      reviewedSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      externalProvider: 'coderabbit',
      advisories: [
        {
          finding: {
            id: 'fp:rules:1',
            severity: 'low',
            blocking: false,
            summary: 'Rules violation on CHANGELOG',
          },
          disposition: 'Rejected',
          rationale: 'Known external-reviewer false positive.',
        },
      ],
    });

    expect(body).toContain(REVIEW_LOOP_SUMMARY_MARKER);
    expect(body).toContain('**External review:** coderabbit');
    expect(body).toContain('**Rejected**');
    expect(body).toContain('Do not re-run external review solely to clear advisories');
  });

  it('escapes pipe characters in table cells', () => {
    const body = formatReviewLoopSummaryComment({
      cyclesCompleted: 1,
      verdict: 'clean',
      externalProvider: 'coderabbit',
      advisories: [
        {
          finding: {
            id: 'a|b',
            severity: 'low',
            blocking: false,
            summary: 'summary | with pipe',
          },
          disposition: 'Deferred',
          rationale: 'rationale | note',
        },
      ],
    });
    expect(body).toContain('summary \\| with pipe');
  });

  const summaryFor = (verdict: ReviewApprovalVerdict, reviewedSha?: string) =>
    formatReviewLoopSummaryComment({ cyclesCompleted: 1, advisories: [], verdict, reviewedSha });

  it('names the reviewed SHA in the verdict line and says it is not approval', () => {
    const body = summaryFor('clean', 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678');

    expect(body).toContain('**Review verdict at `a1b2c3d`:** clean (0 blockers');
    expect(body).toContain(
      "_Merge readiness is Helm's approval record, which `helm/review` mirrors. This comment does not grant approval._",
    );
    expect(body).not.toMatch(/\bapproved\b|ready[ -]for|is ready/i);
    expect(body).not.toContain('**Result:**');
  });

  it('never calls a pass clean when its verdict is not clean', () => {
    const body = summaryFor('missing_evidence');

    expect(body).toContain('**Review verdict (head not confirmed):** not clean — missing_evidence');
  });
});

describe('buildAdvisorySummaryRows', () => {
  it('passes the current stage through to advisory disposition matching', () => {
    const advisory = {
      id: 'adv-1',
      severity: 'low' as const,
      blocking: false,
      summary: 'pair-spec-and-plan-files',
    };
    const rows = buildAdvisorySummaryRows(
      [advisory],
      [
        {
          title: 'Sequential artifact',
          pattern: 'pair-spec-and-plan-files',
          appliesTo: ['spec-draft', 'plan-draft'],
          rationale: 'Sequential artifact review.',
          matchesSummary: (summary) => summary.includes('pair-spec-and-plan-files'),
        },
      ],
      'code-review',
    );

    expect(rows[0]!.disposition).toBe('Deferred');
    expect(
      buildAdvisorySummaryRows([advisory], builtInFalsePositiveEntries(), 'spec-draft')[0],
    ).toMatchObject({
      disposition: 'Rejected',
    });
  });

  it('builds summary dispositions from structured finding metadata', () => {
    const advisory = {
      id: 'pair-spec-and-plan-files',
      severity: 'low' as const,
      blocking: false,
      summary: 'Sequential review concern',
    };

    expect(
      buildAdvisorySummaryRows([advisory], builtInFalsePositiveEntries(), 'spec-draft')[0],
    ).toMatchObject({
      disposition: 'Rejected',
    });
  });
});
