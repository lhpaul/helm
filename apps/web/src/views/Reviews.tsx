import { useCallback } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../lib/api.js';
import type { ReviewSummary, UsageSummary } from '../lib/api.js';
import { relativeTime } from '../lib/format.js';
import { usePolling } from '../hooks/usePolling.js';
import { CommitLink } from '../components/CommitLink.js';
import { ProductSections } from '../components/ProductSections.js';
import { ProductTabs } from '../components/ProductTabs.js';
import { OutcomeBadge, ReviewStatusBadge } from '../components/ReviewBadges.js';

/** An unknown cost is said to be unknown, never shown as $0 (ADR-046). */
function costText({ sessions, costUsd, estimatedCostUsd }: UsageSummary): string {
  const parts: string[] = [];
  if (costUsd.sessionsWithCost > 0) {
    parts.push(
      `$${costUsd.total.toFixed(2)} reported (${costUsd.sessionsWithCost} of ${sessions})`,
    );
  }
  if (estimatedCostUsd.sessionsEstimated > 0) {
    parts.push(
      `$${estimatedCostUsd.total.toFixed(2)} estimated (${estimatedCostUsd.sessionsEstimated} of ${sessions})`,
    );
  }
  return parts.join(', ') || 'cost unknown';
}

function UsageCell({ usage }: { usage: UsageSummary }) {
  if (usage.sessions === 0) return <span className="text-gray-400">No sessions</span>;
  return (
    <>
      <p>
        {usage.sessions} {usage.sessions === 1 ? 'session' : 'sessions'}
      </p>
      <p className="text-gray-400">{costText(usage)}</p>
    </>
  );
}

function ReviewRow({ review, slug }: { review: ReviewSummary; slug: string }) {
  const { owner, repo, prNumber, externalId, lastReviewedSha, outcome } = review;
  return (
    <tr className="text-xs text-gray-500">
      <td className="px-4 py-3">
        <Link
          to={`/products/${encodeURIComponent(slug)}/reviews/${encodeURIComponent(externalId)}`}
          className="font-medium text-indigo-600 hover:text-indigo-800"
        >
          {owner}/{repo}#{prNumber}
        </Link>
        <a
          href={review.prUrl}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open ${owner}/${repo}#${prNumber} on GitHub`}
          className="ml-2 text-gray-400 hover:text-gray-600"
        >
          GitHub ↗
        </a>
      </td>
      <td className="px-4 py-3">
        <ReviewStatusBadge status={review.status} />
      </td>
      <td className="px-4 py-3">
        {outcome ? <OutcomeBadge outcome={outcome} /> : 'No completed pass'}
        {review.runningHead && (
          <p className="mt-1">
            Reviewing <CommitLink owner={owner} repo={repo} sha={review.runningHead} />
          </p>
        )}
        {review.queuedHead && (
          <p className="mt-1">
            Queued <CommitLink owner={owner} repo={repo} sha={review.queuedHead} />
          </p>
        )}
      </td>
      <td className="px-4 py-3">
        {lastReviewedSha ? <CommitLink owner={owner} repo={repo} sha={lastReviewedSha} /> : '—'}
      </td>
      <td className="px-4 py-3">
        <UsageCell usage={review.usage} />
      </td>
      <td className="whitespace-nowrap px-4 py-3">{relativeTime(review.updatedAt)}</td>
    </tr>
  );
}

const COLUMNS = ['Pull request', 'Status', 'Last outcome', 'Last reviewed', 'Usage', 'Updated'];

/** Reviews of PRs made outside the Helm workflow (#174, ADR-048). */
export function Reviews() {
  const { slug = '' } = useParams<{ slug: string }>();
  // The key drops the previous product's data when only the route params change.
  return <ReviewsContent key={slug} slug={slug} />;
}

function ReviewsContent({ slug }: { slug: string }) {
  const fetchReviews = useCallback(() => api.listReviewsForProduct(slug), [slug]);
  const { data: reviews, error, loading } = usePolling(fetchReviews, 5_000);

  return (
    <div className="flex min-h-screen flex-col bg-gray-50">
      <header className="border-b border-gray-200 bg-white px-6 py-4">
        <h1 className="text-lg font-semibold text-gray-900">Reviews</h1>
      </header>
      <ProductTabs />
      <ProductSections slug={slug} active="reviews" />

      <main className="p-6">
        {loading && <p className="text-sm text-gray-400">Loading…</p>}
        {error && (
          <p className="mb-3 rounded bg-amber-50 px-3 py-2 text-xs text-amber-700">
            ⚠ {error}
            {reviews && ' — showing last known data.'}
          </p>
        )}
        {reviews?.length === 0 && (
          <p className="text-sm text-gray-500">
            No reviews yet. Add the <code>helm:review</code> label to an open pull request to
            request one.
          </p>
        )}
        {reviews && reviews.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white shadow-sm">
            <table className="min-w-full">
              <thead>
                <tr className="border-b border-gray-200 bg-gray-50">
                  {COLUMNS.map((column) => (
                    <th
                      key={column}
                      className="px-4 py-2 text-left text-xs font-medium text-gray-500"
                    >
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200">
                {reviews.map((review) => (
                  <ReviewRow key={review.externalId} review={review} slug={slug} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </main>
    </div>
  );
}
