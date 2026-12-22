import { Hono } from 'hono';
import { z } from 'zod';
import { WORKFLOW_STAGES } from '@helm/workflow';
import { ReviewItemNotAllowedError } from '../services/errors.js';
import { EXTERNAL_ID_REGEX, isReviewItem } from '../services/types.js';
import { mapErrorToResponse, validateExternalId } from '../lib/http-errors.js';
import { getItemStore, getProductConfig } from '../services/index.js';
import { createItem, transitionItem } from '../services/item-service.js';
import { readGitHubTokenFromEnv } from '../lib/github-token.js';
import {
  GitHubPullRequestLookupError,
  type GitHubPullRequestLookupErrorCode,
  resolveCurrentPullRequestState,
} from '../services/github-pull-requests.js';
import {
  isRepositoryConfiguredForProduct,
  reconcileMergedArtifactPullRequest,
  reconciliationInputFromCurrentPullRequestState,
} from '../services/merge-reconciliation.js';

// NOTE: No authentication in v0. This server is self-hosted single-user.
// Authentication and authorization enter in v1+ with multi-tenant support.

export const itemsRouter = new Hono();

// ── Request schemas ───────────────────────────────────────────────────────────

const CreateItemBodySchema = z
  .object({
    externalId: z.string().regex(EXTERNAL_ID_REGEX, 'Invalid externalId format'),
    triggeredBy: z.string().min(1),
  })
  .strict();

const TransitionBodySchema = z
  .object({
    toStage: z.enum(WORKFLOW_STAGES),
    triggeredBy: z.string().min(1),
    note: z.string().optional(),
  })
  .strict();

const GitHubRepoSegmentSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9_.-]+$/)
  .refine((value) => value !== '.' && value !== '..', {
    message: 'Repository owner/repo must not be "." or ".."',
  });

const ReconcilePullRequestBodySchema = z
  .object({
    repository: z
      .object({
        owner: GitHubRepoSegmentSchema,
        repo: GitHubRepoSegmentSchema,
      })
      .strict(),
    pullRequestNumber: z.number().int().positive(),
  })
  .strict();

function mapGitHubPullRequestLookupError(err: GitHubPullRequestLookupError): {
  body: { error: string; code: GitHubPullRequestLookupErrorCode };
  status: 404 | 502 | 503 | 504;
} {
  switch (err.code) {
    case 'not_found':
      return { body: { error: 'Pull request not found', code: err.code }, status: 404 };
    case 'rate_limited':
      return { body: { error: 'GitHub rate limit exceeded', code: err.code }, status: 503 };
    case 'timeout':
      return {
        body: { error: 'GitHub pull request lookup timed out', code: err.code },
        status: 504,
      };
    case 'unauthorized':
    case 'forbidden':
    case 'bad_response':
    case 'upstream_failure':
      return { body: { error: 'Failed to resolve pull request', code: err.code }, status: 502 };
  }
}

// ── Error → HTTP status mapping ───────────────────────────────────────────────
// 400 Bad Request:          Zod validation failure, invalid externalId path param
// 404 Not Found:            ItemNotFoundError
// 409 Conflict:             ItemAlreadyExistsError, ReviewItemNotAllowedError
// 422 Unprocessable Entity: WorkflowTransitionError (item exists + inputs valid,
//                           but the specific transition is not permitted right now)
// 500 Internal Server Error: product config unavailable, unexpected errors

// ── POST /api/items ───────────────────────────────────────────────────────────

itemsRouter.post('/items', async (c) => {
  const bodyResult = CreateItemBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!bodyResult.success) {
    return c.json({ error: 'Invalid request body', details: bodyResult.error.issues }, 400);
  }

  // productSlug comes from the loaded Product config — NOT from the request body.
  // Callers cannot create items with arbitrary product slugs.
  let productSlug: string;
  try {
    const config = await getProductConfig();
    productSlug = config.product.slug;
  } catch (err) {
    // Log full error server-side for operator diagnostics; return a generic
    // message to the client to avoid leaking filesystem paths or config details.
    console.error('[items] Failed to load product config:', err);
    return c.json({ error: 'Failed to load product config' }, 500);
  }

  try {
    // createItem wraps store.create with best-effort tracker writeback of the
    // initial stage label (ADR-033). API creates are not tracker-originated, so
    // the discovery label is written back.
    const item = await createItem({
      externalId: bodyResult.data.externalId,
      productSlug,
      triggeredBy: bodyResult.data.triggeredBy,
    });
    return c.json(item, 201);
  } catch (err) {
    const mapped = mapErrorToResponse(err);
    // Unrecognised errors keep flowing to Hono's default handler (preserves the
    // existing generic 500). Only the canonical error classes map to JSON here.
    if (mapped.status === 500) throw err;
    return c.json(mapped.body, mapped.status);
  }
});

// ── GET /api/items ────────────────────────────────────────────────────────────

itemsRouter.get('/items', async (c) => {
  // Legacy endpoint: scoped to the primary product (ADR-004).
  const config = await getProductConfig();
  const store = await getItemStore(config.product.slug);
  const items = await store.list();
  return c.json(items.filter((item) => !isReviewItem(item)));
});

// ── POST /api/items/:externalId/transitions ───────────────────────────────────

itemsRouter.post('/items/:externalId/transitions', async (c) => {
  const idResult = validateExternalId(c.req.param('externalId'));
  if (!idResult.ok) {
    return c.json(idResult.response.body, idResult.response.status);
  }
  const externalId = idResult.value;

  const bodyResult = TransitionBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!bodyResult.success) {
    return c.json({ error: 'Invalid request body', details: bodyResult.error.issues }, 400);
  }

  try {
    // transitionItem wraps store.transition with best-effort tracker writeback
    // of the new stage (ADR-033).
    const config = await getProductConfig();
    const item = await transitionItem({
      productSlug: config.product.slug,
      externalId,
      toStage: bodyResult.data.toStage,
      triggeredBy: bodyResult.data.triggeredBy,
      note: bodyResult.data.note,
    });
    return c.json(item);
  } catch (err) {
    const mapped = mapErrorToResponse(err);
    if (mapped.status === 500) throw err;
    return c.json(mapped.body, mapped.status);
  }
});

// ── POST /api/items/:externalId/merge-reconciliation ─────────────────────────

itemsRouter.post('/items/:externalId/merge-reconciliation', async (c) => {
  const idResult = validateExternalId(c.req.param('externalId'));
  if (!idResult.ok) {
    return c.json(idResult.response.body, idResult.response.status);
  }
  const externalId = idResult.value;

  const bodyResult = ReconcilePullRequestBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!bodyResult.success) {
    return c.json({ error: 'Invalid request body', details: bodyResult.error.issues }, 400);
  }

  const githubToken = readGitHubTokenFromEnv();
  if (!githubToken) {
    console.error('[items] GitHub credentials are not configured for merge reconciliation');
    return c.json({ error: 'GitHub credentials are not configured' }, 503);
  }

  let product;
  try {
    product = await getProductConfig();
  } catch (err) {
    console.error('[items] Failed to load product config for merge reconciliation:', err);
    return c.json({ error: 'Product configuration unavailable' }, 500);
  }

  // Review items end with their PR and never merge into the workflow (ADR-048).
  const item = await (await getItemStore(product.product.slug)).get(externalId);
  if (item && isReviewItem(item)) {
    return c.json({ error: new ReviewItemNotAllowedError(externalId).message }, 409);
  }

  // Allowlist before any GitHub call so the shared token cannot probe arbitrary repos.
  if (!isRepositoryConfiguredForProduct(product, bodyResult.data.repository)) {
    return c.json(
      {
        error: 'Repository is not configured for this product',
        code: 'repository_not_allowed',
      },
      400,
    );
  }

  try {
    const pr = await resolveCurrentPullRequestState({
      repository: bodyResult.data.repository,
      pullRequestNumber: bodyResult.data.pullRequestNumber,
      githubToken,
    });
    const result = await reconcileMergedArtifactPullRequest(
      reconciliationInputFromCurrentPullRequestState(pr, externalId),
    );
    return c.json(result);
  } catch (err) {
    if (err instanceof GitHubPullRequestLookupError) {
      console.error('[items] Failed to resolve pull request for merge reconciliation:', err);
      const mapped = mapGitHubPullRequestLookupError(err);
      return c.json(mapped.body, mapped.status);
    }
    const mapped = mapErrorToResponse(err);
    if (mapped.status === 500) throw err;
    return c.json(mapped.body, mapped.status);
  }
});
