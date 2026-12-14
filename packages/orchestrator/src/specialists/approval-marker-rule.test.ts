import { describe, expect, it } from 'vitest';
import type { Product } from '@helm/shared';
import { APPROVAL_MARKER_RULE } from './approval-marker-rule.js';
import { buildImplementerParams } from './implementer.js';
import { buildRemediationParams } from './remediation.js';
import { buildEarlyRemediatorPrompt } from './early-remediator.js';
import { buildSpecRemediatorPrompt } from './spec-remediator.js';
import { buildPlanRemediatorPrompt } from './plan-remediator.js';
import { buildReviewerParams } from './reviewer-fanout.js';
import { buildReviewAdjudicatorParams } from './review-adjudicator.js';

const specialist = { runtime: 'claude_code' as const, model: 'm' };
const product: Product = {
  helm_version: '0',
  product: { slug: 'test', name: 'Test' },
  issue_tracker: {
    provider: 'github_projects',
    org: 'o',
    project_number: 1,
    custom_field_name: 'Helm Stage',
  },
  code_repos: [{ url: 'https://github.com/o/r', default_branch: 'main', role: 'app' }],
  knowledge_repo: { url: 'https://github.com/o/k', default_branch: 'main' },
  workflow: {
    stages_enabled: ['code-review'],
    designer_gate: 'skip',
    qa_gate: 'skip',
    readiness_gate: 'skip',
    final_stage: 'released',
  },
  specialists: {
    'spec-writer': specialist,
    'plan-writer': specialist,
    implementer: specialist,
    'code-reviewer': specialist,
    'security-reviewer': specialist,
    'test-reviewer': specialist,
    'spec-remediator': specialist,
    'plan-remediator': specialist,
    'code-remediator': specialist,
    'review-adjudicator': specialist,
  },
};
const PR_URL = 'https://github.com/o/r/pull/1';

describe('approval-marker rule (#175)', () => {
  it('states that only the server writes the marker and when readiness may be reported', () => {
    expect(APPROVAL_MARKER_RULE).toContain('`ready-for-human-review`');
    expect(APPROVAL_MARKER_RULE).toContain('`helm/review`');
    expect(APPROVAL_MARKER_RULE).toContain(
      "only when Helm's approval record is `success` for the PR's current head and latest generation",
    );
  });

  it.each([
    ['implementer', () => buildImplementerParams('HLM-1', product, '/tmp/ws', '# Plan').prompt],
    [
      'code-remediator',
      () => buildRemediationParams('HLM-1', product, '/tmp/ws', PR_URL, new Map()).prompt,
    ],
    ['early remediator', () => buildEarlyRemediatorPrompt('spec', 'HLM-1', product, 'a', 'f')],
    ['spec remediator', () => buildSpecRemediatorPrompt('HLM-1', product, 'a', 'f')],
    ['plan remediator', () => buildPlanRemediatorPrompt('HLM-1', product, 'a', 'f')],
    ...(['code', 'security', 'test'] as const).map(
      (kind) =>
        [
          `${kind} reviewer`,
          () => buildReviewerParams(kind, 'HLM-1', product, '/tmp/ws', PR_URL).prompt,
        ] as [string, () => string],
    ),
    [
      'review adjudicator',
      () => buildReviewAdjudicatorParams('HLM-1', product, '/tmp/ws', PR_URL, new Map()).prompt,
    ],
  ])('is part of the %s prompt', (_name, build) => {
    expect(build()).toContain(APPROVAL_MARKER_RULE);
  });
});
