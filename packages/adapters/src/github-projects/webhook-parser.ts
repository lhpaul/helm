import { z } from 'zod';
import { parseArtifactBranch } from '@helm/shared';
import type { NormalizedEvent } from '../types.js';

// ── Context schema ────────────────────────────────────────────────────────────
// The webhook route bundles header + body into this shape before calling parseWebhook.

const WebhookContextSchema = z.object({
  eventType: z.string(),
  payload: z.unknown(),
});

// ── Event schemas (no .strict() — GitHub adds fields without notice) ──────────

const IssuesWebhookSchema = z.object({
  action: z.string(),
  issue: z.object({
    number: z.number().int().positive(),
    node_id: z.string(),
  }),
});

const IssueCommentWebhookSchema = z.object({
  action: z.literal('created'),
  comment: z.object({
    body: z.string(),
    user: z.object({ login: z.string() }).optional(),
  }),
  issue: z.object({
    number: z.number().int().positive(),
    pull_request: z.unknown().optional(),
  }),
  repository: z
    .object({
      name: z.string(),
      owner: z.object({ login: z.string() }),
    })
    .optional(),
});

// No .strict() — GitHub adds fields to pull_request objects without notice.
const PullRequestWebhookSchema = z.object({
  action: z.string(),
  /** `synchronize` only: the head before the push. */
  before: z.string().optional(),
  /** `labeled` and `unlabeled` only. */
  label: z.object({ name: z.string() }).optional(),
  /** `edited` only; `base` is set when the PR was re-targeted. */
  changes: z.object({ base: z.unknown().optional() }).optional(),
  pull_request: z.object({
    id: z.number().int().positive().optional(),
    number: z.number().int().positive().optional(),
    merged: z.boolean(),
    updated_at: z.string().optional(),
    base: z.object({ ref: z.string() }).optional(),
    head: z.object({
      ref: z.string(),
      sha: z.string().optional(),
      repo: z
        .object({
          name: z.string(),
          owner: z.object({ login: z.string() }),
        })
        .nullable()
        .optional(),
    }),
  }),
  repository: z
    .object({
      name: z.string(),
      owner: z.object({ login: z.string() }),
    })
    .optional(),
  sender: z.object({ login: z.string() }).optional(),
});

// No .strict() — GitHub adds fields to release objects without notice.
const ReleaseWebhookSchema = z.object({
  action: z.string(),
  release: z.object({ tag_name: z.string() }),
});

const CheckRunWebhookSchema = z.object({
  action: z.string(),
  check_run: z.object({
    name: z.string(),
    status: z.string().optional(),
    conclusion: z.string().nullable().optional(),
    head_sha: z.string(),
    app: z.object({ slug: z.string().optional(), name: z.string().optional() }).optional(),
    pull_requests: z
      .array(
        z.object({
          number: z.number().int().positive(),
          head: z.object({ ref: z.string().optional(), sha: z.string().optional() }).optional(),
        }),
      )
      .optional(),
  }),
  repository: z
    .object({
      name: z.string(),
      owner: z.object({ login: z.string() }),
    })
    .optional(),
});

// No .strict() — GitHub adds fields to review objects without notice.
const PullRequestReviewWebhookSchema = z.object({
  action: z.string(),
  review: z.object({
    state: z.string().optional(),
    commit_id: z.string().nullable().optional(),
    user: z.object({ login: z.string() }).optional(),
  }),
  pull_request: z
    .object({
      number: z.number().int().positive().optional(),
      head: z.object({ ref: z.string().optional(), sha: z.string().optional() }).optional(),
    })
    .optional(),
  repository: z
    .object({
      name: z.string(),
      owner: z.object({ login: z.string() }),
    })
    .optional(),
});

/** Exact check-run name allowlist — never substring-match provider identity. */
const BUGBOT_CHECK_NAMES = new Set([
  'bugbot',
  'bugbot / review',
  'cursor / bugbot',
  'cursor / bugbot review',
  'cursor bugbot',
]);

/**
 * Trusted Bugbot GitHub App identities (slug or display name).
 * Option B trust boundary: readiness requires provider-owned app identity,
 * not a human-readable check name alone.
 */
const BUGBOT_APP_IDENTITIES = new Set([
  'bugbot',
  'cursor',
  'cursor[bot]',
  'cursor bot',
  'cursor bugbot',
  'cursor-ai',
  'cursor-agent',
]);

const NonEmptyString = z.string().trim().min(1);

export type ExternalReviewWebhookTrustConfig = {
  bugbot?: {
    checkNames?: string[];
    trustedAppIdentities?: string[];
  };
  coderabbit?: {
    statusContexts?: string[];
    trustedIdentities?: string[];
  };
  codexGithub?: {
    trustedIdentities?: string[];
  };
};

const StatusWebhookSchema = z
  .object({
    id: z.number().int().optional(),
    sha: NonEmptyString,
    name: z.string().nullable().optional(),
    context: NonEmptyString,
    state: NonEmptyString,
    description: z.string().nullable().optional(),
    target_url: z.string().nullable().optional(),
    url: z.string().optional(),
    avatar_url: z.string().nullable().optional(),
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
    commit: z.unknown().optional(),
    branches: z.unknown().optional(),
    organization: z.unknown().optional(),
    installation: z.unknown().optional(),
    enterprise: z.unknown().optional(),
    sender: z.object({ login: NonEmptyString }).optional(),
    repository: z
      .object({
        name: NonEmptyString,
        owner: z.object({ login: NonEmptyString }),
      })
      .optional(),
  })
  .strict();

const DEFAULT_CODERABBIT_STATUS_CONTEXTS = new Set(['coderabbit']);
const DEFAULT_CODERABBIT_TRUSTED_IDENTITIES = new Set([
  'coderabbitai[bot]',
  'coderabbitai',
  'coderabbitai-pro[bot]',
]);

// `[bot]` only: the bare app slug is a registrable user login, and review-author
// matching is exact, so trusting it would accept a human-forged readiness signal.
const DEFAULT_CODEX_GITHUB_TRUSTED_IDENTITIES = new Set(['chatgpt-codex-connector[bot]']);

/**
 * The `Reviewed commit:` marker Codex puts on the root PR comment that closes a
 * run, with the SHA rendered inside backticks. Kept in sync with the classifier in
 * `@helm/orchestrator`'s `external-review/codex-github/root-comment.ts`;
 * duplicated rather than imported because the adapters package sits below the
 * orchestrator in the dependency graph.
 *
 * Only a **full** 40-hex SHA is accepted here. A pending external-review intent
 * is addressed by exact revision, so an abbreviated marker has nothing to match
 * against — those runs are picked up by the adapter on the next poll instead of
 * resuming from this webhook.
 */
const codexReviewedCommitPattern = (): RegExp =>
  /reviewed\s+commit\s*:?[^`\n]*`\s*([0-9a-f]{40})\s*`/gi;

/**
 * Drops fenced blocks, block quotes, and multi-backtick spans so a **quoted**
 * marker cannot emit readiness — single-backtick spans stay, since that is where
 * the SHA itself lives. Mirrors `stripBlockQuotedSpans` in the classifier.
 */
/**
 * Drops block quotes including GFM lazy continuations — a quote's paragraph
 * continues onto following non-blank lines that carry no `>`, so those render
 * as quoted too. Mirrors `stripBlockQuotes` in the classifier.
 */
function stripBlockQuotes(text: string): string {
  let inQuote = false;
  return text
    .split('\n')
    .map((line) => {
      if (/^ {0,3}>/.test(line)) {
        inQuote = true;
        return ' ';
      }
      if (line.trim().length === 0) {
        inQuote = false;
        return line;
      }
      return inQuote ? ' ' : line;
    })
    .join('\n');
}

/** Leading indentation in columns; a tab advances to the next multiple of four. */
function indentColumns(line: string): number {
  if (line.trim().length === 0) return 0;
  let col = 0;
  for (const ch of line) {
    if (ch === ' ') col += 1;
    else if (ch === '\t') col += 4 - (col % 4);
    else break;
  }
  return col;
}

/**
 * Removes indented code blocks (four columns or more, so a tab counts). Markdown
 * renders them as code while the parser would read them as prose, exposing a
 * marker. Mirrors `stripIndentedCode` in the classifier.
 */
function stripIndentedCode(text: string): string {
  return text
    .split('\n')
    .map((line) => (indentColumns(line) >= 4 ? ' ' : line))
    .join('\n');
}

/**
 * Removes fenced code blocks with CommonMark's length-aware closing rule — a
 * fence closes only on a same-character run at least as long as its opener, so
 * a short run cannot expose content Markdown still renders inside the block.
 * Mirrors `stripFencedBlocks` in the classifier.
 */
function stripFencedBlocks(text: string): string {
  let fence: { char: string; length: number } | null = null;
  return text
    .split('\n')
    .map((line) => {
      const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence !== null) {
        const current = fence;
        const trimmed = line.trim();
        // The closing fence is a run of the *same* character, at least as long
        // as the opener, and nothing else on the line. Testing only the leading
        // run accepts `` ```~~~ ``, which closes nothing — the content after it
        // stays fenced in the renderer while the parser would expose it.
        const closes =
          indentColumns(line) <= 3 &&
          trimmed.length >= current.length &&
          [...trimmed].every((ch) => ch === current.char);
        if (closes) fence = null;
        return ' ';
      }
      // An opener may carry an info string (`` ```ts ``); only the closer is bare.
      if (opener !== undefined) {
        fence = { char: opener[0]!, length: opener.length };
        return ' ';
      }
      return line;
    })
    .join('\n');
}

function stripBlockQuotedSpans(body: string): string {
  return stripBlockQuotes(stripIndentedCode(stripFencedBlocks(body)))
    .replace(/(`{2,})[\s\S]*?\1/g, ' ')
    .replace(/(?:`{2,}|~{3,})[\s\S]*$/, ' ');
}

function codexReviewedCommitFromComment(
  body: string,
  authorLogin: string | undefined,
  trustConfig?: ExternalReviewWebhookTrustConfig,
): string | null {
  const trustedLogins = normalizedSet(
    trustConfig?.codexGithub?.trustedIdentities,
    DEFAULT_CODEX_GITHUB_TRUSTED_IDENTITIES,
  );
  const login = authorLogin?.trim().toLowerCase() ?? '';
  if (!login || !trustedLogins.has(login)) return null;

  let sha: string | null = null;
  for (const match of stripBlockQuotedSpans(body).matchAll(codexReviewedCommitPattern())) {
    if (match[1]) sha = match[1].toLowerCase();
  }
  return sha;
}

function normalizedSet(values: string[] | undefined, fallback: Set<string>): Set<string> {
  const normalized = (values ?? [])
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
  return normalized.length > 0 ? new Set(normalized) : fallback;
}

/**
 * Maps a check run to an external review provider, or `null` when untrusted.
 * Requires both an exact check-name match and a provider-owned app identity —
 * a matching name from any other app is ignored (ADR-036 Option B).
 */
function providerFromTrustedCheckRun(
  name: string,
  appSlug?: string,
  appName?: string,
  trustConfig?: ExternalReviewWebhookTrustConfig,
): string | null {
  const normalizedName = name.trim().toLowerCase();
  const identities = [appSlug, appName]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim().toLowerCase());
  const bugbotCheckNames = normalizedSet(trustConfig?.bugbot?.checkNames, BUGBOT_CHECK_NAMES);
  if (bugbotCheckNames.has(normalizedName)) {
    const bugbotAppIdentities = normalizedSet(
      trustConfig?.bugbot?.trustedAppIdentities,
      BUGBOT_APP_IDENTITIES,
    );
    return identities.some((identity) => bugbotAppIdentities.has(identity)) ? 'bugbot' : null;
  }
  return null;
}

// ── Pure parser (handles issues.* and issue_comment.*) ───────────────────────

/**
 * Parses a GitHub webhook event into a Helm NormalizedEvent.
 *
 * Expects rawEvent to be { eventType: string, payload: unknown } —
 * constructed by the webhook route from X-GitHub-Event header + parsed body.
 *
 * Never throws — unrecognised or malformed payloads return { type: 'unknown' }.
 * projects_v2_item.* events are handled by GitHubProjectsAdapter.parseWebhook
 * which has access to the internal option/node-ID maps.
 */
export function parseGitHubWebhook(
  rawEvent: unknown,
  trustConfig?: ExternalReviewWebhookTrustConfig,
): NormalizedEvent {
  try {
    const ctx = WebhookContextSchema.safeParse(rawEvent);
    if (!ctx.success) return { type: 'unknown', raw: rawEvent };

    const { eventType, payload } = ctx.data;
    const timestamp = new Date().toISOString();

    if (eventType === 'issues') {
      const parsed = IssuesWebhookSchema.safeParse(payload);
      if (!parsed.success) return { type: 'unknown', raw: rawEvent };
      const { action, issue } = parsed.data;
      const externalId = `issue_${issue.number}`;

      if (action === 'opened') {
        return { type: 'item_created', externalId, timestamp };
      }
      if (action === 'closed') {
        return { type: 'item_updated', externalId, status: 'closed', timestamp };
      }
      if (action === 'reopened') {
        return { type: 'item_updated', externalId, status: 'open', timestamp };
      }
      return { type: 'unknown', raw: rawEvent };
    }

    if (eventType === 'issue_comment') {
      const parsed = IssueCommentWebhookSchema.safeParse(payload);
      if (!parsed.success) return { type: 'unknown', raw: rawEvent };
      if (parsed.data.issue.pull_request !== undefined) {
        const repo = parsed.data.repository;
        if (!repo) return { type: 'unknown', raw: rawEvent };

        // Codex closes a run with a root PR comment naming the commit it
        // reviewed — frequently the only terminal evidence a *clean* run
        // produces, since it may publish no review at all. Resume the deferred
        // intent from it on the same trust boundary the review webhook uses:
        // allowlisted author, pinned to an exact commit. A Codex comment never
        // parses as a structured human decision, so nothing is lost by taking
        // this branch first.
        const codexRevision = codexReviewedCommitFromComment(
          parsed.data.comment.body,
          parsed.data.comment.user?.login,
          trustConfig,
        );
        if (codexRevision) {
          return {
            type: 'external_review_ready',
            provider: 'codex-github',
            owner: repo.owner.login,
            repo: repo.name,
            prNumber: parsed.data.issue.number,
            targetRevision: codexRevision,
            timestamp,
          };
        }

        return {
          type: 'pull_request_comment_created',
          owner: repo.owner.login,
          repo: repo.name,
          prNumber: parsed.data.issue.number,
          body: parsed.data.comment.body,
          authorLogin: parsed.data.comment.user?.login ?? null,
          timestamp,
        };
      }
      return {
        type: 'comment_added',
        externalId: `issue_${parsed.data.issue.number}`,
        body: parsed.data.comment.body,
        timestamp,
      };
    }

    if (eventType === 'pull_request') {
      const parsed = PullRequestWebhookSchema.safeParse(payload);
      if (!parsed.success) return { type: 'unknown', raw: rawEvent };
      const { action, pull_request: pr } = parsed.data;
      const updatedAt = pr.updated_at ? { updatedAt: pr.updated_at } : {};
      if (action === 'closed' && pr.merged === true) {
        if (pr.id === undefined) return { type: 'unknown', raw: rawEvent };
        return {
          type: 'pull_request_merged',
          headRef: pr.head.ref,
          owner: parsed.data.repository?.owner.login ?? null,
          repo: parsed.data.repository?.name ?? null,
          prNumber: pr.number ?? null,
          pullRequestId: pr.id ?? null,
          ...updatedAt,
          timestamp,
        };
      }
      // A re-target changes the reviewed diff. Helm's own branches keep ignoring it.
      const retargeted =
        action === 'edited' &&
        parsed.data.changes?.base != null &&
        !pr.head.ref.startsWith('helm/');
      if (
        action === 'synchronize' ||
        retargeted ||
        ((action === 'opened' || action === 'reopened') && isEarlyDraftArtifactBranch(pr.head.ref))
      ) {
        return {
          type: 'pull_request_synchronized',
          headRef: pr.head.ref,
          owner: parsed.data.repository?.owner.login ?? null,
          repo: parsed.data.repository?.name ?? null,
          headOwner: pr.head.repo?.owner.login ?? null,
          headRepo: pr.head.repo?.name ?? null,
          prNumber: pr.number,
          headSha: pr.head.sha,
          senderLogin: parsed.data.sender?.login ?? null,
          ...(action === 'synchronize' && parsed.data.before ? { before: parsed.data.before } : {}),
          ...(retargeted && pr.base ? { newBaseRef: pr.base.ref } : {}),
          ...updatedAt,
          timestamp,
        };
      }
      const repository = parsed.data.repository;
      if (action === 'closed' && repository && pr.number !== undefined) {
        return {
          type: 'pull_request_closed',
          owner: repository.owner.login,
          repo: repository.name,
          prNumber: pr.number,
          headRef: pr.head.ref,
          ...updatedAt,
          timestamp,
        };
      }
      if (
        (action === 'labeled' || action === 'unlabeled') &&
        parsed.data.label &&
        repository &&
        pr.number !== undefined
      ) {
        return {
          type: action === 'labeled' ? 'pull_request_labeled' : 'pull_request_unlabeled',
          owner: repository.owner.login,
          repo: repository.name,
          prNumber: pr.number,
          headRef: pr.head.ref,
          headOwner: pr.head.repo?.owner.login ?? null,
          headRepo: pr.head.repo?.name ?? null,
          headSha: pr.head.sha,
          label: parsed.data.label.name,
          senderLogin: parsed.data.sender?.login ?? null,
          ...updatedAt,
          timestamp,
        };
      }
      return { type: 'unknown', raw: rawEvent };
    }

    if (eventType === 'release') {
      const parsed = ReleaseWebhookSchema.safeParse(payload);
      if (!parsed.success) return { type: 'unknown', raw: rawEvent };
      const { action, release } = parsed.data;
      // Only a published release ships items; drafted/edited/deleted/etc. are noise.
      if (action === 'published') {
        return { type: 'release_published', tag: release.tag_name, timestamp };
      }
      return { type: 'unknown', raw: rawEvent };
    }

    if (eventType === 'check_run') {
      const parsed = CheckRunWebhookSchema.safeParse(payload);
      if (!parsed.success) return { type: 'unknown', raw: rawEvent };
      const { action, check_run: checkRun } = parsed.data;
      if (action !== 'completed' || checkRun.status !== 'completed') {
        return { type: 'unknown', raw: rawEvent };
      }
      if (!['success', 'neutral'].includes(checkRun.conclusion ?? '')) {
        return { type: 'unknown', raw: rawEvent };
      }
      const provider = providerFromTrustedCheckRun(
        checkRun.name,
        checkRun.app?.slug,
        checkRun.app?.name,
        trustConfig,
      );
      if (!provider) return { type: 'unknown', raw: rawEvent };
      const pr = checkRun.pull_requests?.[0];
      // GitHub often omits pull_requests on check_run; still emit readiness so
      // the webhook route can match a pending intent by head SHA alone.
      return {
        type: 'external_review_ready',
        provider,
        owner: parsed.data.repository?.owner.login ?? null,
        repo: parsed.data.repository?.name ?? null,
        ...(pr?.number !== undefined ? { prNumber: pr.number } : {}),
        targetRevision: checkRun.head_sha,
        ...(pr?.head?.ref ? { headRef: pr.head.ref } : {}),
        timestamp,
      };
    }

    if (eventType === 'pull_request_review') {
      // Codex publishes no status or check run — it signals completion by
      // submitting a review. Option C trust applies: allowlist the review
      // author login, and only trust a review pinned to an exact commit.
      const parsed = PullRequestReviewWebhookSchema.safeParse(payload);
      if (!parsed.success) return { type: 'unknown', raw: rawEvent };
      const { action, review, pull_request: pr } = parsed.data;
      if (action !== 'submitted') return { type: 'unknown', raw: rawEvent };
      const trustedLogins = normalizedSet(
        trustConfig?.codexGithub?.trustedIdentities,
        DEFAULT_CODEX_GITHUB_TRUSTED_IDENTITIES,
      );
      const authorLogin = review.user?.login?.trim().toLowerCase() ?? '';
      if (!authorLogin || !trustedLogins.has(authorLogin)) {
        return { type: 'unknown', raw: rawEvent };
      }
      const commitId = review.commit_id?.trim();
      if (!commitId) return { type: 'unknown', raw: rawEvent };
      return {
        type: 'external_review_ready',
        provider: 'codex-github',
        owner: parsed.data.repository?.owner.login ?? null,
        repo: parsed.data.repository?.name ?? null,
        ...(pr?.number !== undefined ? { prNumber: pr.number } : {}),
        targetRevision: commitId,
        ...(pr?.head?.ref ? { headRef: pr.head.ref } : {}),
        timestamp,
      };
    }

    if (eventType === 'status') {
      // Option B still applies to generic statuses. Option C: allowlist exact
      // CodeRabbit status context + sender login (statuses have no check app).
      const parsed = StatusWebhookSchema.safeParse(payload);
      if (!parsed.success) return { type: 'unknown', raw: rawEvent };
      const { state, context, sha, sender } = parsed.data;
      if (!['success', 'failure', 'error'].includes(state)) {
        return { type: 'unknown', raw: rawEvent };
      }
      const statusContexts = normalizedSet(
        trustConfig?.coderabbit?.statusContexts,
        DEFAULT_CODERABBIT_STATUS_CONTEXTS,
      );
      if (!statusContexts.has(context.trim().toLowerCase())) {
        return { type: 'unknown', raw: rawEvent };
      }
      const trustedLogins = normalizedSet(
        trustConfig?.coderabbit?.trustedIdentities,
        DEFAULT_CODERABBIT_TRUSTED_IDENTITIES,
      );
      const senderLogin = sender?.login?.trim().toLowerCase() ?? '';
      if (!senderLogin || !trustedLogins.has(senderLogin)) {
        return { type: 'unknown', raw: rawEvent };
      }
      return {
        type: 'external_review_ready',
        provider: 'coderabbit',
        owner: parsed.data.repository?.owner.login ?? null,
        repo: parsed.data.repository?.name ?? null,
        targetRevision: sha,
        timestamp,
      };
    }

    return { type: 'unknown', raw: rawEvent };
  } catch {
    // Never throw — catch any unexpected runtime error
    return { type: 'unknown', raw: rawEvent };
  }
}

function isEarlyDraftArtifactBranch(headRef: string): boolean {
  const parsed = parseArtifactBranch(headRef);
  return parsed?.kind === 'spec' || parsed?.kind === 'plan';
}
