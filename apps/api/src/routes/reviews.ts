import { Hono } from 'hono';
import { z } from 'zod';
import { parsePullRequestUrl } from '../lib/pull-request-url.js';
import { getItemStore, getJobStore, getProductRegistry } from '../services/index.js';
import { getReviewItemService, type ReviewRefusal } from '../services/review-items.js';
import { isReviewItem } from '../services/types.js';
import { buildUsageReport } from '../services/usage.js';

/** Review items (#174, ADR-048). Behind the operator token (ADR-045). */
export const reviewsRouter = new Hono();

const RequestReviewBodySchema = z.object({ prUrl: z.string().min(1).max(300) }).strict();
const SlugSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9-]+$/);

const REFUSALS: Record<ReviewRefusal, { status: 409 | 422; error: string }> = {
  pull_request_closed: { status: 409, error: 'The pull request is closed' },
  review_item_ended: {
    status: 409,
    error: 'The review of this pull request ended when it was closed; open a new one',
  },
  label_application_ambiguous: {
    status: 409,
    error: 'The helm:review label changed during the request; try again',
  },
  fork_head: { status: 422, error: 'The head branch is not in the base repository' },
  helm_branch: { status: 422, error: "helm/ branches belong to Helm's own workflow" },
  release_branch: { status: 422, error: 'Release branches are not reviewed' },
  no_write_permission: { status: 422, error: 'The review request is not authorized' },
};

// ── POST /api/reviews ─────────────────────────────────────────────────────────

reviewsRouter.post('/reviews', async (c) => {
  const body = RequestReviewBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) {
    return c.json({ error: 'Invalid request body', details: body.error.issues }, 400);
  }
  const pr = parsePullRequestUrl(body.data.prUrl);
  if (!pr) {
    return c.json(
      { error: 'prUrl must be https://github.com/<owner>/<repo>/pull/<number>', reason: 'bad_url' },
      400,
    );
  }
  const reviews = getReviewItemService();
  if (!reviews) return c.json({ error: 'Reviews are not available' }, 503);

  try {
    const result = await reviews.handle(pr, { kind: 'api' });
    switch (result.status) {
      case 'ok':
        return c.json({ item: result.item, queuedHead: result.activeHead }, 202);
      case 'refused': {
        const { status, error } = REFUSALS[result.reason];
        return c.json({ error, reason: result.reason }, status);
      }
      case 'ignored':
        return c.json(
          { error: 'The repository cannot be reviewed', reason: result.reason },
          result.reason === 'repository_not_registered' ? 422 : 409,
        );
      case 'unavailable':
        return result.notFound
          ? c.json({ error: 'Pull request not found', reason: 'not_found' }, 404)
          : c.json({ error: 'GitHub could not be read or updated; nothing was queued' }, 502);
    }
  } catch (err) {
    console.error(
      '[reviews] Failed to request a review:',
      err instanceof Error ? err.message : String(err),
    );
    return c.json({ error: 'Failed to request the review' }, 500);
  }
});

// ── GET /api/products/:slug/reviews ───────────────────────────────────────────

reviewsRouter.get('/products/:slug/reviews', async (c) => {
  const slug = c.req.param('slug');
  if (!SlugSchema.safeParse(slug).success) return c.json({ error: 'Invalid product slug' }, 400);
  try {
    const product = (await getProductRegistry()).find((p) => p.product.slug === slug);
    if (!product) return c.json({ error: `Product not found: ${slug}` }, 404);
    const items = (await (await getItemStore(slug)).list()).filter(isReviewItem);
    const jobs = await (await getJobStore()).listJobsForProduct(slug);
    const reviews = items
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(({ externalId, review, createdAt, updatedAt }) => ({
        externalId,
        owner: review.owner,
        repo: review.repo,
        prNumber: review.prNumber,
        prUrl: review.prUrl,
        status: review.status,
        lastReviewedSha: review.lastPass?.reviewedSha ?? null,
        outcome: review.lastPass?.outcome ?? null,
        queuedHead: review.queued?.headSha ?? null,
        runningHead: review.running?.headSha ?? null,
        usage: buildUsageReport(
          jobs.filter((job) => job.externalId === externalId),
          { productSlug: slug, externalId },
        ),
        createdAt,
        updatedAt,
      }));
    return c.json(reviews);
  } catch (err) {
    console.error(`[reviews] Failed to list reviews for ${slug}:`, err);
    return c.json({ error: 'Failed to list reviews' }, 500);
  }
});
