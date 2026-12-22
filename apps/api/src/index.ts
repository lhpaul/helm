import { createBunWebSocket } from 'hono/bun';
import { apiAuthMiddleware, app } from './app.js';
import { readGitHubTokenFromEnv } from './lib/github-token.js';
import { createReviewGitHubClient } from './services/github-review.js';
import { getJobStore } from './services/index.js';
import { startReviewApprovals } from './services/review-approval-startup.js';
import { startReviewItems } from './services/review-item-startup.js';
import { buildListenConfig, formatListenUrl } from './server-config.js';

const { upgradeWebSocket, websocket } = createBunWebSocket();

// WebSocket lives here (not in app.ts) so tests can import app.ts without
// pulling in hono/bun, which requires the Bun runtime.
// The operator token is checked before the upgrade (#160, ADR-045).
app.use('/ws', apiAuthMiddleware);
app.get(
  '/ws',
  upgradeWebSocket(() => ({
    onOpen(_event, ws) {
      ws.send(JSON.stringify({ type: 'connected' }));
    },
    onClose() {},
  })),
);

// Loopback by default; HELM_API_HOST overrides it explicitly (#159).
const listen = buildListenConfig(process.env);
if (listen.warning) console.warn(listen.warning);
console.log(`API running at ${formatListenUrl(listen)}`);

// Reconcile orphaned jobs on startup (fire and forget).
// Any job that was 'running' when the server last shut down is marked 'error'.
const orphansReconciled = getJobStore()
  .then((store) => store.reconcileOrphanedJobs())
  .then((count) => {
    if (count > 0) {
      console.log(`[startup] Reconciled ${count} orphaned job(s) → status=error`);
    }
  })
  .catch((err) => {
    console.error('[startup] Failed to reconcile orphaned jobs:', err);
  });

// Server-owned review approval marker (#175): records, mirrors and retry sweep.
const reviewGitHub = createReviewGitHubClient(readGitHubTokenFromEnv);
startReviewApprovals({ orphansReconciled, github: reviewGitHub });
// Reviews of PRs made outside the workflow (#174); shares that sweep.
startReviewItems(reviewGitHub);

export default {
  hostname: listen.hostname,
  port: listen.port,
  fetch: app.fetch,
  websocket,
  // Dispatch now returns in ms (async job); this timeout protects other
  // long-polling endpoints. Bun's maximum is 255s — values above throw
  // ERR_INVALID_ARG_TYPE at boot.
  idleTimeout: 255,
};
