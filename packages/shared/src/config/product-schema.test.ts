import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CODEX_GITHUB_BLOCKING_SEVERITIES,
  DEFAULT_CODEX_GITHUB_CHECK_NAMES,
  ProductSchema,
} from './product-schema.js';
import { ProductConfigError, parseProductConfig } from './product-parser.js';

// Raw product object with kebab-case specialist IDs (ADR-022 canonical form).
const makeRawProduct = (specialists: Record<string, unknown>) => ({
  helm_version: '0',
  product: { slug: 'test-product', name: 'Test Product' },
  issue_tracker: {
    provider: 'github_projects',
    org: 'test-org',
    project_number: 1,
  },
  code_repos: [{ url: 'https://github.com/test-org/test', default_branch: 'main', role: 'app' }],
  knowledge_repo: { url: 'https://github.com/test-org/knowledge', default_branch: 'main' },
  workflow: { stages_enabled: ['discovery', 'released'] },
  specialists,
});

const KEBAB_SPECIALISTS = {
  'spec-writer': { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  'plan-writer': { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  implementer: { runtime: 'claude_code', model: 'claude-opus-4-7' },
  'code-reviewer': { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  'security-reviewer': { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  'test-reviewer': { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  'spec-remediator': { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  'plan-remediator': { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  'code-remediator': { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
};

const SNAKE_SPECIALISTS = {
  spec_writer: { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  plan_writer: { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  implementer: { runtime: 'claude_code', model: 'claude-opus-4-7' },
  code_reviewer: { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  security_reviewer: { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  test_reviewer: { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
  remediation: { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
};

describe('ProductSchema — specialist ID naming (ADR-022)', () => {
  it('accepts kebab-case specialist IDs', () => {
    const result = ProductSchema.safeParse(makeRawProduct(KEBAB_SPECIALISTS));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.specialists['spec-writer'].model).toBe('claude-sonnet-4-6');
      expect(result.data.specialists['code-reviewer'].runtime).toBe('claude_code');
    }
  });

  it('rejects snake_case specialist IDs at the schema level', () => {
    const result = ProductSchema.safeParse(makeRawProduct(SNAKE_SPECIALISTS));
    expect(result.success).toBe(false);
  });

  it('parseProductConfig surfaces an actionable kebab-case migration message', () => {
    const yaml = `
helm_version: "0"
product:
  slug: test-product
  name: Test Product
issue_tracker:
  provider: github_projects
  org: test-org
  project_number: 1
code_repos:
  - url: https://github.com/test-org/test-app
    default_branch: main
    role: app
knowledge_repo:
  url: https://github.com/test-org/test-knowledge
  default_branch: main
workflow:
  stages_enabled: [discovery, released]
specialists:
  spec_writer: { runtime: claude_code, model: claude-sonnet-4-6 }
  plan_writer: { runtime: claude_code, model: claude-sonnet-4-6 }
  implementer: { runtime: claude_code, model: claude-opus-4-7 }
  code_reviewer: { runtime: claude_code, model: claude-sonnet-4-6 }
  security_reviewer: { runtime: claude_code, model: claude-sonnet-4-6 }
  test_reviewer: { runtime: claude_code, model: claude-sonnet-4-6 }
  remediation: { runtime: claude_code, model: claude-sonnet-4-6 }
`.trim();

    expect(() => parseProductConfig(yaml)).toThrow(ProductConfigError);
    expect(() => parseProductConfig(yaml)).toThrow('kebab-case');
    expect(() => parseProductConfig(yaml)).toThrow("'spec_writer' → 'spec-writer'");
  });

  it('does not misfire the legacy check on Object.prototype keys', () => {
    // The legacy-key detection uses hasOwnProperty, so a specialist literally
    // named e.g. "toString" must not be mistaken for a snake_case legacy key.
    const yaml = `
helm_version: "0"
product:
  slug: test-product
  name: Test Product
issue_tracker:
  provider: github_projects
  org: test-org
  project_number: 1
code_repos:
  - url: https://github.com/test-org/test-app
    default_branch: main
    role: app
knowledge_repo:
  url: https://github.com/test-org/test-knowledge
  default_branch: main
workflow:
  stages_enabled: [discovery, released]
specialists:
  toString: { runtime: claude_code, model: claude-sonnet-4-6 }
`.trim();

    // It still fails (unknown specialist under .strict()), but NOT with the
    // kebab-case migration message — proving the prototype key didn't trip it.
    expect(() => parseProductConfig(yaml)).toThrow(ProductConfigError);
    expect(() => parseProductConfig(yaml)).not.toThrow('kebab-case');
  });
});

describe('ProductSchema — remediator specialists (ADR-024)', () => {
  it('accepts the 9-specialist kebab-case set including the remediators', () => {
    const result = ProductSchema.safeParse(makeRawProduct(KEBAB_SPECIALISTS));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.specialists['spec-remediator'].model).toBe('claude-sonnet-4-6');
      expect(result.data.specialists['plan-remediator'].runtime).toBe('claude_code');
      expect(result.data.specialists['code-remediator'].model).toBe('claude-sonnet-4-6');
    }
  });

  it('rejects the product when a remediator entry is missing', () => {
    const withoutPlanRemediator: Record<string, unknown> = { ...KEBAB_SPECIALISTS };
    delete withoutPlanRemediator['plan-remediator'];
    const result = ProductSchema.safeParse(makeRawProduct(withoutPlanRemediator));
    expect(result.success).toBe(false);
  });

  it('rejects the legacy `remediation` key at the schema level (.strict())', () => {
    const rest: Record<string, unknown> = { ...KEBAB_SPECIALISTS };
    delete rest['code-remediator'];
    const legacy = { ...rest, remediation: { runtime: 'claude_code', model: 'claude-sonnet-4-6' } };
    const result = ProductSchema.safeParse(makeRawProduct(legacy));
    expect(result.success).toBe(false);
  });

  it('parseProductConfig surfaces an actionable `remediation` → `code-remediator` message', () => {
    const yaml = `
helm_version: "0"
product:
  slug: test-product
  name: Test Product
issue_tracker:
  provider: github_projects
  org: test-org
  project_number: 1
code_repos:
  - url: https://github.com/test-org/test-app
    default_branch: main
    role: app
knowledge_repo:
  url: https://github.com/test-org/test-knowledge
  default_branch: main
workflow:
  stages_enabled: [discovery, released]
specialists:
  spec-writer: { runtime: claude_code, model: claude-sonnet-4-6 }
  plan-writer: { runtime: claude_code, model: claude-sonnet-4-6 }
  implementer: { runtime: claude_code, model: claude-opus-4-7 }
  code-reviewer: { runtime: claude_code, model: claude-sonnet-4-6 }
  security-reviewer: { runtime: claude_code, model: claude-sonnet-4-6 }
  test-reviewer: { runtime: claude_code, model: claude-sonnet-4-6 }
  spec-remediator: { runtime: claude_code, model: claude-sonnet-4-6 }
  plan-remediator: { runtime: claude_code, model: claude-sonnet-4-6 }
  remediation: { runtime: claude_code, model: claude-sonnet-4-6 }
`.trim();

    expect(() => parseProductConfig(yaml)).toThrow(ProductConfigError);
    // The `remediation` rename is a semantic ADR-024 change, NOT a kebab-case
    // fix — the message must reference ADR-024 and must not misframe it as kebab.
    expect(() => parseProductConfig(yaml)).toThrow('ADR-024');
    expect(() => parseProductConfig(yaml)).not.toThrow('kebab-case');
    expect(() => parseProductConfig(yaml)).toThrow("'remediation' → 'code-remediator'");
  });
});

describe('ProductSchema — extra_hints (ADR-023)', () => {
  const withHints = (hints: unknown) =>
    makeRawProduct({
      ...KEBAB_SPECIALISTS,
      'plan-writer': { ...KEBAB_SPECIALISTS['plan-writer'], extra_hints: hints },
    });

  it('parses when extra_hints is absent (field is optional)', () => {
    const result = ProductSchema.safeParse(makeRawProduct(KEBAB_SPECIALISTS));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.specialists['plan-writer'].extra_hints).toBeUndefined();
    }
  });

  it('parses a single valid hint', () => {
    const result = ProductSchema.safeParse(withHints(['Pin exact runtime dep versions.']));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.specialists['plan-writer'].extra_hints).toEqual([
        'Pin exact runtime dep versions.',
      ]);
    }
  });

  it('parses 5 valid hints preserving order', () => {
    const hints = ['one', 'two', 'three', 'four', 'five'];
    const result = ProductSchema.safeParse(withHints(hints));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.specialists['plan-writer'].extra_hints).toEqual(hints);
    }
  });

  it('parses exactly 20 hints (upper bound)', () => {
    const hints = Array.from({ length: 20 }, (_, i) => `hint ${i + 1}`);
    const result = ProductSchema.safeParse(withHints(hints));
    expect(result.success).toBe(true);
  });

  it('rejects an empty-string hint', () => {
    const result = ProductSchema.safeParse(withHints(['valid', '']));
    expect(result.success).toBe(false);
  });

  it('rejects a whitespace-only hint', () => {
    const result = ProductSchema.safeParse(withHints(['   \t\n  ']));
    expect(result.success).toBe(false);
  });

  it('stores hints trimmed of surrounding whitespace', () => {
    const result = ProductSchema.safeParse(withHints(['  padded hint  ']));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.specialists['plan-writer'].extra_hints).toEqual(['padded hint']);
    }
  });

  it('rejects a hint longer than 500 chars', () => {
    const result = ProductSchema.safeParse(withHints(['x'.repeat(501)]));
    expect(result.success).toBe(false);
  });

  it('accepts a hint of exactly 500 chars', () => {
    const result = ProductSchema.safeParse(withHints(['x'.repeat(500)]));
    expect(result.success).toBe(true);
  });

  it('rejects more than 20 hints', () => {
    const hints = Array.from({ length: 21 }, (_, i) => `hint ${i + 1}`);
    const result = ProductSchema.safeParse(withHints(hints));
    expect(result.success).toBe(false);
  });
});

describe('ProductSchema — readiness_gate (ADR-026)', () => {
  const withReadinessGate = (gate: unknown) => ({
    ...makeRawProduct(KEBAB_SPECIALISTS),
    workflow: { stages_enabled: ['discovery', 'released'], readiness_gate: gate },
  });

  it('defaults readiness_gate to skip when omitted', () => {
    const result = ProductSchema.safeParse(makeRawProduct(KEBAB_SPECIALISTS));
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.workflow.readiness_gate).toBe('skip');
  });

  it('accepts explicit warn and required', () => {
    for (const gate of ['warn', 'required'] as const) {
      const result = ProductSchema.safeParse(withReadinessGate(gate));
      expect(result.success).toBe(true);
      if (result.success) expect(result.data.workflow.readiness_gate).toBe(gate);
    }
  });

  it('rejects an unknown readiness_gate value', () => {
    const result = ProductSchema.safeParse(withReadinessGate('block'));
    expect(result.success).toBe(false);
  });
});

describe('ProductSchema — final_stage (ADR-032)', () => {
  const withFinalStage = (finalStage: unknown) => ({
    ...makeRawProduct(KEBAB_SPECIALISTS),
    workflow: { stages_enabled: ['discovery', 'released'], final_stage: finalStage },
  });

  it('defaults final_stage to released when omitted', () => {
    const result = ProductSchema.safeParse(makeRawProduct(KEBAB_SPECIALISTS));
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.workflow.final_stage).toBe('released');
  });

  it('accepts explicit merged and released', () => {
    for (const stage of ['merged', 'released'] as const) {
      const result = ProductSchema.safeParse(withFinalStage(stage));
      expect(result.success).toBe(true);
      if (result.success) expect(result.data.workflow.final_stage).toBe(stage);
    }
  });

  it('rejects a final_stage value outside the enum (e.g. a mid-workflow stage)', () => {
    const result = ProductSchema.safeParse(withFinalStage('code-review'));
    expect(result.success).toBe(false);
  });
});

describe('ProductSchema — native_state_map (ADR-035)', () => {
  const withNativeStateMap = (map: unknown) => ({
    ...makeRawProduct(KEBAB_SPECIALISTS),
    workflow: { stages_enabled: ['discovery', 'released'], native_state_map: map },
  });

  it('is optional — a product without a native_state_map parses (backward compatible)', () => {
    const result = ProductSchema.safeParse(makeRawProduct(KEBAB_SPECIALISTS));
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.workflow.native_state_map).toBeUndefined();
  });

  it('parses a map of workflow stages to non-empty state ids', () => {
    const map = { merged: 'state-merged-uuid', released: 'state-released-uuid' };
    const result = ProductSchema.safeParse(withNativeStateMap(map));
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.workflow.native_state_map).toEqual(map);
  });

  it('allows mapping any stage, not just merged/released', () => {
    const map = { 'code-review': 'state-in-review', 'in-development': 'state-in-dev' };
    const result = ProductSchema.safeParse(withNativeStateMap(map));
    expect(result.success).toBe(true);
  });

  it('rejects a key that is not a known workflow stage', () => {
    const result = ProductSchema.safeParse(withNativeStateMap({ 'not-a-stage': 'state-uuid' }));
    expect(result.success).toBe(false);
  });

  it('rejects an empty-string state id', () => {
    const result = ProductSchema.safeParse(withNativeStateMap({ merged: '' }));
    expect(result.success).toBe(false);
  });
});

describe('ProductSchema — review loop (ADR-036)', () => {
  const withReview = (review: unknown) => ({
    ...makeRawProduct(KEBAB_SPECIALISTS),
    review,
  });

  it('is optional — products without review parse', () => {
    const result = ProductSchema.safeParse(makeRawProduct(KEBAB_SPECIALISTS));
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.review).toBeUndefined();
  });

  it('defines early_loop.enabled as an explicit default-false boolean when review is present', () => {
    const result = ProductSchema.safeParse(withReview({ early_loop: {} }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.review?.early_loop).toEqual({ enabled: false });
    }
  });

  it('parses external provider, loop overrides, and adjudication config', () => {
    const result = ProductSchema.safeParse(
      withReview({
        external: {
          provider: 'coderabbit',
          defer_when_pending: false,
          resume_on_check_run: false,
          max_defer_sec: 900,
        },
        loop: {
          max_cycles: 3,
          adjudication: { enabled: false },
          stop_rule: { no_progress_cycles: 4 },
        },
      }),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.review?.external?.provider).toBe('coderabbit');
      expect(result.data.review?.external?.defer_when_pending).toBe(false);
      expect(result.data.review?.external?.resume_on_check_run).toBe(false);
      expect(result.data.review?.external?.max_defer_sec).toBe(900);
      expect(result.data.review?.loop?.max_cycles).toBe(3);
      expect(result.data.review?.loop?.adjudication?.enabled).toBe(false);
    }
  });

  it('parses early_loop enabled and defaults it to false when the section is present', () => {
    const defaulted = ProductSchema.safeParse(withReview({ early_loop: {} }));
    expect(defaulted.success).toBe(true);
    if (defaulted.success) {
      expect(defaulted.data.review?.early_loop?.enabled).toBe(false);
    }

    const enabled = ProductSchema.safeParse(withReview({ early_loop: { enabled: true } }));
    expect(enabled.success).toBe(true);
    if (enabled.success) {
      expect(enabled.data.review?.early_loop?.enabled).toBe(true);
    }
  });

  it('rejects non-boolean early_loop.enabled', () => {
    const result = ProductSchema.safeParse(withReview({ early_loop: { enabled: 'true' } }));
    expect(result.success).toBe(false);
  });

  it('parses optional review-adjudicator specialist (ADR-037)', () => {
    const result = ProductSchema.safeParse({
      ...makeRawProduct({
        ...KEBAB_SPECIALISTS,
        'review-adjudicator': { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
      }),
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.specialists['review-adjudicator']?.model).toBe('claude-sonnet-4-6');
    }
  });

  it('rejects adjudication enabled without review-adjudicator specialist', () => {
    const result = ProductSchema.safeParse(
      withReview({ loop: { adjudication: { enabled: true } } }),
    );
    expect(result.success).toBe(false);
  });

  it('accepts adjudication enabled when review-adjudicator is configured', () => {
    const result = ProductSchema.safeParse({
      ...makeRawProduct({
        ...KEBAB_SPECIALISTS,
        'review-adjudicator': { runtime: 'claude_code', model: 'claude-sonnet-4-6' },
      }),
      review: { loop: { adjudication: { enabled: true } } },
    });
    expect(result.success).toBe(true);
  });

  it('rejects unknown external providers', () => {
    const result = ProductSchema.safeParse(withReview({ external: { provider: 'unknown-bot' } }));
    expect(result.success).toBe(false);
  });

  it('parses external bugbot provider and strict provider config', () => {
    const result = ProductSchema.safeParse(
      withReview({
        external: {
          provider: 'bugbot',
          bugbot: {
            check_names: ['Bugbot / Review'],
            trusted_app_identities: ['bugbot'],
            blocking_severities: ['critical', 'high'],
          },
        },
      }),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.review?.external?.provider).toBe('bugbot');
      expect(result.data.review?.external?.bugbot).toEqual({
        check_names: ['Bugbot / Review'],
        trusted_app_identities: ['bugbot'],
        blocking_severities: ['critical', 'high'],
      });
    }
  });

  it('rejects unknown keys in review.external.bugbot', () => {
    const result = ProductSchema.safeParse(
      withReview({
        external: { provider: 'bugbot', bugbot: { unknown_flag: true } },
      }),
    );
    expect(result.success).toBe(false);
  });

  it('parses external coderabbit provider and strict provider config', () => {
    const result = ProductSchema.safeParse(
      withReview({
        external: {
          provider: 'coderabbit',
          coderabbit: {
            status_contexts: ['CodeRabbit'],
            trusted_identities: ['coderabbitai[bot]'],
            blocking_severities: ['critical', 'high'],
          },
        },
      }),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.review?.external?.provider).toBe('coderabbit');
      expect(result.data.review?.external?.coderabbit).toEqual({
        status_contexts: ['CodeRabbit'],
        trusted_identities: ['coderabbitai[bot]'],
        blocking_severities: ['critical', 'high'],
      });
    }
  });

  it('rejects unknown keys in review.external.coderabbit', () => {
    const result = ProductSchema.safeParse(
      withReview({
        external: { provider: 'coderabbit', coderabbit: { unknown_flag: true } },
      }),
    );
    expect(result.success).toBe(false);
  });

  it('parses external codex-github provider and applies its defaults', () => {
    const result = ProductSchema.safeParse(
      withReview({
        external: {
          provider: 'codex-github',
          codex_github: { trusted_identities: ['chatgpt-codex-connector[bot]'] },
        },
      }),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.review?.external?.provider).toBe('codex-github');
      expect(result.data.review?.external?.codex_github).toEqual({
        trusted_identities: ['chatgpt-codex-connector[bot]'],
        check_names: DEFAULT_CODEX_GITHUB_CHECK_NAMES,
        blocking_severities: [...DEFAULT_CODEX_GITHUB_BLOCKING_SEVERITIES],
      });
    }
  });

  it('rejects unknown keys in review.external.codex_github', () => {
    const result = ProductSchema.safeParse(
      withReview({
        external: { provider: 'codex-github', codex_github: { unknown_flag: true } },
      }),
    );
    expect(result.success).toBe(false);
  });

  it('rejects an unknown external provider', () => {
    const result = ProductSchema.safeParse(withReview({ external: { provider: 'codex' } }));
    expect(result.success).toBe(false);
  });

  it('rejects non-positive max_cycles', () => {
    const result = ProductSchema.safeParse(withReview({ loop: { max_cycles: 0 } }));
    expect(result.success).toBe(false);
  });

  it('accepts max_cycles_cumulative at or above max_cycles (ADR-042)', () => {
    const result = ProductSchema.safeParse(
      withReview({ loop: { max_cycles: 5, max_cycles_cumulative: 15 } }),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.review?.loop?.max_cycles_cumulative).toBe(15);
    }
  });

  it('leaves max_cycles_cumulative undefined when omitted (derived at read time)', () => {
    const result = ProductSchema.safeParse(withReview({ loop: { max_cycles: 5 } }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.review?.loop?.max_cycles_cumulative).toBeUndefined();
    }
  });

  it('rejects max_cycles_cumulative below max_cycles', () => {
    const result = ProductSchema.safeParse(
      withReview({ loop: { max_cycles: 5, max_cycles_cumulative: 4 } }),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(['review', 'loop', 'max_cycles_cumulative']);
    }
  });

  it('rejects max_cycles_cumulative below the default max_cycles', () => {
    // max_cycles defaults to 5 — the refinement must compare against the
    // defaulted value, not treat an omitted max_cycles as no lower bound.
    const result = ProductSchema.safeParse(withReview({ loop: { max_cycles_cumulative: 2 } }));
    expect(result.success).toBe(false);
  });

  it('rejects non-positive max_cycles_cumulative', () => {
    const result = ProductSchema.safeParse(withReview({ loop: { max_cycles_cumulative: 0 } }));
    expect(result.success).toBe(false);
  });

  it('accepts a positive integer pass_timeout_sec and nothing else (#175)', () => {
    const parsed = ProductSchema.safeParse(withReview({ loop: { pass_timeout_sec: 600 } }));
    expect(parsed.success && parsed.data.review?.loop?.pass_timeout_sec).toBe(600);
    for (const value of [0, -1, 1.5]) {
      expect(
        ProductSchema.safeParse(withReview({ loop: { pass_timeout_sec: value } })).success,
      ).toBe(false);
    }
  });

  it('rejects non-positive no_progress_cycles', () => {
    const result = ProductSchema.safeParse(
      withReview({ loop: { stop_rule: { no_progress_cycles: 0 } } }),
    );
    expect(result.success).toBe(false);
  });

  it('applies ADR-036 defaults for external and stop_rule when fields are omitted', () => {
    const result = ProductSchema.safeParse(
      withReview({
        external: { provider: 'coderabbit' },
        loop: { stop_rule: {} },
      }),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.review?.external?.defer_when_pending).toBeUndefined();
      expect(result.data.review?.external?.resume_on_check_run).toBeUndefined();
      expect(result.data.review?.external?.max_defer_sec).toBeUndefined();
      expect(result.data.review?.loop?.max_cycles).toBe(5);
      expect(result.data.review?.loop?.stop_rule?.no_progress_cycles).toBe(2);
    }
  });

  // Issue #85: Haystack was retired as an external review provider.
  it('rejects the retired haystack provider', () => {
    const result = ProductSchema.safeParse(withReview({ external: { provider: 'haystack' } }));
    expect(result.success).toBe(false);
  });

  it('rejects the retired review.external.haystack block', () => {
    const result = ProductSchema.safeParse(
      withReview({
        external: { provider: 'coderabbit', haystack: { major_is_blocking: true } },
      }),
    );
    expect(result.success).toBe(false);
  });

  it('rejects unknown keys in review.loop.stop_rule', () => {
    const result = ProductSchema.safeParse(
      withReview({
        loop: { stop_rule: { no_progress_cycles: 2, unknown_flag: true } },
      }),
    );
    expect(result.success).toBe(false);
  });
});

describe('ProductSchema — local AI reviewer', () => {
  const raw = (config: Record<string, unknown>) => ({
    ...makeRawProduct(KEBAB_SPECIALISTS),
    review: { external: { provider: 'local-ai-reviewer', local_ai_reviewer: config } },
  });
  it('defaults to Codex with a bounded ordinary review', () => {
    const result = ProductSchema.parse(raw({}));
    expect(result.review?.external?.local_ai_reviewer).toEqual({
      command: 'local-ai-reviewer.sh',
      backend: 'codex',
      timeout_sec: 900,
      mode: 'ordinary',
    });
  });
  it('accepts an operator command and HTTP backend without embedding credentials', () => {
    expect(
      ProductSchema.safeParse(
        raw({ command: 'review-wrapper', backend: 'http', timeout_sec: 120, mode: 'strict' }),
      ).success,
    ).toBe(true);
  });
  it('accepts opt-in knowledge artifact review and defaults it off (#120)', () => {
    const on = ProductSchema.parse(raw({ artifacts: { enabled: true, command: 'kw' } }));
    expect(on.review?.external?.local_ai_reviewer?.artifacts).toEqual({
      enabled: true,
      command: 'kw',
    });
    const empty = ProductSchema.parse(raw({ artifacts: {} }));
    expect(empty.review?.external?.local_ai_reviewer?.artifacts?.enabled).toBe(false);
    expect(
      ProductSchema.parse(raw({})).review?.external?.local_ai_reviewer?.artifacts,
    ).toBeUndefined();
  });
  it.each([
    { artifacts: { extra: 1 } },
    { artifacts: { command: ' ' } },
    { artifacts: { enabled: 'yes' } },
  ])('rejects invalid artifacts config %j', (config) => {
    expect(ProductSchema.safeParse(raw(config)).success).toBe(false);
  });
  it.each([
    { extra: true },
    { command: ' ' },
    { backend: 'other' },
    { mode: 'other' },
    { timeout_sec: 0 },
    { timeout_sec: -1 },
    { timeout_sec: 1.5 },
    { timeout_sec: 3601 },
  ])('rejects invalid config %j', (config) => {
    expect(ProductSchema.safeParse(raw(config)).success).toBe(false);
  });
});

describe('ProductSchema — specialists.<id>.timeout_sec (#118)', () => {
  const withTimeout = (timeout: unknown) =>
    makeRawProduct({
      ...KEBAB_SPECIALISTS,
      'plan-writer': { ...KEBAB_SPECIALISTS['plan-writer'], timeout_sec: timeout },
    });

  it('is optional and undefined when absent', () => {
    const result = ProductSchema.safeParse(makeRawProduct(KEBAB_SPECIALISTS));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.specialists['plan-writer'].timeout_sec).toBeUndefined();
    }
  });

  it('accepts a positive integer number of seconds', () => {
    const result = ProductSchema.safeParse(withTimeout(1800));
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.specialists['plan-writer'].timeout_sec).toBe(1800);
  });

  it.each([0, -5, 1.5, 7201, '600'])('rejects invalid value %p', (value) => {
    expect(ProductSchema.safeParse(withTimeout(value)).success).toBe(false);
  });
});

describe('ProductSchema — specialists.<id>.permissions (#119)', () => {
  const withPerms = (permissions: unknown, runtime = 'claude_code') =>
    makeRawProduct({
      ...KEBAB_SPECIALISTS,
      'spec-writer': { ...KEBAB_SPECIALISTS['spec-writer'], runtime, permissions },
    });

  it('is optional and undefined when absent', () => {
    const result = ProductSchema.safeParse(makeRawProduct(KEBAB_SPECIALISTS));
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.specialists['spec-writer'].permissions).toBeUndefined();
  });

  it('accepts add_dirs, scoped tools and gh_api_read_only', () => {
    const result = ProductSchema.safeParse(
      withPerms({
        add_dirs: ['/srv/context', 'C:\\ctx'],
        allowed_tools: [
          'Read',
          'Bash(pnpm test:*)',
          'Bash(git log --oneline:*)',
          'Bash(ghost run:*)',
          'mcp__srv__tool',
        ],
        gh_api_read_only: true,
      }),
    );
    expect(result.success).toBe(true);
  });

  it.each([
    [{ add_dirs: ['relative/dir'] }],
    [{ add_dirs: ['/srv/../etc'] }],
    [{ add_dirs: [''] }],
    [{ allowed_tools: ['Bash'] }],
    [{ allowed_tools: ['Bash(*)'] }],
    [{ allowed_tools: ['Bash(**)'] }],
    [{ allowed_tools: ['Bash(* *)'] }],
    [{ allowed_tools: ['Bash(:**)'] }],
    [{ allowed_tools: ['Bash()'] }],
    [{ allowed_tools: ['*'] }],
    [{ allowed_tools: ['Read,Write'] }],
    [{ allowed_tools: ['Read Bash'] }],
    [{ allowed_tools: ['Read Bash(gh pr merge:*)'] }],
    [{ allowed_tools: ['Read(a) Bash(b)'] }],
    [{ allowed_tools: ['Bash(unbalanced'] }],
    [{ allowed_tools: ['Bash(gh api:*)'] }],
    [{ allowed_tools: ['Bash(gh pr merge:*)'] }],
    [{ allowed_tools: ['Bash(/opt/homebrew/bin/gh pr merge:*)'] }],
    [{ allowed_tools: ['Bash(env GH_HOST=x gh pr merge:*)'] }],
    [{ allowed_tools: ['Bash(command gh issue close:*)'] }],
    [{ bypass: true }],
    [{ gh_api_read_only: 'yes' }],
  ])('rejects %j', (permissions) => {
    expect(ProductSchema.safeParse(withPerms(permissions)).success).toBe(false);
  });

  it('allows gh rules only with explicit allow_gh_mutations', () => {
    expect(
      ProductSchema.safeParse(
        withPerms({ allowed_tools: ['Bash(gh pr comment:*)'], allow_gh_mutations: true }),
      ).success,
    ).toBe(true);
  });

  it('rejects permissions on a codex specialist', () => {
    const raw = makeRawProduct({
      'spec-writer': { runtime: 'codex', model: 'm', permissions: { add_dirs: ['/x'] } },
      'plan-writer': { runtime: 'codex', model: 'm' },
      implementer: { runtime: 'codex', model: 'm' },
      'code-reviewer': { runtime: 'codex', model: 'm' },
      'security-reviewer': { runtime: 'codex', model: 'm' },
      'test-reviewer': { runtime: 'codex', model: 'm' },
      'spec-remediator': { runtime: 'codex', model: 'm' },
      'plan-remediator': { runtime: 'codex', model: 'm' },
      'code-remediator': { runtime: 'codex', model: 'm' },
    });
    expect(ProductSchema.safeParse(raw).success).toBe(false);
  });
});
