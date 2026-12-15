import { Hono } from 'hono';
import { join } from 'node:path';
import {
  approvalsDir,
  normalizePrKey,
  ReviewApprovalStore,
} from '../services/review-approval-store.js';

/**
 * The merge gate (#175): Helm Dev and agents read the approval record, never the
 * `helm/review` status or the label. Behind the operator token (ADR-045).
 */
export const approvalsRouter = new Hono();

approvalsRouter.get('/approvals/:owner/:repo/:number', async (c) => {
  const number = c.req.param('number');
  const key = /^[1-9]\d{0,9}$/.test(number)
    ? normalizePrKey({
        owner: c.req.param('owner'),
        repo: c.req.param('repo'),
        prNumber: Number(number),
      })
    : null;
  if (!key) return c.json({ error: 'Invalid pull request reference' }, 400);

  try {
    const envDataDir = process.env.HELM_DATA_DIR?.trim();
    const store = new ReviewApprovalStore(approvalsDir(envDataDir || join(process.cwd(), 'data')));
    const record = await store.get(key);
    if (!record) return c.json({ error: 'No approval record' }, 404);
    const { state, reason, headSha, reviewedSha, generation, updatedAt } = record;
    return c.json({ state, reason, headSha, reviewedSha, generation, updatedAt });
  } catch (err) {
    console.error('[approvals] Failed to read approval record:', err);
    return c.json({ error: 'Failed to read approval record' }, 500);
  }
});
