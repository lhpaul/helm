import { Hono } from 'hono';
import { join } from 'node:path';
import { z } from 'zod';
import { getProductRegistry, getItemStore } from '../services/index.js';
import { approvalsDir, ReviewApprovalStore } from '../services/review-approval-store.js';
import { EXTERNAL_ID_REGEX, isReviewItem } from '../services/types.js';
import { publicProductResponse } from './product-response.js';

export const productsRouter = new Hono();

// Slug format mirrors product.schema.ts: lowercase alphanumeric + hyphens.
const SlugParamsSchema = z
  .object({
    slug: z
      .string()
      .min(1)
      .regex(/^[a-z0-9-]+$/, 'Invalid product slug format'),
  })
  .strict();

function parseSlug(raw: string): string | null {
  const result = SlugParamsSchema.safeParse({ slug: raw });
  return result.success ? result.data.slug : null;
}

// Params schema for product-scoped item endpoints.
const ProductItemParamsSchema = z
  .object({
    slug: z
      .string()
      .min(1)
      .regex(/^[a-z0-9-]+$/, 'Invalid product slug format'),
    externalId: z
      .string()
      .min(1)
      .refine((id) => EXTERNAL_ID_REGEX.test(id), 'Invalid externalId format')
      .refine((id) => id !== '.' && id !== '..', 'Invalid externalId format'),
  })
  .strict();

/** Approval records of the item's PRs (#175), for the dashboard. */
async function itemApprovals(productSlug: string, externalId: string) {
  const envDataDir = process.env.HELM_DATA_DIR?.trim();
  const store = new ReviewApprovalStore(approvalsDir(envDataDir || join(process.cwd(), 'data')));
  return (await store.listForItem(productSlug, externalId)).map((record) => ({
    owner: record.owner,
    repo: record.repo,
    prNumber: record.prNumber,
    artifact: record.artifact,
    state: record.state,
    reason: record.reason,
    headSha: record.headSha,
    reviewedSha: record.reviewedSha,
    generation: record.generation,
    mirrorPending: record.mirror.dirty,
  }));
}

// ── GET /api/products ─────────────────────────────────────────────────────────

productsRouter.get('/products', async (c) => {
  try {
    const products = await getProductRegistry();
    return c.json(products.map(publicProductResponse));
  } catch (err) {
    console.error('[products] Failed to load product registry:', err);
    return c.json({ error: 'Failed to load product registry' }, 500);
  }
});

// ── GET /api/products/:slug ───────────────────────────────────────────────────

productsRouter.get('/products/:slug', async (c) => {
  const slug = parseSlug(c.req.param('slug'));
  if (!slug) return c.json({ error: 'Invalid product slug' }, 400);

  try {
    const products = await getProductRegistry();
    const product = products.find((p) => p.product.slug === slug);
    if (!product) return c.json({ error: `Product not found: ${slug}` }, 404);
    return c.json(publicProductResponse(product));
  } catch (err) {
    console.error(`[products] Failed to load product ${slug}:`, err);
    return c.json({ error: 'Failed to load product registry' }, 500);
  }
});

// ── GET /api/products/:slug/items/:externalId ─────────────────────────────────

productsRouter.get('/products/:slug/items/:externalId', async (c) => {
  const parsed = ProductItemParamsSchema.safeParse({
    slug: c.req.param('slug'),
    externalId: c.req.param('externalId'),
  });
  if (!parsed.success) {
    console.error('[products] Invalid request params:', parsed.error.issues);
    return c.json({ error: 'Invalid request params' }, 400);
  }
  const { slug, externalId } = parsed.data;

  try {
    const products = await getProductRegistry();
    const product = products.find((p) => p.product.slug === slug);
    if (!product) return c.json({ error: 'Product not found' }, 404);

    const store = await getItemStore(slug);
    const item = await store.get(externalId);
    // Return 404 for missing items AND for items that belong to a different
    // product — avoids leaking the existence of cross-product items.
    if (!item || item.productSlug !== slug) {
      return c.json({ error: 'Item not found' }, 404);
    }
    return c.json({ ...item, approvals: await itemApprovals(slug, externalId) });
  } catch (err) {
    console.error(`[products] Failed to load item ${externalId} for ${slug}:`, err);
    return c.json({ error: 'Failed to load item' }, 500);
  }
});

// ── GET /api/products/:slug/items ─────────────────────────────────────────────

// Review items (#174) are left out unless `?kind=all` asks for them.

productsRouter.get('/products/:slug/items', async (c) => {
  const slug = parseSlug(c.req.param('slug'));
  if (!slug) return c.json({ error: 'Invalid product slug' }, 400);
  const kind = c.req.query('kind');
  if (kind !== undefined && kind !== 'all') return c.json({ error: 'Invalid "kind"' }, 400);

  try {
    const products = await getProductRegistry();
    const product = products.find((p) => p.product.slug === slug);
    if (!product) return c.json({ error: `Product not found: ${slug}` }, 404);

    const store = await getItemStore(slug);
    const allItems = await store.list();
    const items = allItems.filter(
      (item) => item.productSlug === slug && (kind === 'all' || !isReviewItem(item)),
    );
    return c.json(items);
  } catch (err) {
    console.error(`[products] Failed to load items for ${slug}:`, err);
    return c.json({ error: 'Failed to load items' }, 500);
  }
});
