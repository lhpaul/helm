import { Hono, type Context } from 'hono';
import {
  verifyGitHubSignature,
  verifyLinearSignature,
  parseGitHubWebhook,
  type NormalizedEvent,
  type ExternalReviewWebhookTrustConfig,
} from '@helm/adapters';
import {
  decisionMatchesLatestAdjudication,
  isAcceptableSeverity,
  parseAcceptFindingComment,
  parseHumanProductDecisionComment,
  type NormalizedProductDecision,
  type ParsedAcceptedFinding,
} from '@helm/orchestrator';
import { WORKFLOW_STAGES, WorkflowTransitionError, type WorkflowStage } from '@helm/workflow';
import { parseArtifactBranch } from '@helm/shared';
import { EXTERNAL_ID_REGEX, isReviewItem } from '../services/types.js';
import {
  getGitHubAdapter,
  getIssueTrackerAdapter,
  getItemStore,
  getProductConfig,
} from '../services/index.js';
import { createItem, transitionItem } from '../services/item-service.js';
import {
  scheduleItemDispatch,
  persistReviewDispatchIntent,
  replayPendingReviewDispatchForItem,
  peekPendingExternalReviewByRevision,
  clearPendingExternalReview,
  resumePendingExternalReview,
  resumePendingExternalReviewByRevision,
  recordEarlyExternalReviewReadiness,
  DUPLICATE_TARGET_REVISION,
  NO_MATCHING_PENDING_EXTERNAL_REVIEW,
  DRAFT_REVIEWER_NO_LONGER_APPLICABLE,
} from '../services/dispatch-scheduler.js';
import { READY_LABEL } from '../services/github-review.js';
import {
  getReviewItemService,
  REVIEW_LABEL,
  type ReviewTrigger,
} from '../services/review-items.js';
import { getReviewApprovalService, type SynchronizeOutcome } from '../services/review-approval.js';
import { normalizePrKey } from '../services/review-approval-store.js';
import { ItemAlreadyExistsError, ItemNotFoundError } from '../services/errors.js';
import {
  authorHasWriteAccess,
  getPrimaryCodeRepo,
  isWritePermission,
  listPrIssueComments,
  parseGitHubRepoUrl,
  resolveOpenPrMetadata,
} from '../services/github-pr.js';
import { readGitHubTokenFromEnv } from '../lib/github-token.js';
import { reconcileMergedArtifactPullRequest } from '../services/merge-reconciliation.js';

/** GitHub logins that push via Helm orchestration — ignore their PR synchronize webhooks. */
const ORCHESTRATOR_SENDER_LOGINS = new Set(['helm-bot']);
const ORPHAN_REVIEW_DISPATCH_TTL_MS = 30 * 60 * 1000;

function isOrchestratorSender(login: string | null): boolean {
  return login !== null && ORCHESTRATOR_SENDER_LOGINS.has(login);
}

function orphanReviewDispatchExpiresAt(): string {
  return new Date(Date.now() + ORPHAN_REVIEW_DISPATCH_TTL_MS).toISOString();
}

type ReviewReadinessArtifactKind = 'impl' | 'spec' | 'plan';

function artifactKindForPendingExternalReview(
  specialistId: string | undefined,
  currentStage: string | undefined,
): ReviewReadinessArtifactKind {
  if (specialistId === 'spec-draft-reviewer') return 'spec';
  if (specialistId === 'plan-draft-reviewer') return 'plan';
  // Explicit impl fanout must not be reclassified by draft stage — a deferred
  // code-review intent parked while the item was still in draft would otherwise
  // fail headRef matching against helm/impl/* and never resume.
  if (specialistId === 'reviewer-fanout') return 'impl';
  // Legacy pending intents may omit specialistId — infer from current stage.
  if (!specialistId) {
    if (currentStage === 'spec-draft') return 'spec';
    if (currentStage === 'plan-draft') return 'plan';
  }
  return 'impl';
}

function stageForReviewReadiness(kind: ReviewReadinessArtifactKind): string {
  if (kind === 'spec') return 'spec-draft';
  if (kind === 'plan') return 'plan-draft';
  return 'code-review';
}

function specialistForReviewReadiness(
  kind: ReviewReadinessArtifactKind,
): 'reviewer-fanout' | 'spec-draft-reviewer' | 'plan-draft-reviewer' {
  if (kind === 'spec') return 'spec-draft-reviewer';
  if (kind === 'plan') return 'plan-draft-reviewer';
  return 'reviewer-fanout';
}

function isBeforeWorkflowStage(currentStage: string | undefined, expectedStage: string): boolean {
  if (!currentStage) return false;
  const currentIndex = WORKFLOW_STAGES.indexOf(currentStage as WorkflowStage);
  const expectedIndex = WORKFLOW_STAGES.indexOf(expectedStage as WorkflowStage);
  return currentIndex >= 0 && expectedIndex >= 0 && currentIndex < expectedIndex;
}

function externalReviewTrustConfig(
  config: Awaited<ReturnType<typeof getProductConfig>>,
): ExternalReviewWebhookTrustConfig {
  const bugbot = config.review?.external?.bugbot;
  const coderabbit = config.review?.external?.coderabbit;
  const codexGithub = config.review?.external?.codex_github;
  return {
    bugbot: {
      checkNames: bugbot?.check_names,
      trustedAppIdentities: bugbot?.trusted_app_identities,
    },
    coderabbit: {
      statusContexts: coderabbit?.status_contexts,
      trustedIdentities: coderabbit?.trusted_identities,
    },
    codexGithub: {
      trustedIdentities: codexGithub?.trusted_identities,
    },
  };
}

export const webhooksRouter = new Hono();

webhooksRouter.post('/webhooks/github', async (c) => {
  // a. Guard: secret must be configured before accepting any payload.
  const secret = process.env.GITHUB_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.error('[webhooks/github] GITHUB_WEBHOOK_SECRET is not configured');
    return c.json({ error: 'Webhook endpoint not configured' }, 503);
  }

  // b. Read raw body as text — MUST happen before JSON parse so the original
  //    byte sequence is preserved for signature verification.
  const rawBody = await c.req.text();

  // c. Verify HMAC-SHA256 signature before touching the payload.
  const sigHeader = c.req.header('x-hub-signature-256');
  if (!verifyGitHubSignature(rawBody, sigHeader, secret)) {
    // Return no body — don't leak which check failed.
    return c.body(null, 401);
  }

  // d. JSON parse only after signature is confirmed.
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  // e. Parse into a NormalizedEvent.
  const eventType = c.req.header('x-github-event') ?? '';
  const deliveryId = c.req.header('x-github-delivery')?.trim() || undefined;
  // One delivery is one request: its redelivery must not queue a second pass.
  const request =
    deliveryId && getReviewApprovalService() ? { requestId: `decision:${deliveryId}` } : {};
  let event: NormalizedEvent;
  try {
    if (
      eventType === 'pull_request' ||
      eventType === 'release' ||
      eventType === 'issue_comment' ||
      eventType === 'check_run' ||
      eventType === 'status' ||
      eventType === 'pull_request_review'
    ) {
      // Tracker-agnostic — pure parser. The knowledge/code repos are always on
      // GitHub regardless of the issue tracker, so PR merge events (helm/spec/*,
      // helm/plan/*, helm/impl/*) AND release.published events must process for
      // Linear products too (a Linear product still ships via GitHub releases).
      const trustConfig =
        eventType === 'check_run' ||
        eventType === 'status' ||
        eventType === 'pull_request_review' ||
        // Codex signals a finished run on a root PR comment as well as on a
        // submitted review, so issue_comment needs the trust allowlist too.
        eventType === 'issue_comment'
          ? externalReviewTrustConfig(await getProductConfig())
          : undefined;
      event = parseGitHubWebhook({ eventType, payload: body }, trustConfig);
    } else if (eventType === 'ping') {
      // GitHub sends `ping` when a webhook is created or the "Recent Deliveries →
      // Redeliver" button is used. Acknowledge with 200 so Linear-product hooks
      // (which still subscribe to GitHub for PR/status events) are not marked
      // failed for a harmless probe.
      return c.json({ processed: true, ignored: 'ping' });
    } else {
      // issues / projects_v2_item — require the GitHub Projects
      // adapter. For a non-GitHub-Projects product (e.g. Linear) this is the wrong
      // route: issue events arrive via /api/webhooks/linear. Reject that known
      // misroute explicitly with 400 so GitHub does not retry a permanently-
      // misrouted delivery.
      const config = await getProductConfig();
      if (config.issue_tracker.provider !== 'github_projects') {
        console.error(
          `[webhooks/github] Event type '${eventType}' not supported for provider '${config.issue_tracker.provider}'`,
        );
        return c.json(
          {
            error:
              'Event type requires a GitHub Projects product; Linear products receive issue events via /api/webhooks/linear',
          },
          400,
        );
      }
      const adapter = await getGitHubAdapter();
      event = adapter.parseWebhook({ eventType, payload: body });
    }
  } catch (err) {
    console.error('[webhooks/github] Failed to parse webhook event:', err);
    return c.json({ error: 'Internal server error' }, 500);
  }

  // f. Defense-in-depth: validate externalId from webhook payload before using it.
  if (event.type !== 'unknown') {
    const externalId = 'externalId' in event ? event.externalId : null;
    if (typeof externalId === 'string' && !EXTERNAL_ID_REGEX.test(externalId)) {
      console.error(`[webhooks/github] Rejected invalid externalId from event: ${event.type}`);
      // Return 200 — this is not a delivery problem GitHub should retry.
      return c.json({ processed: true });
    }
  }

  // g. Dispatch.
  if (event.type === 'item_created') {
    let createdOrExists = false;
    try {
      // getProductConfig() is inside the try so a config-load failure is caught
      // and returned as a controlled 500 rather than escaping the handler.
      const config = await getProductConfig();
      // createItem applies writeback, but webhook:github-projects is
      // tracker-originated → anti-echo skips it (the tracker already has the item).
      await createItem({
        externalId: event.externalId,
        productSlug: config.product.slug,
        triggeredBy: 'webhook:github-projects',
      });
      createdOrExists = true;
    } catch (err) {
      if (err instanceof ItemAlreadyExistsError) {
        // Idempotent — item already exists, treat as success.
        createdOrExists = true;
      } else {
        console.error('[webhooks/github] Unexpected error creating item:', err);
        return c.json({ error: 'Internal server error' }, 500);
      }
    }
    if (createdOrExists) {
      try {
        const config = await getProductConfig();
        await replayPendingReviewDispatchForItem({
          product: config,
          productSlug: config.product.slug,
          externalId: event.externalId,
        });
      } catch (err) {
        console.error(
          '[webhooks/github] Pending review replay after item creation failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  } else if (event.type === 'item_updated' && event.subStage != null) {
    try {
      // transitionItem applies writeback, but webhook:github-projects is
      // tracker-originated → anti-echo skips it, preventing a tracker→store→
      // tracker echo loop. The item store is namespaced by product slug (ADR-004),
      // so the product config is loaded first; a config failure surfaces as a
      // retryable error below.
      const config = await getProductConfig();
      await transitionItem({
        productSlug: config.product.slug,
        externalId: event.externalId,
        toStage: event.subStage,
        triggeredBy: 'webhook:github-projects',
      });
    } catch (err) {
      if (err instanceof WorkflowTransitionError || err instanceof ItemNotFoundError) {
        // Not a delivery problem — log and still attempt replay below so a
        // prior successful transition whose replay failed can recover on retry.
        console.error('[webhooks/github] Transition not applied:', err.message);
      } else {
        console.error('[webhooks/github] Unexpected error during transition:', err);
        return c.json({ error: 'Internal server error' }, 500);
      }
    }
    try {
      const config = await getProductConfig();
      await replayPendingReviewDispatchForItem({
        product: config,
        productSlug: config.product.slug,
        externalId: event.externalId,
      });
    } catch (err) {
      // Transition already applied (or was a no-op) — do not fail the webhook
      // delivery or leave GitHub/Linear retrying a durable store write.
      console.error(
        '[webhooks/github] Pending review replay failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  } else if (event.type === 'comment_added') {
    console.info(`[webhooks/github] comment_added on ${event.externalId} — no action in v0`);
  } else if (event.type === 'pull_request_comment_created') {
    const decision = parseHumanProductDecisionComment(event.body);
    const acceptedFinding = decision ? null : parseAcceptFindingComment(event.body);
    if (acceptedFinding) {
      return handleAcceptFindingComment(c, event, acceptedFinding, request, deliveryId);
    }
    if (!decision) {
      console.info('[webhooks/github] PR comment ignored — no structured Helm decision');
    } else {
      try {
        const onReviewItem = await recordOnReviewItem(event, { decision }, deliveryId);
        if (onReviewItem === 'handled') return c.json({ processed: true });
        if (onReviewItem === 'retry') {
          return c.json({ error: 'Temporary failure processing PR decision' }, 503);
        }
        const config = await getProductConfig();
        const itemStore = await getItemStore(config.product.slug);
        const repo = getPrimaryCodeRepo(config);
        if (event.owner !== repo.owner || event.repo !== repo.repo) {
          console.info('[webhooks/github] PR decision ignored — repository mismatch');
          return c.json({ processed: true });
        }

        const githubToken = readGitHubTokenFromEnv();
        if (!githubToken) {
          // Without credentials we cannot authorize or resolve the impl item.
          // Return 503 so GitHub retries — do not ACK a droppable decision.
          console.error('[webhooks/github] GitHub credentials are not configured for PR decision');
          return c.json({ error: 'GitHub credentials are not configured' }, 503);
        }

        if (!event.authorLogin) {
          console.info('[webhooks/github] PR decision ignored — missing author login');
          return c.json({ processed: true });
        }
        const authorized = await authorHasWriteAccess({
          product: config,
          login: event.authorLogin,
          githubToken,
        });
        if (!authorized) {
          console.info(
            `[webhooks/github] PR decision ignored — unauthorized author '${event.authorLogin}'`,
          );
          return c.json({ processed: true });
        }

        const pr = await resolveOpenPrMetadata({
          product: config,
          prNumber: event.prNumber,
          githubToken,
        });
        if (pr.owner !== event.owner || pr.repo !== event.repo || pr.number !== event.prNumber) {
          console.info('[webhooks/github] PR decision ignored — PR metadata mismatch');
          return c.json({ processed: true });
        }

        const parsed = parseArtifactBranch(pr.headRef);
        if (parsed?.kind !== 'impl') {
          console.info('[webhooks/github] PR decision ignored — PR is not an impl branch');
          return c.json({ processed: true });
        }

        const item = await itemStore.get(parsed.externalId);
        if (item?.productSlug !== config.product.slug) {
          console.info(
            `[webhooks/github] PR decision ignored — item stage '${item?.currentStage ?? 'missing'}'`,
          );
          return c.json({ processed: true });
        }

        const comments = await listPrIssueComments({
          product: config,
          prNumber: pr.number,
          githubToken,
        });
        const decisionMatchesRecord = decisionMatchesLatestAdjudication({
          decision,
          externalId: parsed.externalId,
          adjudicationBodies: comments.map((comment) => comment.body),
        });
        if (!decisionMatchesRecord) {
          console.info('[webhooks/github] PR decision ignored — no matching adjudication record');
          return c.json({ processed: true });
        }

        const { state: afterDecision } = await itemStore.upsertResolvedProductDecision({
          externalId: parsed.externalId,
          decision: {
            fingerprint: decision.fingerprint,
            conflictKind: decision.conflictKind,
            conflictTitle: decision.conflictTitle,
            scope: decision.scope,
            chosenOption: decision.chosenOption,
            source: {
              provider: 'github',
              owner: event.owner,
              repo: event.repo,
              prNumber: event.prNumber,
              authorLogin: event.authorLogin,
            },
          },
          triggeredBy: 'webhook:pr-decision-comment',
        });

        // Gate dispatch on the post-upsert stage so a concurrent transition out
        // of code-review cannot enqueue a stale reviewer-fanout job.
        if (afterDecision.currentStage !== 'code-review') {
          console.info(
            `[webhooks/github] PR decision recorded without dispatch — item stage '${afterDecision.currentStage}'`,
          );
          return c.json({ processed: true });
        }

        const outcome = await scheduleItemDispatch({
          productSlug: config.product.slug,
          externalId: parsed.externalId,
          specialistId: 'reviewer-fanout',
          targetRevision: pr.headSha,
          prNumber: pr.number,
          triggeredBy: 'webhook:pr-decision-comment',
          ...request,
        });
        if (!outcome.scheduled && outcome.reason !== DUPLICATE_TARGET_REVISION) {
          await persistReviewDispatchIntent({
            ...request,
            productSlug: config.product.slug,
            externalId: parsed.externalId,
            specialistId: 'reviewer-fanout',
            prNumber: pr.number,
            targetRevision: pr.headSha,
            triggeredBy: 'webhook:pr-decision-comment',
          });
          console.info(
            `[webhooks/github] PR decision dispatch deferred for ${parsed.externalId}: ${outcome.reason}`,
          );
        }
      } catch (err) {
        console.error(
          '[webhooks/github] Failed to process PR decision comment:',
          err instanceof Error ? err.message : String(err),
        );
        // Transient failure after an authorized decision — ask GitHub to retry.
        return c.json({ error: 'Temporary failure processing PR decision' }, 503);
      }
    }
  } else if (event.type === 'pull_request_labeled') {
    try {
      await handleReadyLabel(event);
      if (
        event.label.toLowerCase() === REVIEW_LABEL &&
        !(await reconcileReviewItem(event, {
          kind: 'label',
          senderLogin: event.senderLogin,
          deliveryId,
          updatedAt: event.updatedAt,
        }))
      ) {
        return c.json({ error: 'Temporary failure processing the review request' }, 503);
      }
    } catch (err) {
      console.error(
        '[webhooks/github] Failed to process a label:',
        err instanceof Error ? err.message : String(err),
      );
      return c.json({ error: 'Temporary failure processing label' }, 503);
    }
  } else if (event.type === 'pull_request_unlabeled' || event.type === 'pull_request_closed') {
    if (event.type === 'pull_request_unlabeled' && event.label.toLowerCase() !== REVIEW_LABEL) {
      return c.json({ processed: true });
    }
    const kind = event.type === 'pull_request_unlabeled' ? 'unlabeled' : 'closed';
    if (!(await tryReconcileReviewItem(event, { kind, deliveryId, updatedAt: event.updatedAt }))) {
      return c.json({ error: 'Temporary failure updating the review item' }, 503);
    }
  } else if (event.type === 'pull_request_synchronized') {
    const parsed = parseArtifactBranch(event.headRef);
    if (!event.headRef.startsWith('helm/')) {
      const trigger = {
        kind: 'push',
        before: event.before,
        after: event.before ? event.headSha : undefined,
        newBaseRef: event.newBaseRef,
        deliveryId,
        updatedAt: event.updatedAt,
      } as const;
      if (!(await tryReconcileReviewItem(event, trigger))) {
        return c.json({ error: 'Temporary failure updating the review item' }, 503);
      }
    }
    // The approval record is invalidated before anything is scheduled (#175).
    let lifecycle: SynchronizeOutcome | undefined;
    try {
      lifecycle = await applySynchronizeToApproval(event, deliveryId);
    } catch (err) {
      console.error(
        '[webhooks/github] Failed to record a new head:',
        err instanceof Error ? err.message : String(err),
      );
      return c.json({ error: 'Temporary failure recording the new head' }, 503);
    }
    if (lifecycle === 'unreviewed' && parsed) {
      try {
        await queueUnreviewedHead(event, parsed);
      } catch (err) {
        console.error(
          '[webhooks/github] Failed to queue an unreviewed head:',
          err instanceof Error ? err.message : String(err),
        );
        return c.json({ error: 'Temporary failure queuing the new head' }, 503);
      }
      return c.json({ processed: true });
    }
    // A stale delivery's head is gone; the push that replaced it brings its own.
    if (lifecycle === 'own' || lifecycle === 'redelivery' || lifecycle === 'stale') {
      console.info(`[webhooks/github] PR sync needs no review — ${lifecycle} push`);
      return c.json({ processed: true });
    }
    // For a PR with a record, own pushes were matched above: the sender no
    // longer decides whether a new head is reviewed.
    const newHead = lifecycle === 'foreign' || lifecycle === 'unqueued';
    const ignoredSender = !newHead && isOrchestratorSender(event.senderLogin);
    // The record already counts this delivery: a head left without a pass needs
    // the redelivery.
    const retryLater = () =>
      c.json({ error: 'Temporary failure queuing the review of the new head' }, 503);
    if (parsed?.kind === 'impl') {
      if (ignoredSender) {
        console.info(
          `[webhooks/github] impl PR sync ignored — orchestrator sender '${event.senderLogin}'`,
        );
      } else {
        try {
          const config = await getProductConfig();
          const itemStore = await getItemStore(config.product.slug);
          const item = await itemStore.get(parsed.externalId);
          if (item?.currentStage === 'code-review') {
            const outcome = await scheduleItemDispatch({
              productSlug: config.product.slug,
              externalId: parsed.externalId,
              specialistId: 'reviewer-fanout',
              targetRevision: event.headSha,
              prNumber: event.prNumber,
              triggeredBy: 'webhook:impl-pr-sync',
            });
            if (!outcome.scheduled && outcome.reason !== DUPLICATE_TARGET_REVISION) {
              if (event.headSha || event.prNumber !== undefined) {
                await persistReviewDispatchIntent({
                  productSlug: config.product.slug,
                  externalId: parsed.externalId,
                  specialistId: 'reviewer-fanout',
                  prNumber: event.prNumber,
                  targetRevision: event.headSha,
                  triggeredBy: 'webhook:impl-pr-sync',
                });
              }
              console.info(
                `[webhooks/github] impl PR sync for ${parsed.externalId} — dispatch deferred: ${outcome.reason}`,
              );
            }
          } else {
            console.info(
              `[webhooks/github] impl PR sync for ${parsed.externalId} ignored — stage '${item?.currentStage ?? 'missing'}' (expected code-review)`,
            );
          }
        } catch (err) {
          console.error(
            '[webhooks/github] Failed to schedule impl PR sync dispatch:',
            err instanceof Error ? err.message : String(err),
          );
          if (newHead) return retryLater();
        }
      }
    } else if (parsed?.kind === 'spec' || parsed?.kind === 'plan') {
      if (ignoredSender) {
        console.info(
          `[webhooks/github] ${parsed.kind} PR sync ignored — orchestrator sender '${event.senderLogin}'`,
        );
      } else {
        try {
          const config = await getProductConfig();
          const itemStore = await getItemStore(config.product.slug);
          if (config.review?.early_loop?.enabled !== true) {
            console.info('[webhooks/github] draft PR sync ignored — early review loop disabled');
            return c.json({ processed: true });
          }
          const repo = parseGitHubRepoUrl(config.knowledge_repo.url);
          if (event.owner !== repo.owner || event.repo !== repo.repo) {
            console.info('[webhooks/github] draft PR sync ignored — repository mismatch');
            return c.json({ processed: true });
          }
          if (event.headOwner !== repo.owner || event.headRepo !== repo.repo) {
            console.info(
              `[webhooks/github] draft PR sync ignored — head repo '${event.headOwner}/${event.headRepo}' is not canonical knowledge repo`,
            );
            return c.json({ processed: true });
          }

          const item = await itemStore.get(parsed.externalId);
          const expectedStage = parsed.kind === 'spec' ? 'spec-draft' : 'plan-draft';
          const specialistId =
            parsed.kind === 'spec' ? 'spec-draft-reviewer' : 'plan-draft-reviewer';
          if (item?.currentStage === expectedStage && item.productSlug === config.product.slug) {
            const outcome = await scheduleItemDispatch({
              productSlug: config.product.slug,
              externalId: parsed.externalId,
              specialistId,
              targetRevision: event.headSha,
              prNumber: event.prNumber,
              triggeredBy: `webhook:${parsed.kind}-pr-sync`,
            });
            if (!outcome.scheduled && outcome.reason !== DUPLICATE_TARGET_REVISION) {
              if (
                outcome.reason !== DRAFT_REVIEWER_NO_LONGER_APPLICABLE &&
                (event.headSha || event.prNumber !== undefined)
              ) {
                await persistReviewDispatchIntent({
                  productSlug: config.product.slug,
                  externalId: parsed.externalId,
                  specialistId,
                  prNumber: event.prNumber,
                  targetRevision: event.headSha,
                  triggeredBy: `webhook:${parsed.kind}-pr-sync`,
                });
              }
              console.info(
                `[webhooks/github] ${parsed.kind} PR sync for ${parsed.externalId} — dispatch deferred: ${outcome.reason}`,
              );
            }
          } else if (
            item?.productSlug === config.product.slug &&
            isBeforeWorkflowStage(item.currentStage, expectedStage)
          ) {
            if (event.headSha || event.prNumber !== undefined) {
              await persistReviewDispatchIntent({
                productSlug: config.product.slug,
                externalId: parsed.externalId,
                specialistId,
                prNumber: event.prNumber,
                targetRevision: event.headSha,
                triggeredBy: `webhook:${parsed.kind}-pr-sync:awaiting-${expectedStage}`,
              });
            }
            console.info(
              `[webhooks/github] ${parsed.kind} PR sync for ${parsed.externalId} queued — stage '${item.currentStage}' (expected ${expectedStage})`,
            );
          } else if (!item) {
            if (event.headSha || event.prNumber !== undefined) {
              await persistReviewDispatchIntent({
                productSlug: config.product.slug,
                externalId: parsed.externalId,
                specialistId,
                prNumber: event.prNumber,
                targetRevision: event.headSha,
                expiresAt: orphanReviewDispatchExpiresAt(),
                triggeredBy: `webhook:${parsed.kind}-pr-sync:awaiting-item-created`,
              });
            }
            console.info(
              `[webhooks/github] ${parsed.kind} PR sync for ${parsed.externalId} queued — item not found`,
            );
          } else {
            console.info(
              `[webhooks/github] ${parsed.kind} PR sync for ${parsed.externalId} ignored — stage '${item?.currentStage ?? 'missing'}' (expected ${expectedStage})`,
            );
          }
        } catch (err) {
          console.error(
            '[webhooks/github] Failed to schedule draft PR sync dispatch:',
            err instanceof Error ? err.message : String(err),
          );
          if (newHead) return retryLater();
        }
      }
    }
  } else if (event.type === 'external_review_ready') {
    try {
      const config = await getProductConfig();
      const itemStore = await getItemStore(config.product.slug);
      if (config.review?.external?.resume_on_check_run === false) {
        console.info('[webhooks/github] external review readiness ignored — resume disabled');
        return c.json({ processed: true });
      }
      if (config.review?.external?.provider !== event.provider) {
        console.info('[webhooks/github] external review readiness ignored — provider mismatch');
        return c.json({ processed: true });
      }

      let artifactKind: ReviewReadinessArtifactKind | null = null;
      let externalId: string | null = null;
      let prNumber: number | null = event.prNumber ?? null;
      let matchedByRevision = false;
      let matchedItem: Awaited<ReturnType<typeof itemStore.get>> | null = null;

      // Revision-first: locate the pending intent by SHA, then validate optional
      // branch/PR metadata against that match so multi-PR payloads cannot steer.
      const matched = await peekPendingExternalReviewByRevision({
        productSlug: config.product.slug,
        provider: event.provider,
        targetRevision: event.targetRevision,
      });
      if (matched) {
        matchedItem = await itemStore.get(matched.externalId);
        const matchedArtifactKind = artifactKindForPendingExternalReview(
          matched.specialistId,
          matchedItem?.currentStage,
        );
        if (matched.targetRevision !== event.targetRevision) {
          console.info('[webhooks/github] external review readiness ignored — SHA/intent mismatch');
          return c.json({ processed: true });
        }
        if (event.headRef) {
          const parsed = parseArtifactBranch(event.headRef);
          if (parsed?.kind !== 'impl' && parsed?.kind !== 'spec' && parsed?.kind !== 'plan') {
            console.info('[webhooks/github] external review readiness ignored — non-artifact ref');
            return c.json({ processed: true });
          }
          if (parsed.externalId !== matched.externalId) {
            console.info(
              '[webhooks/github] external review readiness ignored — headRef/item mismatch',
            );
            return c.json({ processed: true });
          }
          if (parsed.kind !== matchedArtifactKind) {
            console.info(
              '[webhooks/github] external review readiness ignored — artifact/intent mismatch',
            );
            return c.json({ processed: true });
          }
          artifactKind = parsed.kind;
        } else {
          artifactKind = matchedArtifactKind;
        }
        if (event.prNumber !== undefined && event.prNumber !== matched.prNumber) {
          console.info('[webhooks/github] external review readiness ignored — PR/intent mismatch');
          return c.json({ processed: true });
        }
        externalId = matched.externalId;
        prNumber = matched.prNumber;
        matchedByRevision = true;
      } else if (event.headRef) {
        const parsed = parseArtifactBranch(event.headRef);
        if (parsed?.kind !== 'impl' && parsed?.kind !== 'spec' && parsed?.kind !== 'plan') {
          console.info('[webhooks/github] external review readiness ignored — non-artifact ref');
          return c.json({ processed: true });
        }
        artifactKind = parsed.kind;
        externalId = parsed.externalId;
      } else {
        // No intent yet and no branch to name the item: the provider finished
        // before the review loop parked its intent (#135). Keep the signal so
        // the loop can replay it when it defers on this revision.
        await recordEarlyExternalReviewReadiness({
          product: config,
          provider: event.provider,
          targetRevision: event.targetRevision,
          prNumber: event.prNumber,
          owner: event.owner,
          repo: event.repo,
          triggeredBy: 'webhook:external-review-ready',
        });
        return c.json({ processed: true });
      }

      if (prNumber === null || externalId === null || artifactKind === null) {
        console.info('[webhooks/github] external review readiness ignored — missing PR identity');
        return c.json({ processed: true });
      }

      const expectedRepo =
        artifactKind === 'impl'
          ? getPrimaryCodeRepo(config)
          : parseGitHubRepoUrl(config.knowledge_repo.url);
      if (event.owner !== expectedRepo.owner || event.repo !== expectedRepo.repo) {
        console.info('[webhooks/github] external review readiness ignored — repository mismatch');
        return c.json({ processed: true });
      }

      const expectedStage = stageForReviewReadiness(artifactKind);
      const item =
        matchedItem?.externalId === externalId ? matchedItem : await itemStore.get(externalId);
      if (item?.productSlug !== config.product.slug || item.currentStage !== expectedStage) {
        if (
          (artifactKind === 'spec' || artifactKind === 'plan') &&
          (!item ||
            (item.productSlug === config.product.slug &&
              isBeforeWorkflowStage(item.currentStage, expectedStage)))
        ) {
          // Convert pending_external_review → review_dispatch so stage-transition
          // replay can resume; leaving the pending row alone strands readiness
          // until expiry because replay only walks review_dispatch intents.
          const specialistId = matched?.specialistId ?? specialistForReviewReadiness(artifactKind);
          await persistReviewDispatchIntent({
            productSlug: config.product.slug,
            externalId,
            specialistId,
            prNumber: prNumber ?? undefined,
            targetRevision: event.targetRevision,
            triggeredBy: 'webhook:external-review-ready:awaiting-draft-stage',
          });
          // Clear the matched slot (may be legacy/unscoped). When the match was
          // specialist-scoped, also drop a leftover legacy pending row so the
          // same readiness signal cannot duplicate-replay.
          await clearPendingExternalReview({
            productSlug: config.product.slug,
            externalId,
            specialistId: matched?.specialistId,
            provider: event.provider,
            prNumber: prNumber ?? undefined,
            targetRevision: event.targetRevision,
          });
          if (matched?.specialistId) {
            await clearPendingExternalReview({
              productSlug: config.product.slug,
              externalId,
              provider: event.provider,
              prNumber: prNumber ?? undefined,
              targetRevision: event.targetRevision,
            });
          }
          console.info(
            `[webhooks/github] external review readiness re-parked — item not yet in ${expectedStage}`,
          );
          return c.json({ processed: true });
        }
        if (
          artifactKind === 'impl' &&
          !matchedByRevision &&
          item?.productSlug === config.product.slug &&
          isBeforeWorkflowStage(item.currentStage, expectedStage)
        ) {
          // The provider can finish right after the implementer's push, before
          // the item reaches code-review and the loop parks its intent (#135).
          // Keep the signal for the loop to replay when it defers.
          await recordEarlyExternalReviewReadiness({
            product: config,
            provider: event.provider,
            targetRevision: event.targetRevision,
            prNumber,
            owner: event.owner,
            repo: event.repo,
            headRef: event.headRef,
            triggeredBy: 'webhook:external-review-ready',
          });
          return c.json({ processed: true });
        }
        await clearPendingExternalReview({
          productSlug: config.product.slug,
          externalId,
          specialistId: specialistForReviewReadiness(artifactKind),
          provider: event.provider,
          prNumber: prNumber ?? undefined,
          targetRevision: event.targetRevision,
        });
        console.info(
          `[webhooks/github] external review readiness ignored — item not in ${expectedStage}`,
        );
        return c.json({ processed: true });
      }
      const outcome = matchedByRevision
        ? await resumePendingExternalReviewByRevision({
            productSlug: config.product.slug,
            provider: event.provider,
            targetRevision: event.targetRevision,
            triggeredBy: 'webhook:external-review-ready',
          })
        : await resumePendingExternalReview({
            productSlug: config.product.slug,
            externalId,
            specialistId: specialistForReviewReadiness(artifactKind),
            provider: event.provider,
            prNumber,
            targetRevision: event.targetRevision,
            triggeredBy: 'webhook:external-review-ready',
          });
      if (
        !matchedByRevision &&
        !outcome.scheduled &&
        outcome.reason === NO_MATCHING_PENDING_EXTERNAL_REVIEW
      ) {
        // Same race as above, reached through the head-ref path (#135).
        await recordEarlyExternalReviewReadiness({
          product: config,
          provider: event.provider,
          targetRevision: event.targetRevision,
          prNumber,
          owner: event.owner,
          repo: event.repo,
          headRef: event.headRef,
          triggeredBy: 'webhook:external-review-ready',
        });
      } else if (!outcome.scheduled && outcome.reason !== DUPLICATE_TARGET_REVISION) {
        console.info(
          `[webhooks/github] external review readiness did not resume ${externalId}: ${outcome.reason}`,
        );
      }
    } catch (err) {
      console.error(
        '[webhooks/github] Failed to process external review readiness:',
        err instanceof Error ? err.message : String(err),
      );
      return c.json({ error: 'Temporary failure processing external review readiness' }, 503);
    }
  } else if (event.type === 'pull_request_merged') {
    try {
      await reconcileMergedArtifactPullRequest({
        repository: event.owner && event.repo ? { owner: event.owner, repo: event.repo } : null,
        pullRequestId: event.pullRequestId,
        pullRequestNumber: event.prNumber,
        headRef: event.headRef,
        merged: true,
        source: 'webhook',
      });
    } catch (err) {
      console.error(
        '[webhooks/github] Unexpected error during artifact merge reconciliation:',
        err,
      );
      return c.json({ error: 'Internal server error' }, 500);
    }
    if (
      !parseArtifactBranch(event.headRef) &&
      !(await tryReconcileReviewItem(event, {
        kind: 'closed',
        deliveryId,
        updatedAt: event.updatedAt,
      }))
    ) {
      return c.json({ error: 'Temporary failure updating the review item' }, 503);
    }
  } else if (event.type === 'release_published') {
    // ADR-032: a published GitHub release ships the instance product. Bulk-
    // promote every item currently in `merged` to `released`. Single-product
    // instance, so no repo→product resolution is needed.
    //
    // The whole branch is wrapped: getItemStore()/getProductConfig()/list() run
    // before the per-item guard, so a throw there must still produce controlled
    // logging + a clean 500 rather than escaping to the default handler.
    try {
      const config = await getProductConfig();
      const itemStore = await getItemStore(config.product.slug);

      // Opt-out: a product whose terminal stage is `merged` has no user-facing
      // release step — the release event is a no-op for it.
      if (config.workflow.final_stage === 'merged') {
        console.info(
          `[webhooks/github] release '${event.tag}' ignored — product '${config.product.slug}' has final_stage=merged (no released stage)`,
        );
        return c.json({ processed: true });
      }

      const merged = (await itemStore.list()).filter(
        (item) => item.currentStage === 'merged' && !isReviewItem(item),
      );
      let promoted = 0;
      for (const item of merged) {
        try {
          // webhook:release is NOT tracker-originated → transitionItem writes the
          // released stage back to the tracker for each promoted item.
          await transitionItem({
            productSlug: config.product.slug,
            externalId: item.externalId,
            toStage: 'released',
            triggeredBy: 'webhook:release',
          });
          promoted++;
        } catch (err) {
          if (err instanceof WorkflowTransitionError || err instanceof ItemNotFoundError) {
            // Idempotent: the item moved or vanished between list() and transition().
            // Not a delivery problem — log and keep promoting the rest.
            console.error('[webhooks/github] Release promotion not applied:', err.message);
          } else {
            console.error('[webhooks/github] Unexpected error during release promotion:', err);
            return c.json({ error: 'Internal server error' }, 500);
          }
        }
      }
      console.info(
        `[webhooks/github] release '${event.tag}' promoted ${promoted}/${merged.length} merged item(s) → released`,
      );
    } catch (err) {
      console.error('[webhooks/github] Failed to process release_published event:', err);
      return c.json({ error: 'Internal server error' }, 500);
    }
  }

  return c.json({ processed: true });
});

/**
 * Side effects for a verified Linear webhook. Kept off the HTTP critical path
 * because Linear disables endpoints that do not ACK with HTTP 200 within 5s —
 * `replayPendingReviewDispatchForItem` may call GitHub and easily exceed that.
 */
type ArtifactPrEvent = {
  owner: string | null;
  repo: string | null;
  headOwner: string | null;
  headRepo: string | null;
  headRef: string;
  prNumber?: number;
};

/**
 * The PR behind a `helm/impl|spec|plan/*` event, when Helm's review loop handles
 * it: it already has a record, or its branch names a known item (#175).
 */
async function approvalPullRequest(event: ArtifactPrEvent) {
  const approvals = getReviewApprovalService();
  if (!approvals || !event.owner || !event.repo || event.prNumber === undefined) return null;
  const key = normalizePrKey({ owner: event.owner, repo: event.repo, prNumber: event.prNumber });
  if (!key) return null;
  // A record is proof enough: whatever product it belongs to, its marker must
  // follow the PR.
  const record = await approvals.getApproval(key);
  if (record) return { approvals, key, identity: record };
  const parsed = parseArtifactBranch(event.headRef);
  if (!parsed) return null;

  const config = await getProductConfig();
  const repoUrl = parsed.kind === 'impl' ? config.code_repos[0]?.url : config.knowledge_repo.url;
  if (!repoUrl) return null;
  const repo = parseGitHubRepoUrl(repoUrl);
  const same = (a: string | null, b: string) => a?.toLowerCase() === b.toLowerCase();
  // A fork can name a branch anything; only the product's own repo counts.
  if (
    !same(event.owner, repo.owner) ||
    !same(event.repo, repo.repo) ||
    !same(event.headOwner, repo.owner) ||
    !same(event.headRepo, repo.repo)
  ) {
    return null;
  }
  if (parsed.kind !== 'impl' && config.review?.early_loop?.enabled !== true) return null;
  const itemStore = await getItemStore(config.product.slug);
  const item = await itemStore.get(parsed.externalId);
  if (item?.productSlug !== config.product.slug) return null;
  return {
    approvals,
    key,
    identity: {
      productSlug: config.product.slug,
      externalId: parsed.externalId,
      artifact: parsed.kind,
    },
  };
}

/** `undefined` when the PR has no approval lifecycle to update. */
async function applySynchronizeToApproval(
  event: Extract<NormalizedEvent, { type: 'pull_request_synchronized' }>,
  deliveryId: string | undefined,
): Promise<SynchronizeOutcome | undefined> {
  if (!event.before || !event.headSha) return undefined;
  const handled = await approvalPullRequest(event);
  if (!handled) return undefined;
  const { productSlug, externalId, artifact } = handled.identity;
  // Review items track their own head: `reconcileReviewItem` already ran (#174).
  if (artifact === 'review') return undefined;
  return handled.approvals.onSynchronize(handled.key, {
    productSlug,
    externalId,
    artifact,
    before: event.before,
    after: event.headSha,
    deliveryId,
  });
}

/** Reviews the head Helm's own push left unapproved, whatever the item's stage. */
async function queueUnreviewedHead(
  event: Extract<NormalizedEvent, { type: 'pull_request_synchronized' }>,
  branch: { kind: ReviewReadinessArtifactKind; externalId: string },
): Promise<void> {
  const config = await getProductConfig();
  const request = {
    productSlug: config.product.slug,
    externalId: branch.externalId,
    specialistId: specialistForReviewReadiness(branch.kind),
    targetRevision: event.headSha,
    prNumber: event.prNumber,
    triggeredBy: `webhook:${branch.kind}-pr-sync`,
  };
  const outcome = await scheduleItemDispatch(request);
  if (!outcome.scheduled && outcome.reason !== DUPLICATE_TARGET_REVISION) {
    await persistReviewDispatchIntent(request);
  }
}

/** Reconciles the PR's review item (#174). `false` asks GitHub for a redelivery. */
async function reconcileReviewItem(
  event: { owner: string | null; repo: string | null; prNumber?: number | null },
  trigger: ReviewTrigger,
): Promise<boolean> {
  const reviews = getReviewItemService();
  const { owner, repo, prNumber } = event;
  if (!reviews || !owner || !repo || typeof prNumber !== 'number') return true;
  const result = await reviews.handle({ owner, repo, prNumber }, trigger);
  if (result.status === 'refused') {
    console.info(`[webhooks/github] review request not accepted — ${result.reason}`);
  }
  return result.status !== 'unavailable';
}

async function tryReconcileReviewItem(
  ...args: Parameters<typeof reconcileReviewItem>
): Promise<boolean> {
  try {
    return await reconcileReviewItem(...args);
  } catch (err) {
    console.error(
      '[webhooks/github] Failed to reconcile a review item:',
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/**
 * ADR-048's scoped authority: on an open PR with an active review item, a writer
 * of the PR's own repo may answer a product decision or accept a finding. For any
 * other PR this returns `not-a-review-item` and the `helm/impl/*` rule applies.
 */
async function recordOnReviewItem(
  event: Extract<NormalizedEvent, { type: 'pull_request_comment_created' }>,
  input: { decision: NormalizedProductDecision } | { accepted: ParsedAcceptedFinding },
  deliveryId: string | undefined,
): Promise<'not-a-review-item' | 'handled' | 'retry'> {
  const reviews = getReviewItemService();
  const { owner, repo, prNumber, authorLogin } = event;
  const active = await reviews?.findActive({ owner, repo, prNumber });
  if (!reviews || !active) return 'not-a-review-item';
  const { target, item } = active;
  const { externalId } = item;
  const ignored = (reason: string) => {
    console.info(`[webhooks/github] review item comment ignored — ${reason}`);
    return 'handled' as const;
  };
  const { github } = reviews;
  if (!authorLogin) return ignored('missing author login');
  if (!isWritePermission(await github.getPermission(owner, repo, authorLogin))) {
    return ignored(`unauthorized author '${authorLogin}'`);
  }
  if (!(await github.getPullRequestState(owner, repo, prNumber)).open) {
    return ignored('pull request is not open');
  }

  const itemStore = await getItemStore(target.product.product.slug);
  const source = { provider: 'github' as const, owner, repo, prNumber, authorLogin };
  let trigger: { id: string; recordedAt: string };
  if ('decision' in input) {
    const { fingerprint, conflictKind, conflictTitle, scope, chosenOption } = input.decision;
    const matches = decisionMatchesLatestAdjudication({
      decision: input.decision,
      externalId,
      adjudicationBodies: await github.listIssueCommentBodies(owner, repo, prNumber),
    });
    if (!matches) return ignored('no matching adjudication record');
    const { state } = await itemStore.upsertResolvedProductDecision({
      externalId,
      decision: { fingerprint, conflictKind, conflictTitle, scope, chosenOption, source },
      triggeredBy: 'webhook:pr-decision-comment',
    });
    const stored = state.resolvedProductDecisions?.find((d) => d.fingerprint === fingerprint);
    trigger = { id: `product:${fingerprint}`, recordedAt: stored!.recordedAt };
  } else {
    const { fingerprint, findingTitle, severity, rationale } = input.accepted;
    const { state } = await itemStore.upsertAcceptedFinding({
      externalId,
      finding: { fingerprint, findingTitle, severity: severity!.toUpperCase(), rationale, source },
      triggeredBy: 'webhook:pr-accept-finding-comment',
    });
    const stored = state.acceptedFindings?.find((f) => f.fingerprint === fingerprint);
    trigger = { id: `accept:${fingerprint}`, recordedAt: stored!.recordedAt };
  }
  const result = await reviews.reconcile(target, { kind: 'decision', ...trigger, deliveryId });
  return result.status === 'unavailable' ? 'retry' : 'handled';
}

/** Only Helm applies `ready-for-human-review` (#175, D2). */
async function handleReadyLabel(
  event: ArtifactPrEvent & { label: string; senderLogin: string | null },
): Promise<void> {
  if (event.label !== READY_LABEL) return;
  const handled = await approvalPullRequest(event);
  if (!handled) return;
  await handled.approvals.onReadyLabeled(handled.key, event.senderLogin);
}

/**
 * Operator accept-finding comment (ADR-043 §4).
 *
 * Deliberately a mirror of the product-decision branch above rather than a
 * second authorization model: same trust boundary (GitHub write access, an open
 * `helm/impl/*` PR on this product's repo), same ignore-vs-retry split, same
 * re-dispatch. It differs in two places — there is no adjudication record to
 * match against, because an accept settles no conflict, and the severity ceiling
 * is enforced here rather than in the parser so an out-of-policy comment is
 * dropped whole instead of half-recorded.
 */
async function handleAcceptFindingComment(
  c: Context,
  event: Extract<NormalizedEvent, { type: 'pull_request_comment_created' }>,
  acceptedFinding: ParsedAcceptedFinding,
  request: { requestId?: string },
  deliveryId: string | undefined,
) {
  const severity = acceptedFinding.severity;
  if (!isAcceptableSeverity(severity)) {
    // CRITICAL/HIGH (and an unstated severity) stay on the adjudication path,
    // where the trade-off is recorded against a named conflict.
    console.info(
      `[webhooks/github] Accept-finding ignored — severity '${severity ?? 'unstated'}' is not acceptable`,
    );
    return c.json({ processed: true });
  }

  try {
    const onReviewItem = await recordOnReviewItem(event, { accepted: acceptedFinding }, deliveryId);
    if (onReviewItem === 'handled') return c.json({ processed: true });
    if (onReviewItem === 'retry') {
      return c.json({ error: 'Temporary failure processing accept-finding' }, 503);
    }
    const config = await getProductConfig();
    const itemStore = await getItemStore(config.product.slug);
    const repo = getPrimaryCodeRepo(config);
    if (event.owner !== repo.owner || event.repo !== repo.repo) {
      console.info('[webhooks/github] Accept-finding ignored — repository mismatch');
      return c.json({ processed: true });
    }

    const githubToken = readGitHubTokenFromEnv();
    if (!githubToken) {
      console.error('[webhooks/github] GitHub credentials are not configured for accept-finding');
      return c.json({ error: 'GitHub credentials are not configured' }, 503);
    }

    if (!event.authorLogin) {
      console.info('[webhooks/github] Accept-finding ignored — missing author login');
      return c.json({ processed: true });
    }
    const authorized = await authorHasWriteAccess({
      product: config,
      login: event.authorLogin,
      githubToken,
    });
    if (!authorized) {
      console.info(
        `[webhooks/github] Accept-finding ignored — unauthorized author '${event.authorLogin}'`,
      );
      return c.json({ processed: true });
    }

    const pr = await resolveOpenPrMetadata({
      product: config,
      prNumber: event.prNumber,
      githubToken,
    });
    if (pr.owner !== event.owner || pr.repo !== event.repo || pr.number !== event.prNumber) {
      console.info('[webhooks/github] Accept-finding ignored — PR metadata mismatch');
      return c.json({ processed: true });
    }

    const parsed = parseArtifactBranch(pr.headRef);
    if (parsed?.kind !== 'impl') {
      console.info('[webhooks/github] Accept-finding ignored — PR is not an impl branch');
      return c.json({ processed: true });
    }

    const item = await itemStore.get(parsed.externalId);
    if (item?.productSlug !== config.product.slug) {
      console.info(
        `[webhooks/github] Accept-finding ignored — item stage '${item?.currentStage ?? 'missing'}'`,
      );
      return c.json({ processed: true });
    }

    const { state: afterAccept, inserted } = await itemStore.upsertAcceptedFinding({
      externalId: parsed.externalId,
      finding: {
        fingerprint: acceptedFinding.fingerprint,
        findingTitle: acceptedFinding.findingTitle,
        severity: severity.toUpperCase(),
        rationale: acceptedFinding.rationale,
        source: {
          provider: 'github',
          owner: event.owner,
          repo: event.repo,
          prNumber: event.prNumber,
          authorLogin: event.authorLogin,
        },
      },
      triggeredBy: 'webhook:pr-accept-finding-comment',
    });

    if (!inserted) {
      console.info(
        `[webhooks/github] Accept-finding already recorded for ${parsed.externalId} — no dispatch`,
      );
      return c.json({ processed: true });
    }

    // Gate dispatch on the post-upsert stage so a concurrent transition out of
    // code-review cannot enqueue a stale reviewer-fanout job.
    if (afterAccept.currentStage !== 'code-review') {
      console.info(
        `[webhooks/github] Accept-finding recorded without dispatch — item stage '${afterAccept.currentStage}'`,
      );
      return c.json({ processed: true });
    }

    const outcome = await scheduleItemDispatch({
      productSlug: config.product.slug,
      externalId: parsed.externalId,
      specialistId: 'reviewer-fanout',
      targetRevision: pr.headSha,
      prNumber: pr.number,
      triggeredBy: 'webhook:pr-accept-finding-comment',
      ...request,
    });
    if (!outcome.scheduled && outcome.reason !== DUPLICATE_TARGET_REVISION) {
      await persistReviewDispatchIntent({
        ...request,
        productSlug: config.product.slug,
        externalId: parsed.externalId,
        specialistId: 'reviewer-fanout',
        prNumber: pr.number,
        targetRevision: pr.headSha,
        triggeredBy: 'webhook:pr-accept-finding-comment',
      });
      console.info(
        `[webhooks/github] Accept-finding dispatch deferred for ${parsed.externalId}: ${outcome.reason}`,
      );
    }
  } catch (err) {
    console.error(
      '[webhooks/github] Failed to process accept-finding comment:',
      err instanceof Error ? err.message : String(err),
    );
    // Transient failure after an authorized accept — ask GitHub to retry.
    return c.json({ error: 'Temporary failure processing accept-finding' }, 503);
  }

  return c.json({ processed: true });
}

async function processLinearWebhookEvent(
  config: Awaited<ReturnType<typeof getProductConfig>>,
  event: NormalizedEvent,
): Promise<void> {
  if (event.type === 'item_created') {
    let createdOrExists = false;
    try {
      // webhook:linear is tracker-originated → createItem's writeback is
      // anti-echo-skipped (the issue already exists in Linear).
      await createItem({
        externalId: event.externalId,
        productSlug: config.product.slug,
        triggeredBy: 'webhook:linear',
      });
      createdOrExists = true;
    } catch (err) {
      if (err instanceof ItemAlreadyExistsError) {
        // Idempotent — item already exists, treat as success.
        createdOrExists = true;
      } else {
        console.error('[webhooks/linear] Unexpected error creating item:', err);
        return;
      }
    }
    if (createdOrExists) {
      try {
        await replayPendingReviewDispatchForItem({
          product: config,
          productSlug: config.product.slug,
          externalId: event.externalId,
        });
      } catch (err) {
        console.error(
          '[webhooks/linear] Pending review replay after item creation failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return;
  }

  if (event.type === 'item_updated' && event.subStage != null) {
    try {
      // webhook:linear is tracker-originated → transitionItem's writeback is
      // anti-echo-skipped, preventing a tracker→store→tracker echo loop.
      await transitionItem({
        productSlug: config.product.slug,
        externalId: event.externalId,
        toStage: event.subStage,
        triggeredBy: 'webhook:linear',
      });
    } catch (err) {
      if (err instanceof WorkflowTransitionError || err instanceof ItemNotFoundError) {
        // Not a delivery problem — still attempt replay below so a prior
        // successful transition whose replay failed can recover on retry.
        console.error('[webhooks/linear] Transition not applied:', err.message);
      } else {
        console.error('[webhooks/linear] Unexpected error during transition:', err);
        return;
      }
    }
    try {
      await replayPendingReviewDispatchForItem({
        product: config,
        productSlug: config.product.slug,
        externalId: event.externalId,
      });
    } catch (err) {
      console.error(
        '[webhooks/linear] Pending review replay failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
    return;
  }

  if (event.type === 'comment_added') {
    console.info(`[webhooks/linear] comment_added on ${event.externalId} — no action in v0`);
  }
}

// ── POST /api/webhooks/linear ─────────────────────────────────────────────────

webhooksRouter.post('/webhooks/linear', async (c) => {
  // a. Guard: product must use Linear and have a webhook secret configured.
  const config = await getProductConfig();
  if (config.issue_tracker.provider !== 'linear') {
    console.error('[webhooks/linear] Product is not configured with provider linear');
    return c.json({ error: 'Webhook endpoint not configured for this provider' }, 503);
  }

  const secretEnv = config.issue_tracker.webhook_secret_env;
  const secret = process.env[secretEnv]?.trim();
  if (!secret) {
    console.error(`[webhooks/linear] ${secretEnv} is not configured`);
    return c.json({ error: 'Webhook endpoint not configured' }, 503);
  }

  // b. Read raw body as text — MUST happen before JSON parse so the original
  //    byte sequence is preserved for signature verification.
  const rawBody = await c.req.text();

  // c. Verify HMAC-SHA256 signature before touching the payload.
  //    Linear sends the hex digest in Linear-Signature (no prefix).
  const sigHeader = c.req.header('linear-signature');
  if (!verifyLinearSignature(rawBody, sigHeader, secret)) {
    return c.body(null, 401);
  }

  // d. JSON parse only after signature is confirmed.
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  // e. Parse into a NormalizedEvent.
  const adapter = await getIssueTrackerAdapter();
  const event = adapter.parseWebhook(body);

  // f. Defense-in-depth: validate externalId from webhook payload before using it.
  if (event.type !== 'unknown') {
    const externalId = 'externalId' in event ? event.externalId : null;
    if (typeof externalId === 'string' && !EXTERNAL_ID_REGEX.test(externalId)) {
      console.error(`[webhooks/linear] Rejected invalid externalId from event: ${event.type}`);
      return c.json({ processed: true });
    }
  }

  // g. ACK immediately, then process. Linear disables webhooks that exceed a 5s
  //    response deadline; create/transition/replay (GitHub lookups) must not run
  //    on the request path. Side effects are idempotent (create exists, invalid
  //    transitions no-op) so dropping Linear retries after ACK is safe.
  void processLinearWebhookEvent(config, event).catch((err) => {
    console.error(
      '[webhooks/linear] Background processing failed:',
      err instanceof Error ? err.message : String(err),
    );
  });

  return c.json({ processed: true });
});
