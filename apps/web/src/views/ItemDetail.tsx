import { useCallback } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../lib/api.js';
import type { ItemApproval, WorkflowEvent } from '../lib/api.js';
import { usePolling } from '../hooks/usePolling.js';

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'unknown';
  return date.toLocaleString(undefined, {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

function StageBadge({ stage }: { stage: string }) {
  return (
    <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
      {stage}
    </span>
  );
}

function HistoryRow({ event, index }: { event: WorkflowEvent; index: number }) {
  return (
    <tr className={index % 2 === 0 ? 'bg-white' : 'bg-gray-50'}>
      <td className="whitespace-nowrap px-4 py-2 text-xs text-gray-500">
        {event.fromStage ?? <span className="italic text-gray-300">created</span>}
      </td>
      <td className="px-2 py-2 text-xs text-gray-400">→</td>
      <td className="whitespace-nowrap px-4 py-2 text-xs font-medium text-gray-900">
        {event.toStage}
      </td>
      <td className="whitespace-nowrap px-4 py-2 text-xs text-gray-500">{formatDate(event.at)}</td>
      <td className="px-4 py-2 text-xs text-gray-400">{event.triggeredBy}</td>
      <td className="px-4 py-2 text-xs text-gray-400 italic">
        {event.note ?? <span className="not-italic text-gray-300">—</span>}
      </td>
    </tr>
  );
}

const ARTIFACT_LABELS: Record<ItemApproval['artifact'], string> = {
  impl: 'Implementation',
  spec: 'Spec',
  plan: 'Plan',
  review: 'Review',
};

const APPROVAL_STATE_STYLES: Record<ItemApproval['state'], string> = {
  pending: 'bg-amber-50 text-amber-700',
  success: 'bg-green-50 text-green-700',
  failure: 'bg-red-50 text-red-700',
};

// Same wording as the `helm/review` status (FAILURE_DESCRIPTIONS in
// apps/api/src/services/review-approval.ts). An unlisted code is shown as is.
const FAILURE_REASONS: Record<string, string> = {
  needs_fixes: 'Review found blocking findings',
  'escalated:max_cycles': 'Escalated: max review cycles reached (ADR-036)',
  'escalated:max_cycles_cumulative': 'Escalated: lifetime review budget exhausted (ADR-042)',
  'escalated:no_progress': 'Escalated: no progress (ADR-036)',
  'escalated:adjudication_conflict': 'Escalated: adjudication needs a human decision',
  'escalated:external_escalate': 'Escalated: external reviewer asked for a human',
  'escalated:external_repeated_skip': 'Escalated: external review skipped repeatedly',
  reviewer_unavailable: 'A reviewer was unavailable',
  reviewer_timeout: 'A reviewer timed out',
  missing_evidence: 'No review evidence for this head',
  pass_timeout: 'The review pass exceeded its timeout',
  pass_interrupted: 'The review pass was interrupted by a restart',
  pass_error: 'The review pass failed',
  head_unverified: 'The PR head could not be verified',
};

function CommitLink({ approval, sha }: { approval: ItemApproval; sha: string }) {
  return (
    <a
      href={`https://github.com/${approval.owner}/${approval.repo}/commit/${sha}`}
      target="_blank"
      rel="noreferrer"
      className="font-mono text-indigo-600 hover:text-indigo-800"
    >
      {sha.slice(0, 7)}
    </a>
  );
}

function ApprovalRow({ approval }: { approval: ItemApproval }) {
  const { owner, repo, prNumber, state, reason, headSha, reviewedSha } = approval;
  return (
    <li className="px-4 py-3 text-xs text-gray-500">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <a
          href={`https://github.com/${owner}/${repo}/pull/${prNumber}`}
          target="_blank"
          rel="noreferrer"
          className="font-medium text-indigo-600 hover:text-indigo-800"
        >
          {owner}/{repo}#{prNumber}
        </a>
        <span>{ARTIFACT_LABELS[approval.artifact]}</span>
        <span className={`rounded-full px-2.5 py-0.5 font-medium ${APPROVAL_STATE_STYLES[state]}`}>
          helm/review: {state}
        </span>
        <span>
          {reviewedSha ? (
            <>
              Reviewed <CommitLink approval={approval} sha={reviewedSha} />
            </>
          ) : (
            'No reviewed commit'
          )}
        </span>
        {reviewedSha !== headSha && (
          <span>
            Current head <CommitLink approval={approval} sha={headSha} />
          </span>
        )}
      </div>
      {state === 'failure' && (
        <p className="mt-1 text-red-600">
          {(reason && FAILURE_REASONS[reason]) ?? reason ?? 'Helm review did not pass'}
        </p>
      )}
      {approval.mirrorPending && <p className="mt-1 text-amber-700">GitHub update pending</p>}
    </li>
  );
}

function ReviewApprovalPanel({ approvals }: { approvals: ItemApproval[] }) {
  return (
    <section className="mb-6" aria-labelledby="review-approval-heading">
      <h2 id="review-approval-heading" className="mb-3 text-sm font-semibold text-gray-700">
        Review approval
      </h2>
      <div className="overflow-hidden rounded-lg border border-gray-200 bg-white shadow-sm">
        {approvals.length === 0 ? (
          <p className="px-4 py-3 text-xs text-gray-400">
            No approval record: no PR of this item is approved.
          </p>
        ) : (
          <ul className="divide-y divide-gray-200">
            {approvals.map((approval) => (
              <ApprovalRow
                key={`${approval.owner}/${approval.repo}#${approval.prNumber}`}
                approval={approval}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export function ItemDetail() {
  const { slug, externalId } = useParams<{ slug: string; externalId: string }>();

  const fetcher = useCallback((): ReturnType<typeof api.getItemForProduct> => {
    if (!slug || !externalId) {
      return Promise.resolve({
        ok: false,
        error: { type: 'network', message: 'Missing product or item id in route.' },
      });
    }
    return api.getItemForProduct(slug, externalId);
  }, [slug, externalId]);

  const { data: item, error, loading } = usePolling(fetcher, slug && externalId ? 5_000 : null);

  const backLink = slug ? `/products/${encodeURIComponent(slug)}` : '/products';
  // Guard against navigating to /products/A/items/X where X belongs to product B.
  const slugMismatch = Boolean(item && slug && item.productSlug !== slug);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <p className="text-sm text-gray-400">Loading…</p>
      </div>
    );
  }

  // Full-page error only when there's no prior data — transient poll failures
  // show an inline warning so the last-known content stays visible.
  if ((error && !item) || slugMismatch) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <div className="text-center">
          <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600">
            {slugMismatch ? 'Item does not belong to this product.' : error}
          </p>
          <Link to={backLink} className="mt-4 block text-sm text-indigo-600 hover:text-indigo-800">
            ← Back to board
          </Link>
        </div>
      </div>
    );
  }

  if (!item) return null;

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Header */}
      <header className="border-b border-gray-200 bg-white px-6 py-4">
        <Link
          to={backLink}
          className="mb-3 block text-xs font-medium text-indigo-600 hover:text-indigo-800"
        >
          ← Back to board
        </Link>
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="font-mono text-xl font-semibold text-gray-900">{item.externalId}</h1>
            <p className="mt-1 text-xs text-gray-400">{item.productSlug}</p>
          </div>
          <StageBadge stage={item.currentStage} />
        </div>
      </header>

      <main className="mx-auto max-w-4xl p-6">
        {error && (
          <p className="mb-3 rounded bg-amber-50 px-3 py-2 text-xs text-amber-700">
            ⚠ {error} — showing last known data.
          </p>
        )}
        <ReviewApprovalPanel approvals={item.approvals} />

        {/* History table */}
        <h2 className="mb-3 text-sm font-semibold text-gray-700">Transition history</h2>
        <div className="overflow-hidden rounded-lg border border-gray-200 bg-white shadow-sm">
          <table className="min-w-full">
            <thead>
              <tr className="border-b border-gray-200 bg-gray-50">
                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500">From</th>
                <th className="px-2 py-2" />
                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500">To</th>
                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500">When</th>
                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500">Actor</th>
                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500">Note</th>
              </tr>
            </thead>
            <tbody>
              {[...item.history].reverse().map((event, i) => (
                <HistoryRow
                  key={`${event.at}-${event.fromStage ?? 'created'}-${event.toStage}-${event.triggeredBy}`}
                  event={event}
                  index={i}
                />
              ))}
            </tbody>
          </table>
        </div>
      </main>
    </div>
  );
}
