/**
 * Shared prompt rule for the server-owned approval marker (#175). Included in
 * every specialist prompt that could otherwise claim a PR is ready.
 */
export const APPROVAL_MARKER_RULE = [
  '## Approval marker (server-owned)',
  '',
  '- Never apply or remove the `ready-for-human-review` label, and never set the `helm/review` commit status. Only the Helm server writes them.',
  "- Report a PR as ready for human review only when Helm's approval record is `success` for the PR's current head and latest generation. Otherwise report it as not approved.",
].join('\n');
