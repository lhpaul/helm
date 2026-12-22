# Changelog

All notable changes to Helm will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Reviews in the dashboard (#174, part 3 of 3).** Each product has a "Reviews" tab next to the
  board. It lists the PRs reviewed on request with their link, last outcome, last reviewed commit and
  usage; each one has a page with its approval and passes. The board leaves them out.
  `scripts/ensure-review-labels.sh` also creates `helm:review`. `AGENT.md`, `docs/review-labels.md`
  and `docs/local-dev.md` explain how to request a review, who may do it and the two endpoints; the
  manual local reviewer stays as a fallback.
- **Reviews of PRs made outside the workflow (#174, part 2 of 3).** Adding the `helm:review` label to
  an open PR of any registered code repo, or `POST /api/reviews` with its URL, makes Helm review it:
  one findings-only pass per request, new head, new base or human decision, never two at once. Helm
  keeps a review item per PR (`kind: 'review'`), with no tracker issue, stage change or push. A
  request counts only for the label application it came from: whoever added the label needs write
  permission, checked again before each pass and before approving. Forks, `helm/*` and `release/*`
  branches are refused. A clean pass goes through the server-owned approval marker (#175). On these
  PRs, `helm:accept-finding` and product-decision comments work for writers of the PR's repo. New
  endpoint `GET /api/products/:slug/reviews`; `GET /api/products/:slug/items` leaves review items out
  unless `?kind=all`. Workflow operations on a review item answer `409`.
- **Findings-only review pass for PRs made outside the workflow (#174, part 1 of 3).** The
  orchestrator exports `runReviewItemPass`: it runs the internal reviewers, the external reviewer
  once (no deferral or outbox entry) and the adjudicator on a PR's exact `<base>...<head>` range,
  then always upserts the review summary with the reviewed SHA and an outcome of `clean`,
  `needs_fixes`, `unavailable` or `superseded`. It never remediates or pushes, takes no stage
  transition and never writes the review-loop ledger. Reviewer and adjudicator prompts get the PR
  title and body as data, `REVIEW.md`, `strategy.md` and an ADR index; there is no spec. Nothing
  calls the pass yet. Shared code gains default-preserving options (`pushPatches`, `prContext`,
  `stopOnHeadChange`) and `adjudicateFindings`, extracted from the remediation pass; tracked-item
  reviews behave as before.
- **Review approval in the dashboard (#175, part 3 of 3).** The item view shows, for each pull
  request, the approval state, the reviewed commit, the failure reason and whether a GitHub update is
  still pending. `docs/review-labels.md` documents the status and label rules and how to make
  `helm/review` a required check (a signal, not the approval gate); `docs/local-dev.md` documents the
  approvals endpoint and the token permission.
- **Server-owned review approval marker (#175, part 2 of 3).** The API keeps one approval record
  per pull request under `HELM_DATA_DIR/review-approvals/` and mirrors it to GitHub: the
  `helm/review` commit status, the `ready-for-human-review` label (applied only by Helm, removed
  when another account adds it) and an `**Approval:**` line in the review summary comment. Every
  review request queues a new generation; new pushes, pass deadlines (`review.loop.pass_timeout_sec`,
  default 10800 seconds), restarts and expired external-review waits end pending or failed, never
  approved. New endpoint `GET /api/approvals/:owner/:repo/:number`; item views list `approvals`.
  The GitHub token needs permission to write commit statuses.
- **Review verdict for the server-owned approval marker (#175, part 1 of 3).**
  The review loop result now carries `approval` (verdict and reviewed head) and
  accepts optional `onReviewHead` / `onBeforeOwnPush` callbacks. Nothing reads
  the verdict yet: Helm does not write `helm/review` or the
  `ready-for-human-review` label in this change, and review behaviour is the
  same.
- Specialist prompts state that agents never apply that label or set that
  status, and may report a PR as ready only from Helm's approval record.

### Changed

- `AGENT.md`: agents report a PR as ready for human review only from Helm's approval record for its
  current head, and that record replaces the agent-observed `RESULT=clean` as Helm Dev's merge
  condition (#175). PRs made outside the workflow get a record only when `helm:review` requests their
  review (#174); without one, their merges go to the owner.
- Approval is stricter than the loop's job status: only a clean verdict on the current PR head
  passes. An external reviewer whose blockers are all suppressed (accepted or known false positive)
  counts as clean. A head left unreviewed by the code-reviewer's last mechanical push gets a new
  pass (#175).
- The review-loop summary comment now gives a review verdict for the reviewed
  commit instead of `Result: clean`, and says that it does not grant approval.

## [0.2.0] - 2026-11-24

### Upgrade notes

- **`HELM_API_TOKEN` is now required (#160, ADR-045) — BREAKING for
  operators.** Every `/api/*` route (reads and writes) and the `GET /ws`
  upgrade require `Authorization: Bearer <HELM_API_TOKEN>`. `GET /health` and
  the signed webhooks (`/api/webhooks/github`, `/api/webhooks/linear`) are
  unchanged. The API **fails closed**: with `HELM_API_TOKEN` unset, blank or
  shorter than 32 characters it starts, logs an error naming the variable and
  answers `401` on every protected route. The Vite dev proxy adds the header
  from `HELM_API_TOKEN` in the `pnpm dev` shell.
  **Upgrade steps:** (1) generate a token (`openssl rand -hex 32`) and store
  it in the secrets manager; (2) add the `HELM_API_TOKEN=op://…` line to the
  product's private `sync-env` input (see `apps/api/.env.example`) and
  regenerate `apps/api/.env`; (3) restart the API; (4) export
  `HELM_API_TOKEN` in the shell that runs `pnpm dev`; (5) add
  `-H "Authorization: Bearer $HELM_API_TOKEN"` to every `curl`/script call to
  `/api/*` except webhooks, reads included. Webhooks and `/health` watchdogs
  need no change; keep any public ingress restricted to `/api/webhooks/*` and
  `/health` as defense in depth. **Opt-out/rollback:**
  `HELM_API_AUTH=disabled` turns the check off (startup warning); use it only
  after confirming that any public ingress only serves `/api/webhooks/*` and
  `/health` (or sits behind an authenticated proxy) and that the API is not
  reachable through a non-loopback `HELM_API_HOST` bind (move it back to
  loopback or firewall the port first). See `docs/local-dev.md`
  ("API authentication").

### Added

- **Cost per backlog item (#151, ADR-046):** every agent session now leaves a
  usage record (tokens, reported cost or explicit unknown, duration, stage,
  specialist, runtime) on its job file, and two read-only routes aggregate them:
  `GET /api/products/:slug/items/:externalId/usage` (with per-stage breakdown)
  and `GET /api/products/:slug/usage?from=&to=&groupBy=item|stage|month`, plus
  `pnpm --filter @helm/api usage -- <slug> [externalId]` for a table. Unknown is
  never zero: Codex reports tokens but no USD, so its cost is `null` and totals
  carry `sessionsUnknown`; nothing is estimated from tokens. Review rounds come
  from the job's `cyclesCompleted`. Additive: no migration (older jobs are
  reported as `jobsNotInstrumented`), no new variables, no dependency or
  workflow change; the routes sit behind the existing `HELM_API_TOKEN`.
  `AgentResult` gains an optional `usage`; `totalCostUsd` is unchanged and now
  documented as non-authoritative.

- **Estimated USD from tokens (#168, ADR-047):** the usage aggregates
  (`GET …/usage`, per item and per period, and the `usage` script) gain a
  separate, labelled `estimatedCostUsd` block computed at read time from the
  recorded tokens and a versioned per-model price table of public list prices
  (`apps/api/src/services/usage-price-table.ts`, source URL and date per
  entry). It has its own denominator, counts why sessions could not be
  estimated (`notEstimatedReasons`, never `0` for unknown) and never changes or
  mixes with `costUsd`. Nothing is stored on the record; no new dependency,
  variable or migration.

### Security

- **Operator token on the API (#160, ADR-045) — BREAKING for operators:**
  every `/api/*` route (reads and writes) and the `GET /ws` upgrade now
  require `Authorization: Bearer <HELM_API_TOKEN>`, compared in constant time.
  `GET /health` and the signed webhooks (`/api/webhooks/github`,
  `/api/webhooks/linear`) are unchanged. Failures answer
  `401 {"error":"Unauthorized"}` with `WWW-Authenticate: Bearer`. The #162
  origin guard still runs first. The API **fails closed**: with
  `HELM_API_TOKEN` unset, blank or shorter than 32 characters it starts, logs
  an error naming the variable and answers `401` on every protected route, so
  updating without the token breaks the dashboard and operator `curl` while
  webhooks keep advancing items. The Vite dev proxy adds the header from
  `HELM_API_TOKEN` in the `pnpm dev` shell (never exposed to the browser);
  Turbo passes `HELM_API_TOKEN` and `HELM_API_AUTH` through to `dev`.
  **Upgrade steps:** (1) generate a token (`openssl rand -hex 32`) and store
  it in the secrets manager; (2) add the `HELM_API_TOKEN=op://…` line to the
  product's private `sync-env` input (see `apps/api/.env.example`) and
  regenerate `apps/api/.env`; (3) restart the API; (4) export
  `HELM_API_TOKEN` in the shell that runs `pnpm dev`; (5) add
  `-H "Authorization: Bearer $HELM_API_TOKEN"` to every `curl`/script call to
  `/api/*` except webhooks, reads included. Webhooks and `/health` watchdogs
  need no change; keep any public ingress restricted to `/api/webhooks/*` and
  `/health` as defense in depth. **Opt-out/rollback:**
  `HELM_API_AUTH=disabled` turns the check off (startup warning); use it only
  after confirming that any public ingress only serves `/api/webhooks/*` and
  `/health` (or sits behind an authenticated proxy) and that the API is not
  reachable through a non-loopback `HELM_API_HOST` bind (move it back to
  loopback or firewall the port first). See `docs/local-dev.md`
  ("API authentication").

## [0.1.0] - 2026-11-17

### Added

- **Ensure review merge-gate labels (#128):** `scripts/ensure-review-labels.sh`
  creates the `ready-for-human-review` label when missing (idempotent, never
  edits or deletes existing labels; `--repo`, `--dry-run`). Documented in
  `docs/review-labels.md`. Gate behavior is unchanged.

- **External review on knowledge-repo spec/plan PRs (#120):** opt-in
  `review.external.local_ai_reviewer.artifacts` (`enabled`, optional `command`)
  runs local-ai-reviewer from the early artifact loop on knowledge-repo PRs, with
  a `REVIEW.md` preflight for the Codex backend (`review_md_missing`). Without the
  opt-in, artifact PRs get internal review only instead of running the companion
  in the wrong checkout. Implementation PRs are unchanged.

- **Per-specialist Claude permissions (#119):** optional
  `specialists.<id>.permissions` (`add_dirs`, `allowed_tools`,
  `gh_api_read_only`) applied per spawn via `--add-dir` / `--allowedTools` /
  `--disallowedTools`, with no reliance on global CLI settings. Opt-in, no
  bypass, gh mutations need explicit `allow_gh_mutations`. Helm now also
  guarantees `USER`/`LOGNAME` in the Claude runtime env.

- **Configurable specialist timeout (#118):** optional `specialists.<id>.timeout_sec`
  in `product.yaml` (1–7200 s) overrides the per-spawn timeout, so long
  spec/plan writers on Claude no longer get cut at the 5 min runtime default.
  Omitted keeps the previous defaults (documented in `docs/product-config.md`).

- On-demand `local-ai-reviewer` external provider using the ADF companion with
  Codex by default, bounded execution and exact current-head evidence validation.

- **Mechanical review-scope gates (ADR-044, LEA-110):** fan-out lists the PR's
  changed paths and injects a computed §4 skip when none are schema/migration
  files. Off-diff `Contract drift §4` findings are demoted to INFO (including
  HIGH) before `shouldRemediate()`. Subsequent review passes freeze brand-new
  quality themes to LOW/INFO and instruct the adjudicator to DEFER them instead
  of AUTO_REMEDIATE.

- **Early-loop: do not demand impl tests on docs drafts (LEA-110):** built-in
  false-positive `missing required test coverage` for `spec-draft` /
  `plan-draft`, plus `draftArtifactKind` on reviewer fan-out so the test
  reviewer prompt reviews AC testability instead of requiring `apps/*` test
  files on knowledge PRs.

- **Operator accept-finding marker (ADR-043 §4):** a maintainer with write access can
  dismiss one non-conflict finding by commenting `<!-- helm:accept-finding -->` with a
  finding title, severity, and rationale on the impl PR. Matching reviewer findings are
  demoted to INFO before the remediation gate and matching external blockers become
  advisories with disposition `Accepted` (which ADR-036 §5 defined but v1 never set).
  Only MEDIUM and below can be accepted — CRITICAL/HIGH stay on the adjudication path.
  Authorization, storage, and re-dispatch mirror the ADR-037 product-decision path;
  accepts are item-scoped and re-read every cycle, so one posted mid-run lands on the
  next pass.

- **Trusted Codex GitHub clean terminal signal (#96, ADR-036 addendum 2026-08-18):** closes the gap the `codex-github` provider shipped with — Codex publishes no check run and no commit status and does not always submit a review, so a genuinely clean PR sat `deferred` until `max_defer_sec` expired the intent. Helm now reads the PR's **root comments** authored by a trusted Codex identity as a second evidence channel: a comment carrying a `Reviewed commit:` marker naming the revision under review is terminal evidence (abbreviated SHAs match by prefix), and is the signal a clean run actually produces. A `clean` verdict now requires evidence that is attributable, head-pinned, terminal, and parseable as a pass — everything else fails to be clean in one of three ways. A reaction-only response is **absent** — Helm reads reactions from no provider. An untrusted author, a stale review or summary, and a draft (`PENDING`) review are **dropped**: they reach Helm and produce no record, so the loop simply stays deferred. Only a dismissed review, a missing Codex cloud environment, an exhausted usage limit, a SHA-pinned response Helm cannot parse, and a failed root-comment read are **ranked as unavailable** and return `skipped`. When evidence disagrees, blocking always wins whatever its age; then a failed root-comment read, which is _missing_ evidence and so cannot be silently overridden by a clean review (and is the one unavailability with no timestamp to rank); otherwise the newest wins, and on an exact timestamp tie the less-clean side does. Both unavailability notices are dated records, so neither outlives the condition it reported — a quota notice stays on the PR forever, and ranking it as a sticky flag would have kept a PR that once hit its limit from ever reading clean again. Unavailability wording is read only outside quoted spans, and a multi-backtick or 3+-tilde run suppresses the _unavailability_ classification specifically (the terminal verdicts still resolve), because a Codex review of the classifier quotes the phrases it matches on. The `Reviewed commit:` marker is parsed from unquoted prose only, failing closed on an unclosed delimiter: quoting one — in a fence, a block quote, a multi-backtick span, or an unterminated opener — and following it with approval prose would otherwise let a single trusted comment forge clean evidence for the current head. Findings in a summary comment follow the inline severity rules: an explicit blocker or a P0/P1 label blocks, a P2/P3-only summary lands on the advisory list. Each unavailability names its cause through the `providerReason` added by #94, so a quota stop is distinguishable from a misconfiguration in the `external_repeated_skip` escalation. A trusted root comment whose marker names a **full** 40-hex SHA resumes a deferred intent from the `issue_comment` webhook, alongside the existing `pull_request_review` / `submitted` path; an abbreviated marker cannot address an intent matched by exact revision, so those runs are picked up on the next poll. Adds `packages/orchestrator/src/external-review/codex-github/root-comment.ts`. **The default reviewer is unchanged** — the dogfood product still runs `provider: coderabbit`, since #96 requires the signal to be dogfooded on a real PR with validation evidence captured before the switch.

- **Codex GitHub external review provider (ADR-036):** `review.external.provider` now accepts `codex-github`, alongside `bugbot` and `coderabbit`. Unlike both existing providers, Codex publishes no check run or commit status — it signals completion by **submitting a PR review** — so readiness is "a review authored by a trusted identity exists for the exact target revision", and a deferred review resumes from the `pull_request_review` (`submitted`) webhook, which the GitHub webhook route and parser now accept. New `review.external.codex_github` config block (`trusted_identities`, `check_names`, `blocking_severities`, defaulting to the `chatgpt-codex-connector` app, `Codex`/`Codex Review`/`codex`, and `critical`/`high`). Findings map from Codex's P-scale (`P0 → critical` … `P3 → low`); an unlabeled comment is treated as `high` rather than the mid default the other adapters use, since Codex only posts what it considers high-priority — an unparsed label must not silently demote a blocker. A `CHANGES_REQUESTED` review blocks even with no surviving inline finding, and a `DISMISSED` review is skipped rather than read as clean. When no review has landed for the revision the adapter returns `deferred`/`analysis_pending` (not `skipped`), because with no pending signal to poll, waiting is the only way the verdict is ever picked up. Only a **submitted** review is read as the verdict: GitHub's reviews endpoint exposes a reviewer's draft (`PENDING`, `submitted_at: null`) and a draft carries no inline comments, so selecting one would fall through to `clean` and forge a passing verdict for an unreviewed revision — drafts keep the loop deferring. Review-**author** matching is exact; check-run **app** identity matching ignores the `[bot]` suffix, since the app record carries the bare slug and is not user-settable. `codex-github` is supported but **not recommended as a product's default provider**: Codex publishes no check run or status, and a run that finds nothing can end as a 👍 reaction rather than a submitted review, which leaves a genuinely clean PR deferred until its intent expires. Adds `packages/orchestrator/src/external-review/codex-github/**` and `apps/api/src/services/codex-github-review-loader.ts`; the per-provider loader wiring in `dispatch-scheduler.ts` moves into the exported `externalReviewDepsForProduct` helper. Codex reviews are not automatic — the repo needs _Automatic reviews_ enabled in Codex settings, or an `@codex review` comment on the PR.

- **Cumulative cross-dispatch review-loop budget (#65, ADR-042):** ADR-036's `max_cycles` and `no_progress_cycles` were per-dispatch, so every manual re-dispatch reset them and an item could run dozens of review/remediation cycles without ever escalating (observed on LEA-192). Remediation passes are now counted in a durable per-item ledger (`ItemState.reviewLoopLedger`, written by `ItemStore.updateReviewLoopLedger`) keyed by lane — `code-review`, `spec-draft`, `plan-draft` — so a draft-artifact loop never spends the implementation PR's budget. New optional `review.loop.max_cycles_cumulative` (default `max_cycles * 3`, validated `>= max_cycles`) escalates with the new `max_cycles_cumulative` stop-rule reason, checked before the per-dispatch `max_cycles`. The `no_progress` streak and its `bestBlockerCount` baseline are carried across dispatches on the same ledger, so a re-dispatch can no longer launder a stalled loop; that path keeps the existing `no_progress` reason and says in the message when the streak spanned dispatches. Ledger writes are monotonic (`cyclesTotal` clamped with `max`, `bestBlockerCount` with `min`) and best-effort — a failed write logs and continues rather than aborting a run that already pushed remediation commits.
- **Review-loop escalations post to the PR on every stop-rule exit:** `max_cycles` and `no_progress` escalations previously returned only in the job result, while external-provider and adjudication escalations posted the `<!-- helm:review-loop-escalation -->` comment. All stop-rule escalations now post it, and each one appends a single item-history event (ordinary cycle ticks do not).

- **Reviewer disagreement policy (#64):** the knowledge repo's `false-positives.md` is now the tie-breaker surface for opposing reviewer CRITICAL/HIGH findings. Catalogued adjudications that apply to the current stage are injected into the review-adjudicator and code-remediator prompts as a data-only block (JSON inside opaque delimiters, backticks neutralized). The adjudicator must defer the catalogued side of an opposing pair — keeping the non-catalogued fix as **AUTO** instead of re-opening it as a `product_decision` — and the remediator must never revert code the other side of a catalogued entry depends on. This closes the LEA-109 EP#8/EP#9 oscillation, where remediation flipped a least-privilege connection split back and forth across cycles.

- **Review adjudicator secure-default policy (#73):** the adjudicator prompt now directs generic trust/security conflicts toward the clearly safer default (allowlist, fail closed, least privilege, strict validation, no open redirect) as AUTO remediation with a visible PR recommendation, while preserving explicit human overrides and keeping product-specific origins/allowlists out of Helm core.

- **Opt-in early artifact review loop (#71):** products can set `review.early_loop.enabled: true` to route `spec-draft` and `plan-draft` artifact PRs through the existing ADR-036 reviewer/remediation loop before operator-authored remediation is required. The flag defaults off, so existing products keep the current operator-triggered `spec-remediator` / `plan-remediator` flow and explicit-feedback requirement. The false-positive catalog now includes Helm sequential-artifact patterns such as `pair-spec-and-plan-files` for draft review disposition.

- **Review adjudicator (ADR-037):** optional `review-adjudicator` specialist runs between reviewer fan-out and `code-remediator`, synthesizing conflicting verdicts into a unified remediation plan. Escalates with `adjudication_conflict` when product or documentation decisions remain (`HUMAN_REQUIRED`). Configured via `specialists.review-adjudicator` and `review.loop.adjudication.enabled` (defaults on when the specialist is present). Backward compatible — products without the specialist keep the legacy direct-to-remediator path.
- **Review loop stop-rule hardening (ADR-037):** `no_progress` now compares against the best (lowest) CRITICAL/HIGH blocker count seen in the loop run, detecting oscillation when remediation reverts prior fixes. Remediation failures retry once after recovery to `code-review` before the loop returns a terminal error.

- **Review loop remediation recovery (#63):** when a remediation pass fails after the item entered `remediation`, the orchestrator best-effort transitions back to `code-review` (`triggeredBy: specialist:remediation-recovery`) so the item stays re-dispatchable without manual stage repair.
- **Impl PR synchronize webhook re-dispatch:** GitHub `pull_request` `synchronize` events on `helm/impl/<id>` branches schedule `reviewer-fanout` when the item is in `code-review` (skips silently when a job is already running or the stage differs). Ignores pushes from `helm-bot` so remediation commits do not retrigger the loop. New `pull_request_synchronized` normalized event (includes `senderLogin`); shared `scheduleItemDispatch` helper in `apps/api/src/services/dispatch-scheduler.ts`.

### Changed

- **Generic product slugs in `sync-env` and env templates (#146):**
  `pnpm sync-env -- <product>` now accepts any slug that matches
  `^[a-z0-9][a-z0-9-]*$` (at most 64 characters) instead of a fixed list, and
  rejects anything else, plus the reserved `example`, before calling
  1Password. Existing `apps/api/.env.<product>` inputs keep working with the
  same command; no migration is needed. `apps/api/.env.example` now documents
  a generic product block with placeholder `op://<vault>/<item>/<field>`
  references. Test fixtures and a `.gitignore` comment no longer carry private
  product detail; ignored patterns are unchanged.

- **Consolidate `externalId` validation in `@helm/shared` (#129, TD-001):**
  `EXTERNAL_ID_REGEX` and `isValidExternalId()` now live once in
  `@helm/shared`; `apps/api` and `@helm/orchestrator` reuse them instead of
  keeping local copies of the regex. No behavior change: same accepted and
  rejected values, same error messages and API contracts.

- Disable CodeRabbit automatic reviews and use the local reviewer terminal signal
  in the contributor review loop (#108).

- **Catalogued suppression now runs on code PRs, capped at MEDIUM (ADR-043 §1, amends
  ADR-041 §4):** `false-positives.md` already documented `Applies to: code-review`, but
  the transform only ran in `early-artifact` mode, so a catalogued pattern could not stop
  a code-review remediation. It now runs in both modes. On a code PR only MEDIUM/LOW/INFO
  are demoted — ADR-041 §4 declined this entirely for fear of a heuristic match clearing a
  real security HIGH, and the severity cap is what preserves that. `early-artifact` stays
  uncapped. **Operator note:** a product with an existing catalogue entry gets this
  behavior on upgrade with no config change.

- **Sticky theme groups for test fidelity (ADR-043 §2, amends ADR-038 §2):** a title
  matching `e2e-coverage`, `expo-router`, `maestro`, or `unit-smoke` now fingerprints as
  the group id alone, so a "Expo Router runtime" ask in one cycle and a "Maestro flow" ask
  in the next stop reading as different findings and `no_progress` fires on schedule.
  Deliberately coarse: all test-fidelity findings on a PR collapse to one fingerprint.

- **Unresolved sticky findings injected into the remediator and adjudicator prompts
  (ADR-043 §3):** a finding open in two or more cycles of a lane is rendered as a
  data-only block with its cycle count, plus the policy that a previously "Applied"
  sticky finding was not applied and that rewriting a unit test does not answer an
  end-to-end ask. Internal and external lanes stay separate (ADR-038 §3).

- **Test-reviewer severity contract (ADR-043 §5):** findings must cite the acceptance
  criterion they map to or be filed at LOW/INFO, and a request for a higher-fidelity test
  artifact than the AC requires (real device, e2e harness, framework runtime) is capped at
  LOW unless an AC names it.

- **BREAKING — impl PR merge now lands items in `merged`, not `released` (ADR-032):** the `helm/impl/<id>` PR-merge webhook (`ARTIFACT_STAGE_MAP.impl`) now transitions items to the new `merged` stage instead of `released`, and the direct `code-review → released` state-machine edge is **removed** (the path is now `code-review → merged → released`). Consumers reading an item's `currentStage` will see a new `merged` value, and `released` now means _shipped to users_ rather than _PR merged_. Items reach `released` only via the new release trigger (the `POST /api/items/:id/release` endpoint or the `release.published` webhook — see **Added**). **Migration: grandfather.** Existing items already at `released` are **not** migrated — there is no migration script; the change is forward-only (only new impl merges land in `merged`). Accepted tradeoff: pre-H5 `released` items are indistinguishable from truly-shipped ones. A regression test confirms `ItemStore` leaves existing `released` items untouched.

  BREAKING CHANGE: a merged `helm/impl/<id>` PR now transitions the item to `merged` (was `released`); the `code-review → released` edge is removed. No data migration is performed — items already in `released` stay there and are not reclassified as `merged`. Update any consumer that treats `released` as "the impl PR merged" to check for `currentStage === 'merged'` instead; `released` now means "shipped to users".

- **Centralized API HTTP error mapping + path-param validation (ADR-031):** the error-class→HTTP-status mapping and the `externalId` / `jobId` path-param checks that were hand-rolled (with minor divergence) across `items.ts`, `dispatch.ts`, `rollback.ts`, and `jobs.ts` now live in a single helper, `apps/api/src/lib/http-errors.ts`. **Not breaking — response bytes are unchanged**; every existing route test passes unmodified.
  - `validateExternalId(value)` / `validateJobId(value)` return a discriminated union `{ ok: true, value } | { ok: false, response: { body, status: 400 } }`; routes destructure and either use `value` or return the 400 payload. The `externalId` validator folds in the explicit `'.'` / `'..'` defense-in-depth check that three of the four routes already had (a no-op for the regex, which rejects leading dots anyway — `items.ts` simply gains it for free).
  - `mapErrorToResponse(error, extras?)` recognises the four canonical error classes — `ItemNotFoundError → 404`, `ItemAlreadyExistsError → 409`, `StageMismatchError → 400`, `WorkflowTransitionError → 422` — returning each error's own `.message` (byte-identical to the strings the routes built by hand), plus an unknown → `500` catch-all with **no `error.message` leak**. Route handlers re-throw on `status === 500` so unrecognised errors keep flowing to Hono's default handler (preserving the existing 500 bytes). The optional `extras` record merges structured fields (`details` / `missing_context` / `runningJobId`) into the body — a forward-compatibility hook (the canonical `error` field always wins); today those bodies are still emitted inline (Zod parse failures, the readiness-gate `422`, the concurrency `409`), and those route-specific status codes that don't map to a known class stay inline by design.
  - Excluded: `webhooks.ts` (returns `c.body(null, 401)` for signature failures by design — no JSON leak of internal state) and `products.ts` (Zod `.refine()`-based validation, a different surface). The `EXTERNAL_ID_REGEX` (`services/types.ts`) and `JOB_ID_REGEX` (`services/job-store.ts`) constants keep their current homes; the helpers import them. New `apps/api/src/lib/http-errors.test.ts` covers the helpers directly (every class mapping, the unknown→500 catch-all, the `extras` merge, and the validator happy/error paths).

- **Codex runtime hardened for Codex CLI 0.136.x (ADR-028):** `CodexRuntime` was re-verified against Codex CLI **0.136.0** (the prior implementation already used the `codex exec --json` subcommand — there was no `--print` migration to do) and two robustness deltas were applied. The runtime now pins the agent's working root with `-C <workdir>` (authoritative over the spawn `cwd`, which is kept as a fallback) and feeds the prompt over **stdin** instead of as a positional argument, so large specialist prompts (e.g. spec-writer pulling README + AGENTS.md/CLAUDE.md) can't hit the OS `ARG_MAX` limit. The `acceptEdits → workspace-write` / `bypassPermissions → bypass` sandbox mapping from ADR-021 is **preserved** (the runtime does not unconditionally bypass the sandbox). The 0.136 JSONL schema is locked by real-capture fixtures (`__fixtures__/codex/exec-success-0.136.jsonl`, `turn-failed-0.136.jsonl`); the parser tolerates the new `file_change` item type and the added `command_execution.aggregated_output`/`status` fields, and the `finalOutput` error propagation still surfaces `turn.failed`. **Breaking (config/host requirement):** Helm now requires **Codex CLI ≥ 0.136.0** on the host running the `codex` runtime — older CLIs (`< 0.133`, the `--print` shape) are no longer supported. No `product.yaml` change; deployments on `claude_code` are unaffected.

- **Code-reviewer validates schema diffs against the `CLAUDE.md` §4 contract (ADR-027):** the `code` reviewer's prompt (`buildReviewerParams`, kind=`code`) gains a "Contract validation" subsection. When a diff touches schema definitions, migrations, or entity-type declarations, the reviewer opens the target repo's `CLAUDE.md`, locates its data-model section (heading matching `## 4.` / `### 4.` / `## Data model` / `## Schema` / `## Domain model`), and compares every column / type / enum value / JSONB key / RLS clause / convention to the diff. Each divergence is emitted as a `**HIGH** · Contract drift §4 · <table>.<column>` finding with a concrete fix, so it routes to the code-remediator through the existing `shouldRemediate` gate (ADR-025) with no wiring change. Surfaced by LEA-104, where 13+ §4-drift findings (column renames, type mismatches, JSONB key types) slipped past six reviewer-fanout rounds and were only caught post-merge by Haystack. Backward-compatible: a product whose `CLAUDE.md` has no data-model section, or a diff with no schema impact, skips contract validation with no spurious findings. `REVIEW_MD_FORMAT` documents `Contract drift §4` as a recognised category; the security and test reviewers are unchanged. Pure prompt change — no `product.yaml` field, no structured schema format.

- **BREAKING — `remediation` specialist renamed to `code-remediator` (Session H2, ADR-024):** the code-review remediator's `product.yaml` key moves from `remediation` to `code-remediator` so all three remediators form a `*-remediator` family. `SpecialistsSchema` grows from seven to nine entries (adds `spec-remediator`, `plan-remediator`, `code-remediator`); the "all specialists share one runtime" constraint now spans all nine. The `remediation` **workflow stage** is unchanged. Legacy `remediation:` keys are detected before schema validation and rejected with an actionable rename message (mirrors ADR-022). Migration: `operations/migrations/2026-06-01-remediator-naming.md`.

- **Per-specialist `extra_hints` (Session H4):** `extra_hints` (optional, per specialist) in `product.yaml` — list of reminders injected as a `## Hints` section into the specialist's prompt for that product. Targets patterns the specialist tends to miss for a specific product (e.g. version pinning, formatter conventions). See ADR-023.
  - Schema: optional `extra_hints: string[]` on `SpecialistSchema` (each hint 1–500 chars, max 20 per specialist).
  - Helper: `buildExtraHintsSection` in `packages/orchestrator/src/specialists/extra-hints.ts` renders the section (empty string when unset), preserving YAML order.
  - Injected into all five specialist prompt builders: spec-writer, plan-writer, implementer, reviewer-fanout (the single builder serving the code/security/test reviewers), and remediation. Each reviewer reads its own `extra_hints` independently.
- **Codex runtime (Session H1):** `CodexRuntime` runs specialists via the OpenAI Codex CLI as a structural sibling of `ClaudeCodeRuntime`, so a product can run against the ChatGPT subscription (~$0 marginal) instead of metered Claude API billing. See ADR-021.
  - `CodexRuntime` / `CodexSession` in `packages/orchestrator/src/runtimes/codex.ts` — spawns `codex exec --json --skip-git-repo-check`, parses the JSONL event stream (`item.completed` → `agent_message`/`command_execution`; `turn.completed`/`turn.failed` as the terminal verdict), and reuses the same one-shot/timeout/cancel contract as `ClaudeCodeRuntime`. Discovery findings for Codex CLI v0.133.0 are documented in a header comment.
  - Permission mapping: `acceptEdits` → `--sandbox workspace-write`; `bypassPermissions` → `--dangerously-bypass-approvals-and-sandbox`. Verified in discovery that `codex exec` runs bash autonomously with no interactive approval prompts, so every specialist (including the implementer) is supported.
  - Cost: subscription runs emit no USD figure, so `AgentResult.totalCostUsd` is `0` — meaning "covered by the ChatGPT subscription", not free in absolute terms.
  - Env scrubbing: `OPENAI_API_KEY`, `CODEX_API_KEY`, and `CODEX_ACCESS_TOKEN` are stripped from the subprocess env (alongside the existing `GITHUB_TOKEN`/`GH_TOKEN`) so the agent can't exfiltrate them and so subscription auth (`~/.codex/auth.json`) is used. The shared `buildSubprocessEnv`/`SubprocessLike`/`SpawnFn`/`defaultSpawn` primitives were extracted to `packages/orchestrator/src/runtimes/_env.ts` with a parameterized scrub-key list.
  - Schema: `SpecialistSchema.runtime` enum widened to `'claude_code' | 'codex'`. Existing `product.yaml` files are unchanged (still `claude_code`).
  - Factory: `createRuntimeForProduct` now routes on the configured runtime. Constraint for H1 — the dispatcher creates one runtime per dispatch, so all specialists in a product must share the same runtime; per-specialist (hybrid) runtimes are deferred to H3.
- **Linear adapter (Session 20):** Helm can now track issues in Linear as an alternative to GitHub Projects, enabling the first Linear-tracked pilot.
  - `LinearAdapter` in `packages/adapters/src/linear/` — implements `IssueTrackerAdapter` in full: `ensureSubStages` (creates `helm:*` labels in the configured Linear team), `getItem`, `listItems`, `setSubStage` (swaps `helm:*` labels atomically), `setStatus`, `comment`, `parseWebhook`, and `registerWebhook` (no-op; webhook configured manually in Linear UI per ADR-020).
  - Auth: raw `Authorization: {api_key}` header without `Bearer` prefix — Linear PATs are rejected by `@linear/sdk` and `linear-mcp@1.2.0` because they add the prefix; the adapter uses `fetch` directly with the raw key.
  - `externalId` = Linear `identifier` (e.g. `MOM-123`); adapter maintains an `identifier → UUID` cache for GraphQL mutations.
  - `verifyLinearSignature` — HMAC-SHA256 verification for the `Linear-Signature` header (raw hex, no `sha256=` prefix).
  - `POST /api/webhooks/linear` route — mirrors the GitHub route: signature check, `item_created` → store, `item_updated` with `subStage` → transition, `comment_added` → no-op.
  - `getIssueTrackerAdapter()` factory in `apps/api/src/services/index.ts` — dispatches to `GitHubProjectsAdapter` or `LinearAdapter` based on `product.issue_tracker.provider`; `getGitHubAdapter()` kept for backward compatibility.
  - `IssueTrackerSchema` discriminated union updated: `LinearTrackerSchema` now has `api_key_env`, `team_key`, `webhook_secret_env` (removed old `workspace` / `label_prefix` fields that were pre-draft stubs).

- **Remediation gate (Session 19c):** After the parallel reviewer fan-out, Helm parses severity findings and, when the security or test reviewer reports a CRITICAL or HIGH finding, runs a remediation agent that applies mechanical fixes before the item waits for human merge.
  - `parseFindings(reviewBody)` and the `Findings` type (`{ critical, high, medium, low, info }`) — count `**SEVERITY** ·` tags in a `review.md` body. Robust to surrounding markdown; bare bold (without the `·` separator) is not counted.
  - `ReviewerResult` extended with `findings?` and `commentBody?` — both populated only when a comment was posted, so downstream code can gate on severity and reuse the exact review text.
  - `shouldRemediate(results)` — returns true iff a `security` or `test` reviewer carries `findings.critical > 0 || findings.high > 0`. The code-reviewer is excluded (it already pushes its own fixes per ADR-018); MEDIUM/LOW/INFO never trigger remediation.
  - `remediation.ts` specialist mirroring the implementer: `buildRemediationParams(externalId, product, workspacePath, prUrl, findingsByKind)` injects the security/test review bodies and instructs the agent to write `remediation.md` (Applied/Deferred sections) without committing or pushing; `handleRemediationResult(...)` reads `remediation.md`, pushes via `pushReviewerPatches` as `helm-bot`, appends the commit SHA to the PR comment, and posts it. `REMEDIATION_TIMEOUT_MS` is 15 min (between reviewer 10 min and implementer 20 min). The GitHub token never enters the agent subprocess.
  - `pushReviewerPatches` gained an optional `commitMessage`; remediation passes `chore(remediation): apply fixes for {externalId}` while the code-reviewer keeps its default message.
  - Dispatcher `reviewer-fanout` branch wires the gate: no high findings → item stays in `code-review` (waits for human merge); otherwise `code-review → remediation`, run the agent, then `remediation → code-review` on success. Cost is summed across fan-out + remediation, duration is the max (parallel wall-clock); reviewers are not re-run after remediation, and a remediation failure leaves the item in `remediation`.
  - ADR-019: documents the sec/test-only gate, composite single-Job dispatch, no-reviewer-re-run decision, and gated severities. Opened as PR against the knowledge repo.

- **Real reviewer prompts and code-reviewer push (Session 19b):** Reviewer agents now produce structured findings with severity tags; the code-reviewer can apply mechanical fixes directly to the impl branch.
  - `REVIEW_MD_FORMAT` — canonical `review.md` structure shared across all three reviewer prompts. Each finding carries a `**SEVERITY** ·` tag (followed by a space; `CRITICAL | HIGH | MEDIUM | LOW | INFO`) parseable by the 19c remediation gate. Matches the agent-hq severity-tag convention for zero-translation compatibility.
  - Three real domain-focused prompts in `buildReviewerParams`: **code** (code quality, conventions, anti-patterns, applies mechanical fixes), **security** (injection, auth, secrets, input validation — comment-only), **test** (coverage vs spec ACs, edge cases, test quality — comment-only). All include the spec (if available) and the full `REVIEW_MD_FORMAT` template.
  - `fetchSpecForPlan` called best-effort in `fanoutReviewers` before provisioning workspaces; spec injected into all three reviewer prompts as `## Spec` context. Null return or fetch error → graceful fallback (reviewers run without spec context).
  - `pushReviewerPatches({ externalId, codeRepo, workspacePath, githubToken })` — new helper in `code-workspace.ts`. Stages all changes, commits as `helm-bot` (`chore(review): apply code-reviewer patches for {externalId}`), pushes fast-forward to the remote impl branch. Returns `{ pushed: false }` when workspace is clean (no-op). Token sanitized from all error paths.
  - `handleReviewerResult` wires the push for `kind === 'code'` only: push is attempted before posting the PR comment; if patches were applied, the commit SHA is appended to the comment body. Push failure is non-fatal — comment is still posted, result carries `status: 'error'` and `commentPosted: true`.
  - ADR-018: documents the review format, domain focus decisions, spec injection approach, and single-pusher rationale. Opened as PR against the knowledge repo.

- **Reviewer fan-out foundation (Session 19a):** Helm can now run code, security, and test reviewers in parallel on the open implementation PR when an item reaches `code-review`.
  - `findCodePRUrl({ codeRepo, externalId, githubToken })` — queries `gh pr list` for the open `helm/impl/{externalId}` PR; returns null if not found (GitHub is source of truth, not ItemState).
  - `postPRComment({ prUrl, body, githubToken })` — posts a review comment on the implementation PR as the orchestrator (token never enters agent subprocess).
  - `fanoutReviewers(externalId, product, prUrl, githubToken, runtime)` — provisions three isolated workspaces (one per reviewer kind), spawns code/security/test reviewers in parallel via `Promise.allSettled`, reads each `review.md` produced by the agent, posts it as a PR comment, cleans up all workspaces in `finally`. Single-pusher invariant: only the `code-reviewer` may commit+push patches (TODO 19b); security and test reviewers are comment-only by design.
  - `STAGE_TO_SPECIALIST['code-review'] = 'reviewer-fanout'` — the dispatcher now routes items in `code-review` to the reviewer fan-out. The item stays in `code-review` during the entire fan-out; the remediation gate (Session 19c) decides the next move based on findings severity.
  - `DispatchResult` aggregation: `costUsd` = sum of all reviewer costs; `durationMs` = max of reviewer durations (parallel wall-clock).
  - ADR-017: documents fan-out design decisions. Opened as PR against the knowledge repo.

- **Close release loop (Session 18):** The pipeline is now completable end-to-end — Helm can take an item from `discovery` all the way to `released` without manual intervention.
  - **State machine:** `code-review` now lists `released` as a valid next stage (alongside `in-development` and `remediation`). Previously `released` was unreachable from any automated path.
  - **`ArtifactBranchKind`** extended from `'spec' | 'plan'` to `'spec' | 'plan' | 'impl'`. `parseArtifactBranch` now recognises `helm/impl/{externalId}` branches with the same traversal/injection guards applied to spec and plan branches.
  - **Webhook `pull_request_merged` handler** replaced the previous two-way handling (`spec→spec-ready` | `plan→plan-ready`) with an exhaustive three-way `Record<ArtifactBranchKind, WorkflowStage>` map (`spec→spec-ready`, `plan→plan-ready`, `impl→released`); impl merges use `triggeredBy: 'webhook:code-repo'` while spec/plan retain `'webhook:knowledge-repo'`. TypeScript enforces exhaustiveness at compile time.
  - **Implementer PR body** corrected: "advance the item to **code-review**" → "advance the item to **released**". When the code-repo PR is merged, the webhook now transitions directly to `released`.
  - ADR-016: documents the close-release-loop design decisions. Opened as PR against the knowledge repo.

- **Task ingestion into spec-writer (Session 17):** The spec-writer now reads the issue title and description from the tracker and injects them as a `## Task` section at the top of its prompt, so it specifies the real task rather than inventing a placeholder.
  - `NormalizedItem.body?: string` — optional field added to the tracker-agnostic `NormalizedItem` type. GitHub Issues expose a body; trackers with no description leave it `undefined`.
  - `GET_PROJECT_ITEMS` GraphQL query extended with `body` in the `... on Issue` fragment. `GitHubIssueContent.body: string` added to the GraphQL type. `normalizeItem` in `GitHubProjectsAdapter` propagates `body` to the `NormalizedItem`.
  - `buildSpecWriterPrompt(externalId, product, task?, context?)` — new optional `task?: { title: string; body?: string }` parameter (3rd, before `context`). When present, a `## Task` section is injected and the instruction says "based on the task described above". Missing/empty body falls back to "(no description provided)". When absent, the prompt is unchanged (backward-compatible).
  - `buildSpecWriterParams` passes `task` through to the prompt builder.
  - `DispatchOptions.fetchTask?: (externalId) => Promise<{ title; body? } | null>` — injectable fetch function (same pattern as `transition`). Called best-effort in the spec-writer branch; `null` return or any thrown error → graceful fallback (spec written without `## Task`).
  - `apps/api` `dispatch.ts`: `fetchTask` wired from `getGitHubAdapter().getItem(externalId)`, mapping `NormalizedItem` → `{ title, body }`. Wrapped in best-effort `try/catch` returning `null` on any failure.
  - ADR-015: documents the fetch-at-dispatch decision (Approach B vs persist-at-creation A), the injected-function decoupling pattern, `NormalizedItem.body`, graceful degradation, and spec-only ingestion scope. Opened as PR against the knowledge repo.

- **Implementer hardening (Session 16b):** Robustness and verification improvements on top of the Session 16a implementer foundation.
  - _Transition order fix:_ `provisionCodeWorkspace` now runs **before** the `plan-ready → in-development` transition. A clone/network failure leaves the item in `plan-ready` (re-dispatchable) rather than stuck in `in-development` with no agent and no workspace to clean up. The in-development transition still fires before the agent is spawned, preserving the "work in progress" signal.
  - _Auto-verification prompt:_ `buildImplementerPrompt` instructs the agent to locate test and lint commands (from `AGENT.md`, `CLAUDE.md`, `README.md`, `package.json`, `Makefile`), run them, and not finish until they pass. If green is unachievable the agent must report what is failing, whether it is pre-existing, and what was attempted — not claim success with failing tests.
  - _Timeout increase:_ `IMPLEMENTER_TIMEOUT_MS` raised from 15 to 20 minutes (exported constant) to accommodate test-run time within the implementation phase.
  - _`implementer.test.ts`:_ Dedicated unit tests for `buildImplementerParams` (prompt content, auto-verification instructions, `permissionMode`, model, timeout) and `handleImplementerResult` (success, no publishOpts, agent error/cancelled, no changes, PR failure, transition failure with prUrl preserved).
  - ADR-014: documents the auto-verification-by-prompt decision (including the explicit deferral of an orchestrator-level gate) and the provisioning-before-transition refinement. Opened as PR against the knowledge repo.

- **Implementer execution foundation (Session 16a):** Helm can now spawn an agent to write production code from an approved plan. When an item reaches `plan-ready`, the `implementer` specialist: (1) fetches `plans/{externalId}.md` from the knowledge repo, (2) transitions the item to `in-development`, (3) shallow-clones the primary code repo into an isolated temp directory on the `helm/impl/{externalId}` branch, (4) spawns Claude Code with `bypassPermissions` and a 15-minute timeout, (5) commits and force-pushes all changes as `helm-bot`, opens an idempotent PR, and (6) transitions to `code-review`. GITHUB_TOKEN is scrubbed from the agent subprocess env — the token is used only by the orchestrator for workspace provisioning and PR creation.
- `provisionCodeWorkspace` / `openCodePR` in `@helm/orchestrator` — `code-workspace.ts` provides two composable helpers: shallow-clone + branch-create, and stage-all + commit + push + idempotent-PR. Both share `buildAuthenticatedUrl` / `sanitizeToken` from the new `git-helpers.ts` module.
- `git-helpers.ts` in `@helm/orchestrator` — extracted `RunGit`, `RunGh`, `defaultRunGit`, `defaultRunGh`, `buildAuthenticatedUrl`, `sanitizeToken` from `spec-publisher.ts` into a shared module. `spec-publisher.ts` re-exports `RunGit`/`RunGh` for backward compatibility.
- `fetchPlanForImplementer` in `fetch-product-context.ts` — fetches `plans/{externalId}.md` from the knowledge repo (mirror of `fetchSpecForPlan`; same 32,000-char cap, same traversal guard, null on 404).
- `@helm/shared` exports `IMPL_BRANCH_PREFIX = 'helm/impl/'` and `implBranchName` — single source of truth for `helm/impl/` branch naming alongside spec/plan helpers.
- `SpawnParams` extended with `permissionMode?`, `timeoutMs?`, `env?` — per-spawn overrides for permission mode, timeout, and additional subprocess env vars.
- `buildSubprocessEnv()` in `ClaudeCodeRuntime` — builds a sanitized subprocess env from `process.env` with `GITHUB_TOKEN` and `GH_TOKEN` scrubbed, then merges caller-provided overrides. All spawns now pass this env to the subprocess; the real Bun spawn receives it via the `env` option.
- ADR-013: documents the implementer execution foundation design decisions. Opened as PR against the knowledge repo.

- **Plan merge loop (Session 15):** Helm now automatically advances items from `plan-draft` → `plan-ready` when their plan PR (`helm/plan/{externalId}`) is merged in the knowledge repo. Uses the same `/api/webhooks/github` endpoint and `pull_request_merged` event already handling spec merges. Idempotent — duplicate deliveries and already-transitioned items return 200.
- `parseArtifactBranch` in `@helm/shared` — single generic parser replacing `parseSpecBranch`. Accepts both `helm/spec/` and `helm/plan/` refs; returns `{ kind: 'spec' | 'plan', externalId }` or `null`. Includes the same traversal/injection guards as the predecessor. `parseSpecBranch` removed (no other consumers).
- ADR-012: documents the plan merge loop design and the `parseArtifactBranch` generalization decision. Opened as PR against the knowledge repo (not direct-pushed to main).

- **Plan-writer specialist (Session 14):** Helm now generates implementation plans from approved specs. When an item reaches `spec-ready`, the `plan-writer` specialist fetches the approved spec from the knowledge repo, generates a structured implementation plan (`plans/{externalId}.md`), publishes it as a PR to the knowledge repo (`helm/plan/{externalId}` branch), and advances the item to `plan-draft`. Unlike the spec-writer, the plan-writer requires `GITHUB_TOKEN` (needed to fetch the spec and publish the plan); a missing token or spec is a hard error, not a silent skip.
- `publishPlanToPR` / `publishArtifactToPR` — `spec-publisher.ts` refactored into a generic `publishArtifactToPR(kind)` core parameterised by `ArtifactKind = 'spec' | 'plan'`. All security guarantees (token sanitization, SSH guard, temp-clone isolation, path-traversal validation) apply identically to both kinds. `publishSpecToPR` remains a thin backward-compatible wrapper; `publishPlanToPR` is the new plan wrapper.
- `fetchSpecForPlan` — fetches `specs/{externalId}.md` from the knowledge repo's default branch (32,000-char cap, returns `null` on 404 — callers treat this as a hard error). `fetchRawFile` is now exported for reuse across specialists.
- `@helm/shared` exports `planBranchName` / `PLAN_BRANCH_PREFIX` — single source of truth for `helm/plan/` branch naming alongside the existing spec helpers.
- ADR-011: documents the plan-writer specialist design, publisher generalization, and spec-mandatory-vs-context-best-effort distinction.

- **Spec merge loop (Session 13):** Helm now automatically advances items from `spec-draft` → `spec-ready` when their spec PR is merged in the knowledge repo. The existing `/api/webhooks/github` endpoint handles `pull_request` events (action `closed` + `merged: true`); when the head branch matches `helm/spec/{externalId}`, the item transitions with `triggeredBy: webhook:knowledge-repo`. Idempotent — duplicate deliveries and already-transitioned items return 200 without error.
- `@helm/shared` exports `specBranchName` / `parseSpecBranch` / `SPEC_BRANCH_PREFIX` — single source of truth for the `helm/spec/` branch naming convention used by both the spec publisher and the webhook handler.
- `NormalizedEvent` extended with `pull_request_merged` variant (`headRef`, `timestamp`) — adapter emits the raw ref; interpretation of Helm-specific conventions is the route's responsibility.
- ADR-010: documents the webhook-based merge detection decision, alternatives considered (polling, new endpoint, payload repo validation), and known limitations.
- Monorepo bootstrap: pnpm workspaces + Turborepo, 4 packages (`@helm/api`, `@helm/web`, `@helm/shared`, `@helm/storage` placeholder)
- TypeScript strict shared config (`tsconfig.base.json`), ESLint 9 flat config, Prettier, Vitest, Husky + lint-staged pre-commit hook
- `apps/api`: Hono v4 + Bun with `GET /health` (returns status, version, timestamp, uptime) and `GET /ws` WebSocket endpoint via `hono/bun`
- `apps/web`: React 18 + Vite 5 + Tailwind v4 with WebSocket hook (connects to api `/ws`, displays connection status)
- `HELM_VERSION` constant in `@helm/shared` — consumed by api `/health` and available to web

- **(breaking) Specialist IDs in `product.yaml` require kebab-case (post-pilot cleanup, ADR-022):** `SpecialistsSchema` keys migrated from snake_case (`spec_writer`, `plan_writer`, `code_reviewer`, `security_reviewer`, `test_reviewer`) to kebab-case (`spec-writer`, `plan-writer`, `code-reviewer`, `security-reviewer`, `test-reviewer`), aligning the config with the kebab identifiers already used everywhere else in Helm (artifact branches `helm/spec/*`, labels `helm:spec-draft`, workflow stages, and the `specialistId` values the dispatcher matches). `implementer` and `remediation` are unchanged (already single-word). `parseProductConfig` detects legacy snake_case keys and throws an actionable migration message pointing at ADR-022. Run the migration script in `helm-knowledge/operations/migrations/2026-05-31-specialist-id-kebab.md` to update existing products.

### Removed

- **Haystack external review provider (#85, ADR-036):** Haystack is retired end-to-end. `review.external.provider` no longer accepts `haystack` and the `review.external.haystack` config block is rejected — products must use `bugbot` or `coderabbit`. Deletes `packages/orchestrator/src/external-review/haystack/**` (adapter, CLI wrapper, triage polling, category/finding-id normalization, skip-evidence probe, fixtures), the Haystack branch in `runExternalReviewIfConfigured`, and the Haystack check-run allowlist and trusted app identities in the GitHub Projects webhook parser (a `Haystack / Review` check run no longer emits `external_review_ready`). The `external_skip_evidence` stop-rule escalation reason is removed with it: only the Haystack `pr-status` probe ever produced that evidence, so behavior for the remaining providers is unchanged (`external_escalate` and `external_repeated_skip` still apply). The post-skip retry backoff, previously read from `review.external.haystack.poll_interval_sec`, is now a fixed 15s. Shared `defaultSleep` moved to `packages/orchestrator/src/lib/sleep.ts`.

### Fixed

- **Rare missing `git-helpers` exports in tests under load (#152):** vitest
  2.1.9 (`pool: forks`) could rewrite a transformed-module cache file
  (truncate, then write) while another worker was reading it, so that worker
  ran an empty module and every export was `undefined`. The rewrite happened
  when `importOriginal`/`importActual` requested a module under its absolute
  path while other imports used the root-relative id. A pnpm patch backports
  the upstream atomic write (vitest-dev/vitest#7531) without changing any
  dependency version (remove it when moving to vitest 3), and
  `code-review-loop.test.ts` now uses `vi.spyOn` instead of `importOriginal`
  partial mocks. Test-only; no runtime or CI changes.

- **Flaky reviewer-fanout cleanup tests under load (#149):** four
  `dispatcher.test.ts` reviewer-fanout tests checked workspace cleanup by
  listing the shared `os.tmpdir()` for any `helm-review-issue_1-*` entry, so
  they also saw workspaces created at the same time by other test files or
  other `pnpm test` processes. They now check only the workspace paths the
  test itself provisioned (and their `-artifacts` siblings). Test-only change;
  runtime behavior is unchanged.

- **Idempotent implementer re-dispatch (#142):** re-dispatching the
  implementer for an item already in `in-development` (for example after a
  cut-off run) no longer fails with `Cannot transition from 'in-development'
to 'in-development'`. The dispatcher skips that self-transition and runs the
  implementer normally. The state machine is unchanged, and dispatching from
  any other invalid stage still fails as before.

- **Type-check the monorepo in CI (#141):** `pnpm build` failed because a
  `code-review-loop.test.ts` fixture declared with `as const` had
  `blockers: readonly []`, which is not assignable to `ExternalReviewResult`.
  The fixture now uses `satisfies ExternalReviewResult`; the public type is
  unchanged. Every workspace package has a `typecheck` script (`tsc --noEmit`)
  and the root `pnpm lint`, which CI already runs, now also runs `typecheck`,
  so a type error fails CI even when Vitest passes.

- **Keep external-review readiness that arrives before the pending intent
  (#135, TD-002):** a provider can finish while the review loop is still in its
  internal fan-out, before it parks its pending intent. The readiness webhook
  used to log `no pending intent for revision` and drop the signal; if the
  loop's poll then still saw `analysis_pending`, the deferral stranded until
  expiry. Helm now records a short-lived readiness note
  (`data/external-review-readiness/`, expires with `max_defer_sec`), re-checks
  once for an intent, and replays the note when the loop defers on that
  revision. Additive storage only: the review-dispatch outbox format and the
  webhook response are unchanged. See `docs/product-config.md`.
- **Propagate the local-ai-reviewer companion reason; no retry on deterministic
  failures (#134):** the adapter now reads the companion's `RESULT`/`REASON`
  (also when no evidence file was written) instead of masking every failure as
  `execution_unavailable`. Deterministic reasons such as
  `review_contract_missing` (no `REVIEW.md`) return `escalate` with that reason,
  so the stop rule escalates immediately instead of retrying and escalating
  `external_repeated_skip`. Transient reasons stay retryable and now carry the
  real reason. Helm's `review_md_missing` preflight also escalates now (was
  `skipped:unavailable`). Companion stderr is captured as a bounded, redacted
  tail and logged server-side only. See `docs/local-ai-reviewer.md`.
- **Namespace item storage by product slug (#126):** items are now persisted at
  `data/items/{productSlug}/{externalId}.json` instead of the flat
  `data/items/{externalId}.json`, so two products sharing a data root with the
  same `externalId` (e.g. `issue_1`) no longer overwrite each other. `ItemStore`
  is scoped to one slug and `getItemStore(productSlug)` returns a per-product
  store. Existing flat files are migrated automatically and idempotently on
  first access (rename into the slug recorded in each file; never overwrites,
  never deletes — unparseable or slug-less files are left in place and logged).
  Single-product deployments need no action. Rollback: move each
  `items/<slug>/*.json` back up to `items/`. Operators who hand-edit item files
  now find them under `items/<productSlug>/`.
- **Fewer unnecessary `adjudication_conflict` escalations on spec/plan review (#125):**
  in the early artifact loop the review-adjudicator is told that draft edits
  (wording, clarity, structure) are AUTO plan items, not conflicts, and that a
  `doc_conflict` it resolves by the ADR > spec > CLAUDE.md hierarchy
  (`Resolved by: …`) goes to the remediator instead of a human. Real
  `product_decision` conflicts, unresolved `doc_conflict`s, implementation
  review and explicit `HUMAN_REQUIRED` still escalate (ADR-037).

- External review now follows the PR head: a push during a review (including the
  remediator's own) retries the review on the new SHA instead of escalating to
  `HUMAN_REQUIRED` as `external_repeated_skip` (#117).

- **`dispatcher.test.ts` fan-out expectation caught up with its call site:** the
  early-loop `spec-draft` wiring test asserted the `fanoutReviewers` options bag as an
  exact literal, so the two options added to the call site afterwards —
  `draftArtifactKind` (#110) and `subsequentReviewPass` (#111) — made it fail on
  `develop`. The options themselves are correct for that lane (`'spec'` on the
  draft-spec path, `false` on the first fan-out); only the expectation was stale. It now
  asserts both fields explicitly.

- **External-review readiness no longer races the pending intent (LEA-258, TD-002):**
  the review loop wrote its pending-external-review intent only after the provider poll
  returned `analysis_pending`. A fast provider (CodeRabbit on a small PR) could finish
  and have GitHub deliver `external_review_ready` inside that window, so the webhook
  logged `no pending intent for revision` and dropped the resume — the loop only
  recovered on a later poll, which stretched cycles and hid the race. The loop now parks
  a provisional intent _before_ the first poll (every persisted field is already known
  at that point, so nothing is invented), and the defer callback upserts the same outbox
  slot; the row is cleared when the wait ends without deferring. Readiness that lands
  while the deferring job is still running is no longer discarded as a duplicate
  revision — a duplicate against a _running_ job is now parked as a `review_dispatch`
  for the post-job replay, the same as a different-revision conflict.

- **Linear webhook ACK within 5s deadline:** `POST /api/webhooks/linear` verified the
  signature and then awaited create/transition plus `replayPendingReviewDispatch`
  (GitHub lookups) on the request path. Linear disables webhooks that exceed a 5s
  response window — observed as the production webhook being auto-disabled on a
  previous public ingress during busy early-loop bursts. After a valid signature, Helm now returns `200`
  immediately and runs side effects in the background (idempotent create / no-op
  invalid transitions). Misconfiguration (`503`) and bad signatures (`401`) still
  fail closed on the request path.

- **CodeRabbit commit status with null creator (LEA-246 early-loop):** GitHub Combined
  Status often returns CodeRabbit entries with `creator: null`. The loader required a
  trusted login and treated a miss as `unavailable`, which burned
  `external_repeated_skip` before a pending intent could be stored (status webhooks then
  had nothing to resume). Allowlisted contexts with a missing creator are now accepted;
  only an explicit untrusted creator is rejected. No matching status yet yields a
  synthetic `pending` status (defer) instead of skip. Rate-limited "Review rate limited"
  success statuses defer when `defer_when_pending` is on, instead of counting as
  unavailable skips.

- **GitHub `ping` acknowledged for Linear products:** `/api/webhooks/github` returned
  `400` for `X-GitHub-Event: ping` when the primary product used Linear (AF). GitHub
  marks those deliveries failed and can disable the hook. Ping is now a no-op `200`
  so Linear products can still subscribe to GitHub PR/status events for the review
  loop. Documents `LINEAR_WEBHOOK_SECRET` in `.env.example` for AF.

- **Codex GitHub unavailable states are legible in the escalation (#94, ADR-036):** the external `skipped` result gained an optional `providerReason`, and `evaluateExternalReviewStopRule` renders it into the `external_repeated_skip` escalation message and `externalReason` (`unavailable: review_dismissed`). Every unavailability previously read as a bare `unavailable`, so the human receiving the escalation could not tell a withdrawn verdict from an integration that was never reachable — the remaining acceptance criterion on #94, whose provider, adapter, loader, webhook resume, and docs shipped inside #95. A `DISMISSED` Codex review is the first reason to use it; it is still `skipped`, never read as clean. Additive and backward compatible: providers that set no reason keep the previous message verbatim.

- **Review-loop escalation comment is upserted, not appended (#93, ADR-036 §6):** the `<!-- helm:review-loop-escalation -->` comment now goes through `upsertPRCommentByMarker` (the same path the Review Loop Summary already used) instead of `postPRComment`, for every escalation reason — `max_cycles`, `max_cycles_cumulative`, `no_progress`, `adjudication_conflict`, `external_escalate`, `external_repeated_skip`. A still-blocked item re-escalates on every re-dispatch, so appending piled identical comments on the PR (surfaced on #92, where a lane with an exhausted lifetime budget escalates on each subsequent dispatch). From this change on, escalations reuse the newest marked comment, rewriting it in place with the latest reason, this dispatch's cycle count, and the external signal — no new comment per escalation. Comments posted by earlier runs are left alone: there is no dedup migration, so a PR that already accumulated duplicates keeps them and the newest one is the one that gets updated. Stop-rule escalations also render the lane's lifetime counters (cycles completed plus the `max_cycles_cumulative` budget) so the budget state is legible from the current body. The escalation history stays on the item's history events, which remain idempotent per `(lane, reason, cyclesTotal)` (ADR-042 §5). Posting is still best-effort — a failed upsert never turns an escalation into a loop crash.

- **Remediation recovery error reporting:** when remediation fails and the recovery transition back to `code-review` also fails, the loop error now includes `(remediation-recovery also failed)` (consistent with the post-success transition path).

- **Haystack external review adapter (ADR-036, #53):** replaces the `not_implemented` stub in `runExternalReviewIfConfigured` with `HaystackExternalReviewAdapter`, wrapping `haystack triage --json` (poll-retry on transient `status` values) and optional `haystack pr-status --json`. Ports blocking vs advisory category rules from `haystack-reviewer.sh` (`Logic error`/`Critical` blocking; `Major` advisory unless `major_is_blocking: true`; `Rules violation` and other style categories advisory; unknown categories safe-fail to blocking). Normalized findings use stable ledger ids — provider-native id when present, else canonical `(path, category, line)` signature, never summary-hash. Returns `clean` | `needs_fixes` | `escalate` (`pending_timeout`/`timeout`) | `skipped`. Respects `review.external.haystack` config from product.yaml. Unit tests use fixture JSON under `packages/orchestrator/src/external-review/haystack/__fixtures__/`.

- **External review stop-rule hardening (ADR-036, #57):** when external review is configured, the code-review loop retries skipped Haystack calls up to `review.loop.stop_rule.no_progress_cycles` (default 2), escalates immediately on adapter `escalate` or when `haystack pr-status` shows analysis-ready/rating evidence while triage was unavailable, and escalates on repeated skips without progress. Escalations post a marker comment (`<!-- helm:review-loop-escalation -->`) on the PR and surface `escalated`, `escalationReason`, and `cyclesCompleted` on dispatch results.

- **Post-clean advisory dispositions (ADR-036, #56):** after a clean loop exit with remaining external advisories, upserts a **Review Loop Summary** PR comment (`<!-- helm:review-loop-summary -->`) with per-advisory dispositions (Rejected when matched against `false-positives.md` from the knowledge repo; Deferred otherwise). Uses marker-based update-in-place via `upsertPRCommentByMarker`. Does not re-run Haystack to clear advisories.

- **Per-product native-state override — map a Helm stage to an exact Linear state by id (ADR-035):** lets a product point specific stages at specific Linear workflow states by **id**, overriding ADR-034's by-**type** 2-bucket default. ADR-034 maps both `merged` and `released` to a `completed`-**type** state and the Linear adapter keeps the _first_ state of that type — so a team with **two** completed-type states (`Merged` + `Released`) had `released` items mirror to the wrong column, making the H5 merged/released split invisible at the native-Status layer. Surfaced by the pilot product's native backfill (EP#13, 2026-06-07). Additive and backward-compatible — products without a map keep the ADR-034 behavior exactly.
  - **New product config — `workflow.native_state_map: { <stage>: <linear state id> }`:** a per-product, per-stage override. Keys are validated as Helm workflow stages (any stage, not just `merged`/`released` — a team with two `started` states could map `code-review`/`in-development` too); values are Linear workflow-state **ids**. Resolved by **id** (not display name) so it survives a state rename in Linear; the `list-linear-states` helper (below) offsets the opacity of ids. Linear-only — ignored for GitHub Projects (native Status there is still deferred).
  - **New adapter capability — `setWorkflowStateById(externalId, stateId)`:** an optional method on `IssueTrackerAdapter` (a sibling of `setWorkflowStateByType`). The Linear adapter validates `stateId` against the team's real states (a `Set` built from the same `LIST_TEAM_STATES` fetch) and reuses the `UPDATE_ISSUE_STATE` mutation; it throws `LinearNotFoundError` for an id not in the team, so a typo'd / stale config id is surfaced rather than sent. GitHub Projects leaves it undefined.
  - **Precedence (shared by the live writeback and the backfill):** for a mapped stage with a `setWorkflowStateById`-capable adapter → write the configured id; otherwise → the existing by-type default (ADR-034). The decision lives in one helper (`resolveNativeStateWrite`) so `item-service` and `writeback-backfill` can never drift. Same Linear-gate, feature-detect, independent best-effort, timeout, and anti-echo as ADR-034 — a bad id is logged and swallowed, never failing the transition.
  - **New discovery helper — `pnpm --filter @helm/api list-linear-states <slug>`:** prints a Linear product's team workflow states as `id  name  (type)` so an operator can copy the ids into `native_state_map`. No-op (with a clear message) for non-Linear products.

- **Native workflow Status mirroring — Helm stage → Linear's native Status column (ADR-034):** Helm now drives Linear's **native workflow state** (the team's Status / Kanban column) from the item's stage, on the same best-effort writeback path that already writes the `helm:*` label (ADR-033). Previously the label was current but the native Status stayed at `Backlog`, so a board viewed by the native column showed every item as if nothing had progressed — surfaced during the private-product pilot (verified 2026-06-05, every LEA item read `Backlog` despite the label being correct). Additive and backward-compatible.
  - **2-bucket mapping by state TYPE (`nativeStateTypeForStage` in `@helm/workflow`):** `merged` / `released` → a `completed`-type state (closes the issue, subsuming the deferred `setStatus`-close idea); every earlier stage → a `started`-type state ("In Development"). Mapped by Linear state **type** (`backlog | unstarted | started | completed | cancelled | triage`), not display name, so a team renaming "In Development" doesn't break us. `backlog` / `cancelled` are never auto-set — they stay human/initial. The mapping helper lives beside the state machine so it can never drift from `WORKFLOW_STAGES` (exhaustively tested).
  - **New adapter capability — `setWorkflowStateByType(externalId, 'started' | 'completed')`:** an optional method on `IssueTrackerAdapter`. The Linear adapter builds a `type → stateId` map (first state per type by position) from the same `LIST_TEAM_STATES` fetch that already backed `setStatus`, and reuses the `UPDATE_ISSUE_STATE` mutation to target any resolved type (unlike `setStatus`, which is open/closed only). Throws `LinearNotFoundError` if the team has no state of the requested type. `setStatus` is unchanged.
  - **Independent best-effort, Linear-only, anti-echo-gated:** the native-state set runs inside `item-service.writebackStage` after the label write, in its own try/timeout — a failure in one cannot block the other (the label is the primary signal, the native state a secondary mirror). Gated to `issue_tracker.provider === 'linear'` and feature-detected on the adapter, so GitHub Projects transitions skip it cleanly (its native Status field is a deferred follow-up). Tracker-originated transitions still write neither (anti-echo, unchanged).
  - **Backfill extended:** `writeback-backfill` now also sets the native state per item for Linear products (best-effort per item; a native failure does not flip the item's label-reconcile result), reporting `nativeReconciled` / `nativeFailed` in its summary. This moves existing items (e.g. AF's LEA-103…109 → Completed) onto the native Kanban.

- **Tracker writeback — workflow stage → Linear label / GitHub Projects single-select (ADR-033):** Helm now writes each stage change back to the external issue tracker as items advance. Previously stage lived only in the local item store, so the tracker showed every item as if nothing had progressed — surfaced during the private-product pilot, where every LEA item read stale in Linear despite the store advancing correctly. The adapter write-surface (`setSubStage`/`ensureSubStages`) existed and was unit-tested but had **zero** live call sites; this wires it into the transition path. Additive and backward-compatible — `ItemStore` semantics are unchanged.
  - **New transition-service wrapper (`apps/api/src/services/item-service.ts`):** `transitionItem` / `forceTransitionItem` / `createItem` pair the store mutation with best-effort writeback through one private `writebackStage` choke point. The store stays pure-local (no adapter import — ADR-029); the wrapper is the only thing that touches the tracker. All stage-mutating call sites migrate to it (`routes/items`, `routes/dispatch`, `routes/webhooks` both providers, `routes/release`, `routes/rollback`).
  - **Best-effort posture:** a tracker write that throws logs a warning and continues — the store remains the source of truth, so a tracker API hiccup never fails the workflow (consistent with how the webhook handlers already swallow external errors). A regression test proves the store result is still returned when the adapter throws.
  - **Anti-echo:** writeback is skipped when the transition was tracker-originated (`triggeredBy` starts with `webhook:github-projects` / `webhook:linear`), preventing a tracker → webhook → store → writeback → tracker loop. **All other** triggers write back — `webhook:code-repo`, `webhook:knowledge-repo`, `webhook:release`, `manual:*`, `agent:*` — since those originate outside the tracker.
  - **Scope = `setSubStage` only.** `setStatus` (auto-close on terminal stages) and `comment` (stage-change / PR-link notes) are deferred as separate policy decisions (noted in ADR-033). `ensureSubStages` is memoized once per adapter instance — neither adapter no-ops a repeat cheaply, so calling it per transition would be a network storm.
  - **One-shot backfill command — `pnpm --filter @helm/api writeback-backfill <slug>`:** runs `ensureSubStages` once, then `setSubStage(currentStage)` for every item in the store (best-effort per item, `Reconciled N/M items` summary). Supports **both** providers (Linear and GitHub Projects). This is the recovery tool for items that advanced before writeback existed and for best-effort drift. The one-directional `sync` command (tracker → store, GitHub-only) is unchanged.

- **`merged` workflow stage — split from `released` (ADR-032):** the final stage was a single `released` entered the moment the `helm/impl/<id>` PR merged, so `released` actually meant _merged_, not _shipped to users_. H5 inserts a distinct `merged` stage before `released`: a merged impl PR now lands the item in `merged`, and `released` is reached only by an explicit release trigger. `WORKFLOW_STAGES` grows to ten (`… 'remediation', 'merged', 'released'`); the state machine adds `code-review → merged` and `merged → released` (and removes `code-review → released` — see **Changed**). `released` stays terminal.
  - **Manual operator promote — `POST /api/items/:externalId/release`:** advances one item `merged → released`. Body (Zod, `.strict()`): `{ reason?: string(1–500) }`. Responses: `200 { externalId, currentStage: 'released', historyEntry }` (history records `triggeredBy: 'manual:release'`, with `reason` in `note`); `400` on invalid body / invalid externalId / **item not in `merged`** (a `StageMismatchError`, mirroring the rollback endpoint, ADR-029); `404` if the item doesn't exist; `409` if the product opts out (`workflow.final_stage: merged`); `500` on unexpected failure. This is a normal **forward** edge, so it uses `ItemStore.transition()` (not `forceTransition` — that stays the rollback-only escape valve). Reuses `validateExternalId` + `mapErrorToResponse` (ADR-031).
  - **Bulk release webhook — GitHub `release` event, `action: published`:** promotes **every** `merged` item of the instance product to `released` (`triggeredBy: 'webhook:release'`). Parsed by the tracker-agnostic `parseGitHubWebhook` (so it works for Linear products too — they still ship via GitHub releases) into a new `release_published` `NormalizedEvent`. Idempotent and delivery-safe: a per-item `WorkflowTransitionError`/`ItemNotFoundError` is logged and skipped, and the endpoint still returns `200`; non-`published` release actions are ignored. No-op for products with `workflow.final_stage: merged`.
  - **`workflow.final_stage` product field:** `z.enum(['merged', 'released']).default('released')`. Gates the release **trigger**, not the state-machine **edge** (the `merged → released` edge always exists). A product with `final_stage: merged` (e.g. the playground, or any product with no user-facing release step) terminates at `merged`: the release endpoint returns `409` and the release webhook is a no-op. Default `released` is backward-compatible — existing `product.yaml` files are unaffected. (Placed under `workflow` alongside `stages_enabled` and the gates; the H5 brief's "top-level" framing predated the `workflow` grouping — reconciled in ADR-032.)
  - Stage enumeration is automatic: both adapters' `ensureSubStages` build their option/label set from `WORKFLOW_STAGES`, so the new GitHub Projects single-select option and the Linear `helm:merged` label appear with no hand-maintained mapping.

- **Product-context materialization for spec-writer / plan-writer worktrees (ADR-030):** before spawning the spec-writer or plan-writer agent, the dispatcher now writes the product's **full README and winning agent instruction file** (`AGENTS.md` / `AGENT.md` / `CLAUDE.md`, per the shared `AGENT_INSTRUCTION_FILES` order) into the agent's worktree (`data/worktrees/<slug>/<id>/`). The agent can now `cat`/`grep`/reference specific sections from disk instead of being limited to the truncated 2000-char `## Product Context` prompt snippet. Surfaced by the private-product pilot, where the plan-writer flagged the gap in its own Risks section across two consecutive items (LEA-105 and LEA-109, the latter as Evidence Point #3): _"The worktree provided here does not include CLAUDE.md, so any repo-specific notes from that file must be verified in the main branch before implementation."_
  - New `materializeProductContext(workdir, product, token, fetchFn?)` in `fetch-product-context.ts` (exported from `@helm/orchestrator`) — a **sibling** of `fetchProductContext`, not a flag on it. Reuses the same `fetchRawFile` primitive; writes the **full file with no truncation** (the prompt-injected version keeps its 2000-char cap for context-window economy). Returns `MaterializedProductContext { readme, agentInstructions: { filename, … }, missingFiles[] }`; the agent instruction file is written under its **real winning variant name** (no rename). Best-effort posture: a 404 yields a `null` entry plus a `missingFiles` entry (the worktree simply lacks that file); a non-404 HTTP error propagates so the dispatcher can log it.
  - Dispatcher wiring: invoked after worktree creation and before the runtime spawn in the **spec-writer** (token-gated + best-effort `.catch`, mirroring the existing `fetchProductContext` Part A) and **plan-writer** (token already asserted) paths. The **implementer is untouched** — it already gets `CLAUDE.md` via `provisionCodeWorkspace`'s shallow clone. A materialization failure logs and continues; it never fails the dispatch.
  - `fetchProductContext` signature and 2000-char truncation behavior are **unchanged** — the `## Product Context` prompt section stays exactly as it was; materialization is purely additive.

- **Operator rollback endpoint for failed implementer dispatches (ADR-029):** `POST /api/items/:externalId/rollback` rolls an item back from `in-development` to `plan-ready` after the implementer agent fails before any real work (Codex CLI crash, image-tool defect, environmental wedge). Replaces the previous workaround — hand-editing `<helm-data>/items/<id>.json`'s `currentStage` and appending a history entry by hand (documented in the private pilot driver prompt's gotchas table) — which is now **obsolete**. Surfaced by the private-product pilot, where LEA-109 hit this gap twice in one item.
  - Body schema (Zod, `.strict()`): `{ fromStage: 'in-development', toStage: 'plan-ready', reason: string(1–500) }`. The allow-list is enforced at the schema boundary via **strict literals** — the single permitted pair is `in-development → plan-ready`; any future pair requires an intentional schema change, forcing deliberate review. `reason` is required even though the underlying `WorkflowEvent.note` is optional.
  - Responses: `200 { externalId, currentStage: 'plan-ready', historyEntry }` on success; `400` on invalid body / invalid externalId / current stage not matching `fromStage`; `404` if the item doesn't exist; `409 { error, runningJobId }` if a dispatch job is currently running for the item; `500` on unexpected failures.
  - The state machine (`VALID_TRANSITIONS`) is **untouched** — the rollback is an explicit escape valve, not a normal workflow edge. It calls a new sibling `ItemStore.forceTransition(...)` that bypasses `validateTransition` (asserting `currentStage === fromStage` to guard against races) while `transition()` and all its callers keep the state-machine guard intact. History records `triggeredBy: 'manual:rollback'` with the operator's reason in `note`. Concurrency reuses the existing job-store primitive via a new `JobStore.getRunningJobForItem(slug, externalId)` helper.
  - Out of scope (explicit follow-up, see ADR-029): auto-rollback on classified failures, additional rollback pairs (e.g. `code-review → plan-ready`), and a dashboard UI — all open separately with their own evidence.

- **Product-readiness gate (ADR-026):** an optional pre-dispatch precondition that blocks the spec-writer from running against an under-documented product, so it fails loudly with actionable `missing_context` instead of inventing context. Surfaced by the private-product pilot (a content-drifted `CLAUDE.md`).
  - Schema: `workflow.readiness_gate` (optional, `skip` | `warn` | `required`, default `skip` → backward compatible; existing `product.yaml` files are unaffected). `skip` runs no check; `warn` checks and logs gaps but proceeds; `required` blocks dispatch.
  - `checkProductReadiness(product, token, fetchFn?)` in `packages/orchestrator/src/readiness.ts` — for each `role: 'app'` code repo (`docs`/`infra` exempt), verifies a `README.md` and agent instructions (one of `AGENTS.md` / `AGENT.md` / `CLAUDE.md`) exist via the same `raw.githubusercontent` fetch primitive as `fetchProductContext` (no clone). Returns `{ ready, missingContext: [{ repo, role, missing[] }] }`. A 404 means absent; an unparseable repo URL or a missing token is reported as **unverifiable** (never silently passing); any other non-2xx/network error **propagates** so the caller can distinguish a precondition failure from an infrastructure failure.
  - Dispatch route (`POST …/dispatch`): the gate runs **only** when the resolved specialist would be the spec-writer (discovery → spec-draft, or an explicit `specialistId: spec-writer`) and `readiness_gate !== 'skip'`, before job creation. `required` + not ready → `422 { error, missing_context }`; `required` + check throws → `502` (an infra failure is never reported as a `422` precondition failure); `warn` → logs and proceeds with `202`. Later stages and the operator-triggered remediators bypass the gate — they operate on structured artifacts, not raw repo docs, and the remediators are themselves the fix for missing context. `resolveSpecialistId(currentStage, specialistId?)` is now exported from `@helm/orchestrator` (single source of truth for the stage→specialist mapping, shared by the dispatcher and the gate).
  - The `fetchProductContext` agent-instructions fallback chain is extended to `AGENTS.md → AGENT.md → CLAUDE.md` (was `AGENT.md → CLAUDE.md`); `AGENTS.md` is the cross-tool open standard. The accepted-filenames list (`AGENT_INSTRUCTION_FILES`) is the single source of truth shared by the reader and the gate so they cannot drift.
  - Out of scope (explicit follow-up, see ADR-026): validating that files referenced in the issue body exist — deferred for false-positive risk ("create this file" issues legitimately reference not-yet-existing paths).

- **Early-stage remediators — spec & plan (Session H2):** Helm can now iterate an already-published spec or plan PR _in place_ from operator feedback, closing the asymmetric-iteration gap (late stages iterated via the remediation gate; `spec-draft`/`plan-draft` were one-shot). See ADR-024.
  - Two new specialists `spec-remediator` / `plan-remediator`, thin wrappers over a shared `early-remediator.ts` helper (`runEarlyRemediation`, `buildEarlyRemediatorPrompt`, `buildEarlyRemediatorParams`) parameterised by `kind: 'spec' | 'plan'`. Each one: resolves the open artifact PR, clones the knowledge repo at `helm/spec/<id>` / `helm/plan/<id>`, reads `specs/<id>.md` / `plans/<id>.md`, builds a prompt (`## Product Context`, `## Task`, `## Current {Spec|Plan}`, `## Feedback`, `## Hints`) instructing in-place edits (preserve untouched content, do NOT regenerate, do NOT open a new PR), spawns the runtime (`acceptEdits`, 15-min `EARLY_REMEDIATION_TIMEOUT_MS`), then fast-forward pushes back to the same branch (no `--force`) and returns the same `prUrl`. The item is **not** transitioned — it stays in its draft stage until the operator merges.
  - `findArtifactPRUrl({ knowledgeRepo, externalId, kind, githubToken })` in `pr-helpers.ts` — queries `gh pr list --head helm/{spec,plan}/<id> --state open` (GitHub is the source of truth); null → `no open <kind> PR found for <id> on <branch>`.
  - Dispatcher routing: `spec-remediator`/`plan-remediator` are operator-triggered (never in `STAGE_TO_SPECIALIST`). The branch enforces the stage invariant (`spec-remediator` requires `spec-draft`, `plan-remediator` requires `plan-draft`; else `… requires currentStage '<stage>', got '<actual>'`), non-empty feedback, and `GITHUB_TOKEN`, then runs the remediation with **no** stage transition.
  - API: `POST …/dispatch` body gains `feedback?: string` (1–10000 chars). A Zod `superRefine` requires non-empty `feedback` when `specialistId` is a remediator (400 otherwise); `feedback` is threaded through `runDispatchJob` → dispatcher options. PR-comment triggers remain out of scope (no webhook ingestion yet).

- **Implementer failures now report _why_ (post-pilot fix):** when the implementer agent does not finish successfully, `handleImplementerResult` appends the agent's `finalOutput` (truncated to 800 chars) to the returned error and the error log — e.g. `Agent finished with status 'error': [turn.failed] …` — instead of only the bare status. Falls back to the status-only message when `finalOutput` is empty.
- **Code-reviewer findings now flow through the remediation safety net (post-pilot fix, ADR-025):** the remediation specialist previously consumed only security and test reviewer findings — code-reviewer CRITICAL/HIGH findings that the reviewer didn't self-apply (it wrote only its summary, no source edits) could pass through review unfixed. Discovered on the private-product pilot (LEA-104). The remediator is now the unified safety net behind all three reviewers: `shouldRemediate` gates on any reviewer's CRITICAL/HIGH, the dispatcher's `findingsByKind` map carries all three kinds, and `buildRemediationParams` iterates `['code', 'security', 'test']`. The code-reviewer still gets the first chance to self-apply (ADR-018); fixes are idempotent (an already-satisfied finding is a no-op). See ADR-025 and `docs/bugs/code-review-findings-no-remediation-fallback.md`.
- **A successful remediation no longer masks a reviewer-fan-out failure (ADR-025):** widening the remediation gate to the code-reviewer also widened a failure mode — the gate can fire on a code-only HIGH while another reviewer (e.g. security) crashed or failed to post. The dispatcher now still transitions the item back to `code-review` but reports the job as `status: 'error'` (carrying the fan-out error, "reviewer coverage may be incomplete") instead of a false green, so the operator can re-dispatch.
- **Reviewer/remediator scratch artifacts no longer land on the impl branch (post-pilot fix, ADR-025):** `pushReviewerPatches` ran `git add -A`, which staged the agent's own `review.md` / `remediation.md` summary sitting in the workspace root — so a code-reviewer that changed no source still produced a `review.md`-only commit that looked like a real patch, masking the gap above. Reviewers and the remediator now write their summaries to a sibling `{workspacePath}-artifacts/<specialist-id>.md` directory, outside the git clone by construction. As defense in depth, `pushReviewerPatches` excludes artifact pathspecs from both its change check and its staging, so it returns `{ pushed: false }` when there are no source changes and never commits a leaked artifact even if one reaches the workspace.
- **Dispatch route resolves the issue tracker adapter polymorphically (post-pilot cleanup):** the `POST /api/products/:slug/items/:externalId/dispatch` route built its `fetchTask` helper around `getGitHubAdapter()` hardcoded, so for a Linear product (e.g. the private-product pilot) adapter initialization threw, `fetchTask` silently returned `null`, and the spec-writer wrote specs without a `## Task` section. It now calls the provider-aware `getIssueTrackerAdapter()` factory. `dispatch.test.ts` gained two cases: the spec-writer prompt carries the `## Task` section from the resolved adapter, and an adapter that throws degrades gracefully (spec written without `## Task`, dispatch still completes).
- **`turbo.json` declares `globalPassThroughEnv` so secrets reach app processes (post-pilot cleanup):** Turbo 2.x runs in strict env mode by default and filters out env vars it doesn't know about, so `LINEAR_API_KEY`, `HELM_KNOWLEDGE_REPO_PATH`, `HELM_DATA_DIR`, and the GitHub/webhook/LLM secrets never reached the API process — the Linear adapter failed with 401. `turbo.json` now lists them under `globalPassThroughEnv`. The onboarding doc gained an "Env vars" section noting that any new adapter/specialist env var must also be declared here.
- **`/api/webhooks/github` usable for Linear products (Session 21):** the route previously called `getGitHubAdapter()` unconditionally to parse every event. With the provider-aware adapter factory (S20) that call throws for a Linear product, so a Linear product processed no `helm/spec/*`, `helm/plan/*`, or `helm/impl/*` merge — even though its knowledge and code repos are still on GitHub. `pull_request` events are now parsed by the tracker-agnostic pure `parseGitHubWebhook` and never touch the adapter; `issues` / `issue_comment` / `projects_v2_item` still require it (correct — Linear issue events arrive via `/api/webhooks/linear`). The adapter branch checks the product provider up front: a non-`github_projects` product (e.g. Linear) returns an explicit `400` with a clear message so GitHub does not retry a permanently-misrouted delivery, while genuine server-side faults (missing token, internal adapter/parse errors) are left to surface as a framework `500` so the delivery is retried.
  - `webhooks.test.ts` — existing `pull_request_merged` cases rewritten to send real PR payloads (parsed by `parseGitHubWebhook` rather than the adapter mock); added a Linear-product describe block (a merged impl PR is processed without consulting the adapter; an `issues` event is rejected with a controlled `400` before any adapter lookup) plus a case asserting a genuine adapter fault on a correctly-routed `github_projects` `issues` event still surfaces as `500`.
- **Provision-before-transition for remediation (Session 21):** in the dispatcher's `reviewer-fanout` branch, the remediation gate transitioned `code-review → remediation` _before_ provisioning the workspace; a clone/auth/network failure then left the item stuck in `remediation` with no specialist mapped to recover it. The order is now inverted — provision first, transition only on success — mirroring the S16b implementer fix. If the transition fails after a successful clone, the already-provisioned workspace is cleaned up in a `finally` block and the item stays re-dispatchable in `code-review`.
  - `dispatcher.test.ts` — added two cases: provision (clone) fails → `status: error`, no transition, no agent spawned, no workspace leftover; clone OK + transition to remediation fails → `status: error`, workspace cleaned up.
- **Honest dispatch status (fix/dispatch-status-honesty):** `DispatchResult.status` now reflects the entire pipeline outcome — agent run **plus** post-agent steps (publish, PR creation, stage transition) — not just the raw agent exit code. Previously a `'done'` agent result was forwarded verbatim even when the publish or transition step had failed, causing jobs to report `status: 'done'` with no PR and an item stuck in an intermediate stage.
  - `resolveStatus(agentResult, handlerOutcome)` — new shared helper in `dispatcher.ts`. Rules: agent cancelled/errored → propagate directly; agent done + handler `error` field defined → `'error'`; agent done + handler succeeded → `'done'`. The helper is called in all three specialist branches (spec-writer, plan-writer, implementer).
  - `dispatcher.test.ts` — updated one existing assertion (spec file not created was already an error path but wrongly expected `'done'`); added 6 new test cases: spec-writer transition fails, spec-writer publish clone fails, plan-writer plan file not written, plan-writer publish clone fails, implementer no file changes (the exact e2e scenario that surfaced the bug), and implementer PR opened but code-review transition fails (verifies `prUrl` is preserved in error result).

### Security

- **Reject cross-origin browser requests to state-changing API routes (#162):**
  the API has no authentication, so a web page open in the operator's
  browser could send a simple cross-origin `POST` (for example to
  `/api/products/:slug/items/:externalId/dispatch`) and trigger side effects.
  Every non-`GET`/`HEAD`/`OPTIONS` request under `/api/*`, except the signed
  GitHub/Linear webhooks, now needs an allowed `Origin` (the local UI on port
  5173 by default, plus `HELM_ALLOWED_ORIGINS`), and without `Origin` a
  `Sec-Fetch-Site` of `cross-site`/`same-site` is rejected. Rejections return
  `403`. Requests with neither header (curl, scripts) still pass.
  **Impact on existing instances:** curl/scripts, webhooks and the bundled UI
  keep working. A browser-based tool on any other origin that writes to the
  API gets `403` until its origin is added to `HELM_ALLOWED_ORIGINS` and the
  API restarts. See `docs/local-dev.md`.

- **API listens on `127.0.0.1` by default (#159):** the Bun API server set no
  `hostname`, so it listened on every interface while having no
  authentication. It now binds to loopback unless `HELM_API_HOST` sets another
  interface (blank values use the default); a non-loopback host logs a warning
  at startup. The startup log shows the real bind address, and the Vite dev
  proxy follows `HELM_API_HOST` (default `127.0.0.1:3001`). **Impact on existing instances:** access from
  the same machine (including a local tunnel or reverse proxy that targets
  `127.0.0.1:3001`) keeps working. Instances reached from another machine stop
  answering until they set `HELM_API_HOST` (for example `0.0.0.0`) and
  restart. See `docs/local-dev.md`.

[Unreleased]: https://github.com/lhpaul/helm/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/lhpaul/helm/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/lhpaul/helm/releases/tag/v0.1.0
