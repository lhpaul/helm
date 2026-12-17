# Review approval: record, status and label

Helm approves a pull request only when a review pass ends clean for the PR's
current head (#175). Helm never merges on its own.

| Where                          | What it is                                    | Use it to                |
| ------------------------------ | --------------------------------------------- | ------------------------ |
| Approval record (Helm API)     | The approval gate, one record per PR          | Decide whether to merge  |
| `helm/review` commit status    | Copy of the record on the reviewed commit     | See the result on GitHub |
| `ready-for-human-review` label | Copy of the record on the PR (color `0e8a16`) | Find approved PRs        |

Helm is the only writer of all three. Agents and people never apply or remove
the label and never set the status. Read the record with
`GET /api/approvals/:owner/:repo/:number` (see
[local-dev.md](local-dev.md#review-approval-record)) or in the item view of the
dashboard. A PR is approved only when `state` is `success` and `reviewedSha` is
the PR's current head. A PR without a record is not approved.

The rules apply to the PRs Helm's review loop handles: implementation PRs, and
spec and plan PRs when `review.early_loop` is enabled. Other PRs get no record,
status or label from Helm.

## Status `helm/review`

| State     | When                                                                                                                                                            |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending` | A pass is queued or running, or a new head has not been reviewed.                                                                                               |
| `success` | The pass ended clean: no blocking findings, and evidence for that head from every configured reviewer.                                                          |
| `failure` | The pass needs fixes, was escalated, timed out, was interrupted or failed, or a reviewer was unavailable or left no evidence. The description names the reason. |

- A pass does not start until its `pending` status is written. Helm retries
  failed writes; the dashboard shows "GitHub update pending" meanwhile.
- A result for an older request or an older head changes nothing.
- When Helm cannot verify the PR's head at the end of a pass, the record is
  `failure` and no status is written.

## Label `ready-for-human-review`

- Helm adds it only when the record is `success` for the PR's current head.
- Helm removes it when a pass is queued, when a new head arrives and when a pass
  fails.
- **Added by another account:** Helm removes it and comments once on the PR that
  only Helm applies it. If the record is already `success` for the current head,
  Helm then adds it back as itself.
- **Same-account limit:** Helm recognises itself by the login of its GitHub
  token. If that is a person's token, a label the same person adds by hand looks
  like Helm's own. Helm still removes it unless the record is `success`, but
  without a comment. It never creates an approval.

`review-loop` and `adr-036` are organizational labels with no effect here.

## Making `helm/review` a required check

This is optional and is done by a repository administrator. Helm never changes
branch protection or rulesets.

1. In the repository settings, open the branch protection rule or the ruleset of
   the target branch.
2. Enable "Require status checks" ("Require status checks to pass" in rulesets).
3. Add the context `helm/review`. GitHub may only suggest it after Helm has
   written it at least once in that repository.

**The check is a convenience signal, not the approval gate.** The gate is the
approval record:

- A commit status belongs to a SHA, not to a PR. PRs that share a SHA share one
  status, so it can show the result of another PR.
- A failed write leaves the previous value, so an old `success` can stay visible
  while the record is already `pending`.
- Any account with write access to the repository can set a commit status.

Before you require it:

- PRs that Helm's review loop does not handle never get the status, so the
  required check blocks them.
- If you stop using Helm on the repository, or roll back this feature, remove the
  required check first.

## Ensuring the label exists

```bash
./scripts/ensure-review-labels.sh [--repo owner/name] [--dry-run]
```

- Run it once for every repository whose PRs Helm reviews, including the
  knowledge repository when `review.early_loop` is enabled.
- Creates any missing required label; reports `ok:` for those already present.
- Idempotent. Never edits, renames, recolors or deletes existing labels, and
  never touches branch protection or other repository settings.
- Needs `gh` auth with label write on the repository. The label set is defined in
  `REQUIRED_LABELS` inside the script.
