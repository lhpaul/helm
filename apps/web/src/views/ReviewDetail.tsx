import { useCallback } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../lib/api.js';
import type { ItemJob, ReviewItemData, ReviewOutcome } from '../lib/api.js';
import { formatDate } from '../lib/format.js';
import { usePolling } from '../hooks/usePolling.js';
import { CommitLink } from '../components/CommitLink.js';
import { ReviewApprovalPanel } from '../components/ReviewApprovalPanel.js';
import { OutcomeBadge, ReviewStatusBadge } from '../components/ReviewBadges.js';

/**
 * Outcome of a finished pass. The item keeps it for the last pass only. Older
 * ones are read from the verdict on their job, which does not tell a superseded
 * pass from an unavailable one: `null` for both.
 */
function outcomeOf(job: ItemJob, lastPass: ReviewItemData['lastPass']): ReviewOutcome | null {
  if (lastPass?.jobId === job.jobId) return lastPass.outcome;
  const verdict = job.result?.approval?.verdict;
  return verdict === 'clean' || verdict === 'needs_fixes' ? verdict : null;
}

function PassResult({ job, review }: { job: ItemJob; review: ReviewItemData }) {
  if (job.status === 'running' && !job.abandoned) return <>Running</>;
  if (job.status === 'cancelled') return <>Not started</>;
  const outcome = outcomeOf(job, review.lastPass);
  return outcome ? <OutcomeBadge outcome={outcome} /> : <>No verdict</>;
}

function PassesTable({ jobs, review }: { jobs: ItemJob[]; review: ReviewItemData }) {
  const { owner, repo } = review;
  return (
    <table className="min-w-full">
      <thead>
        <tr className="border-b border-gray-200 bg-gray-50">
          {['Commit', 'Result', 'Started', 'Finished'].map((column) => (
            <th key={column} className="px-4 py-2 text-left text-xs font-medium text-gray-500">
              {column}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-200">
        {jobs.map((job) => (
          <tr key={job.jobId} className="text-xs text-gray-500">
            <td className="px-4 py-2">
              {job.targetRevision ? (
                <CommitLink owner={owner} repo={repo} sha={job.targetRevision} />
              ) : (
                '—'
              )}
            </td>
            <td className="px-4 py-2">
              <PassResult job={job} review={review} />
            </td>
            <td className="whitespace-nowrap px-4 py-2">{formatDate(job.startedAt)}</td>
            <td className="whitespace-nowrap px-4 py-2">
              {job.finishedAt ? formatDate(job.finishedAt) : '—'}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** One review item (#174): its PR, its approval and its passes. */
export function ReviewDetail() {
  const { slug = '', externalId = '' } = useParams<{ slug: string; externalId: string }>();
  // The key drops the previous review's data when only the route params change.
  return <ReviewDetailContent key={`${slug}/${externalId}`} slug={slug} externalId={externalId} />;
}

function ReviewDetailContent({ slug, externalId }: { slug: string; externalId: string }) {
  const fetchItem = useCallback(() => api.getItemForProduct(slug, externalId), [slug, externalId]);
  const fetchJobs = useCallback(() => api.listJobsForItem(slug, externalId), [slug, externalId]);
  const { data: item, error, loading } = usePolling(fetchItem, 5_000);
  const { data: jobs, error: jobsError } = usePolling(fetchJobs, 5_000);

  const backLink = (
    <Link
      to={`/products/${encodeURIComponent(slug)}/reviews`}
      className="mb-3 block text-xs font-medium text-indigo-600 hover:text-indigo-800"
    >
      ← Back to reviews
    </Link>
  );

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <p className="text-sm text-gray-400">Loading…</p>
      </div>
    );
  }

  const review = item?.kind === 'review' ? item.review : undefined;
  if (!item || !review) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <div className="text-center">
          {backLink}
          <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600">
            {item ? 'This item is not a review.' : error}
          </p>
        </div>
      </div>
    );
  }

  const { owner, repo, prNumber, prUrl, queued } = review;
  const pollError = error ?? jobsError;
  return (
    <div className="min-h-screen bg-gray-50">
      <header className="border-b border-gray-200 bg-white px-6 py-4">
        {backLink}
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold text-gray-900">
              {owner}/{repo}#{prNumber}
            </h1>
            <a
              href={prUrl}
              target="_blank"
              rel="noreferrer"
              className="mt-1 block text-xs text-indigo-600 hover:text-indigo-800"
            >
              View pull request on GitHub ↗
            </a>
          </div>
          <ReviewStatusBadge status={review.status} />
        </div>
      </header>

      <main className="mx-auto max-w-4xl p-6">
        {pollError && (
          <p className="mb-3 rounded bg-amber-50 px-3 py-2 text-xs text-amber-700">
            ⚠ {pollError} — some data may be missing or out of date.
          </p>
        )}
        <ReviewApprovalPanel approvals={item.approvals} />

        <h2 className="mb-3 text-sm font-semibold text-gray-700">Passes</h2>
        {queued && (
          <p className="mb-3 text-xs text-gray-500">
            Queued: <CommitLink owner={owner} repo={repo} sha={queued.headSha} />, requested{' '}
            {formatDate(queued.requestedAt)}
          </p>
        )}
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white shadow-sm">
          {jobs && jobs.length > 0 ? (
            <PassesTable jobs={jobs} review={review} />
          ) : (
            <p className="px-4 py-3 text-xs text-gray-400">
              {jobs ? 'No passes yet.' : 'Passes not loaded.'}
            </p>
          )}
        </div>
      </main>
    </div>
  );
}
