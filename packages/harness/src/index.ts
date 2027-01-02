// SPDX-License-Identifier: AGPL-3.0-only
import './events';
export { SecretRedactor } from './lib/redaction';
export {
	credentialRef,
	describeCredential,
	describeCredentialValue,
	maskCredential,
	resolveCredential,
	type CredentialDescription,
	type CredentialRef,
} from './lib/credentials';
export {
	STATE_SCHEMA_VERSION,
	StateSchemaError,
	assertStateSchema,
	ensureStateSchema,
	migrateStateSchema,
	readStateSchema,
	type StateMigration,
	type StateSchema,
} from './lib/state-schema';
export { type HostTransport, HostTransportMissingError } from './contracts/host-transport';
export type { ExecutionHost } from './contracts/execution';
export { LocalExecutionHost } from './lib/local-execution';
export type { RunResult, SandboxKind, SandboxOptions } from './lib/sandbox';
export type { HostAccess } from './contracts/access';
export { type Host, type HostStorage, hostStorage } from './contracts/host';
export { CORE_PLUGINS, CORE_ROWS, createHarness, type Harness, type HarnessOptions, type PluginRow } from './create-harness';
export {
	type Approval,
	type Capability,
	type ApprovalDecision,
	type ApprovalResponse,
	type AttachmentPart,
	type Message,
	objectSchema,
	type ReferenceRequest,
	type ReferenceSpan,
	type SandboxMode,
	type SourceRange,
	type TextAttachment,
	type ToolCall,
	type ToolContext,
	type ToolSpec,
	type WorkMode,
} from './lib/types';
export {
	SessionOwnershipError,
	type SessionOwnershipAcquisition,
	type SessionOwnershipLease,
	type SessionOwnershipMaintenance,
	type SessionOwnershipRequest,
	type SessionOwnershipStore,
} from './services/session-ownership';
export { type Deletion, inWorkspace, listSessions, markForRestore, type Session, type SessionUsage } from './services/sessions';
export {
	GOAL_BLOCKED_AUDIT_THRESHOLD,
	GOAL_EMPTY_RESPONSE_THRESHOLD,
	GOAL_FAILURE_THRESHOLD,
	GOAL_STATUSES,
	GOAL_TOOL_NAMES,
	MAX_GOAL_OBJECTIVE_CHARS,
	buildGoalBudgetLimitNotice,
	buildGoalContext,
	buildGoalContinuationPrompt,
	buildGoalObjectiveUpdatedNotice,
	createThreadGoal,
	formatGoalNoticeCard,
	formatGoalStatusLabel,
	formatGoalSummary,
	formatGoalUsageReport,
	isGoalBudgetExceeded,
	isGoalStatus,
	isGoalTrackingStatus,
	isResumableGoalStatus,
	isTerminalGoalStatus,
	remainingGoalTokens,
	sanitizeThreadGoal,
	validateGoalObjective,
	validateGoalTokenBudget,
	type GoalStatus,
	type GoalTurnOutcome,
	type ThreadGoal,
} from './lib/goals';
export {
	PERSISTENT_EFFORT,
	PERSISTENT_REFRESH_INTERVAL_SECONDS,
	PERSISTENT_TURN_BUDGET_SECONDS,
	asReasoningEffort,
	isPersistentEffort,
} from './lib/effort';
export type { Goals, GoalSetInput, GoalUpdateOutcome } from './services/goals';
export type { SessionPolicy, TurnRef, ApprovalRequest, QuestionRequest } from './lib/types';
export type { TurnInput, TurnResult } from './services/agent';
export { createModelBridgePlugin, ModelBridgeClient, type ModelBridgeOptions } from './services/model-bridge-client';
export { ModelBridgePausedError } from './services/model-bridge-rpc';

// Preserve Cordis service augmentations in consumers of the emitted declarations.
export type { Agent } from './services/agent';
export type { Approval as ApprovalService } from './services/approval';
export type { Attachments } from './services/attachments';
export type { Audit } from './services/audit';
export type { Broker } from './services/broker';
export type { Catalog } from './services/catalog';
export type { Checkpoints } from './services/checkpoints';
export type { Commands } from './services/commands';
export type { DangerReview } from './services/danger-review';
export type { Decisions } from './services/decisions';
export type { Graphs } from './services/graph';
export type { Hooks } from './services/hooks';
export type { Log } from './services/log';
export type { Mailbox } from './services/mailbox';
export type { Mcp } from './services/mcp';
export type { Model } from './services/model';
export type { Orchestrator } from './services/orchestrator';
export type { Plugins } from './services/plugins';
export type { References } from './services/references';
export type { Runs } from './services/runs';
export type { Scratch } from './services/scratch';
export type { Sessions } from './services/sessions';
export type { Settings } from './services/settings';
export type { Tasks } from './services/tasks';
export type { Tokenizers } from './services/tokenizers';
export type { Tools } from './services/tools';
export type { Usage } from './services/usage';
