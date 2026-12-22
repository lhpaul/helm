import type { ReviewOutcome } from '../lib/api.js';

const OUTCOMES: Record<ReviewOutcome, { label: string; style: string }> = {
  clean: { label: 'Clean', style: 'bg-green-50 text-green-700' },
  needs_fixes: { label: 'Needs fixes', style: 'bg-red-50 text-red-700' },
  unavailable: { label: 'Unavailable', style: 'bg-amber-50 text-amber-700' },
  superseded: { label: 'Superseded', style: 'bg-gray-100 text-gray-600' },
};

/** Result of one pass. It is not the approval, which has its own record (#175). */
export function OutcomeBadge({ outcome }: { outcome: ReviewOutcome }) {
  const { label, style } = OUTCOMES[outcome];
  return <span className={`rounded-full px-2.5 py-0.5 font-medium ${style}`}>{label}</span>;
}

export function ReviewStatusBadge({ status }: { status: 'active' | 'ended' }) {
  const style = status === 'active' ? 'bg-indigo-50 text-indigo-700' : 'bg-gray-100 text-gray-600';
  return (
    <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${style}`}>
      {status === 'active' ? 'Active' : 'Ended'}
    </span>
  );
}
