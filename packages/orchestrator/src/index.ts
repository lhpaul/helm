export type {
  IAgentRuntime,
  SpawnParams,
  SpawnPermissions,
  AgentSession,
  AgentStatus,
  AgentMessage,
  AgentResult,
  AgentUsage,
  UsageTokens,
} from './runtime.js';
export { unknownUsage } from './runtime.js';

export { MockAgentRuntime } from './runtimes/mock.js';
export type { MockScript, MockScriptMessage } from './runtimes/mock.js';

export { ClaudeCodeRuntime } from './runtimes/claude-code.js';
export type { SubprocessLike, SpawnFn } from './runtimes/claude-code.js';

export { CodexRuntime } from './runtimes/codex.js';

export { dispatchStageHandler, resolveSpecialistId, stageForJobSpecialist } from './dispatcher.js';
export type { UsageStage } from './dispatcher.js';
export { UsageRecordingRuntime } from './runtimes/usage-recording.js';
export type { UsageRecord, UsageRecordingContext } from './runtimes/usage-recording.js';
export type { DispatchInput, DispatchResult, DispatchOptions } from './dispatcher.js';
export type { DeferredExternalReviewIntent } from './review-loop/code-review-loop.js';
export type {
  ReviewApproval,
  ReviewApprovalVerdict,
  ReviewHeadOutcome,
} from './review-loop/approval.js';
export type { OnBeforeOwnPush } from './specialists/code-workspace.js';
export { OwnPushRefusedError } from './specialists/code-workspace.js';
export type { RunExternalReviewDeps } from './external-review/run.js';
export {
  decisionMatchesLatestAdjudication,
  parseAdjudicationBody,
  parseHumanProductDecisionComment,
  suppressSettledConflicts,
  resolveHierarchyDocConflicts,
} from './review-loop/adjudication.js';
export type {
  AdjudicationConflict,
  NormalizedProductDecision,
  StoredResolvedProductDecision,
} from './review-loop/adjudication.js';

// Operator accept-finding marker (ADR-043 §4)
export {
  ACCEPT_FINDING_MARKER,
  isAcceptableSeverity,
  parseAcceptFindingComment,
} from './review-loop/accept-finding.js';
export type { ParsedAcceptedFinding, StoredAcceptedFinding } from './review-loop/accept-finding.js';

// Cumulative cross-dispatch review budget (ADR-042)
export { seedFromReviewLoopLedger } from './review-loop/cumulative-ledger.js';
export type {
  PersistReviewLoopLedgerFn,
  ReviewLoopLane,
  ReviewLoopLedger,
  ReviewLoopLedgerEntry,
  ReviewLoopLedgerUpdate,
} from './review-loop/cumulative-ledger.js';
export type { StopRuleEscalationReason } from './review-loop/stop-rule.js';

// Findings-only review pass for PRs made outside the workflow (#174, ADR-048)
export { runReviewItemPass } from './review-loop/review-item-pass.js';
export type {
  PullRequestRange,
  ReviewItemPassResult,
  RunReviewItemPassParams,
} from './review-loop/review-item-pass.js';
export type { ReviewItemBlockingFinding, ReviewItemOutcome } from './review-loop/summary.js';

// Product-readiness gate (ADR-026)
export { checkProductReadiness } from './readiness.js';
export type { ReadinessResult, MissingContextEntry } from './readiness.js';

export type {
  ItemTransitionFn,
  SpecWriterResult,
  SpecPublishOptions,
} from './specialists/spec-writer.js';
export {
  buildSpecWriterPrompt,
  buildSpecWriterParams,
  handleSpecWriterResult,
} from './specialists/spec-writer.js';

export {
  fetchProductContext,
  materializeProductContext,
  parseGitHubRepoUrl,
  AGENT_INSTRUCTION_FILES,
} from './specialists/fetch-product-context.js';
export type {
  ProductContext,
  MaterializedProductContext,
  FetchFn,
} from './specialists/fetch-product-context.js';

export { publishSpecToPR } from './specialists/spec-publisher.js';
export type {
  PublishSpecOpts,
  PublishSpecResult,
  RunGit,
  RunGh,
} from './specialists/spec-publisher.js';

// Early-stage remediators (ADR-024)
export {
  runEarlyRemediation,
  buildEarlyRemediatorParams,
  buildEarlyRemediatorPrompt,
  EARLY_REMEDIATION_TIMEOUT_MS,
} from './specialists/early-remediator.js';
export type {
  EarlyRemediatorKind,
  EarlyRemediationResult,
  RunEarlyRemediationParams,
} from './specialists/early-remediator.js';
export {
  buildSpecRemediatorPrompt,
  buildSpecRemediatorParams,
  runSpecRemediation,
} from './specialists/spec-remediator.js';
export {
  buildPlanRemediatorPrompt,
  buildPlanRemediatorParams,
  runPlanRemediation,
} from './specialists/plan-remediator.js';
