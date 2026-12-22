import type { ItemApproval } from '../lib/api.js';
import { CommitLink } from './CommitLink.js';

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
              Reviewed <CommitLink owner={owner} repo={repo} sha={reviewedSha} />
            </>
          ) : (
            'No reviewed commit'
          )}
        </span>
        {reviewedSha !== headSha && (
          <span>
            Current head <CommitLink owner={owner} repo={repo} sha={headSha} />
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

export function ReviewApprovalPanel({ approvals }: { approvals: ItemApproval[] }) {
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
