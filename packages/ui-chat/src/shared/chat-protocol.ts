// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Chat webview message vocabulary shared by the extension host and the guest script.
 * Payload fields stay open where the host already treats them as records.
 */

/** A blank workspace is a real target too. Never silently retarget a delayed message. */
type ChatTarget = { sessionId: string | null };
type PromptTarget = ChatTarget & { requestId: string };

export type ChatGuestMessage =
	| { type: 'ready' }
	| { type: 'resync' }
	| { type: 'quiet-dismiss'; sessionId?: string; id?: string }
	| { type: 'focusState'; focused?: boolean }
	| (PromptTarget & { type: 'send'; text?: string; references?: unknown; referenceSpans?: unknown; attachments?: unknown })
	| { type: 'attachment'; id?: string }
	| { type: 'stop'; sessionId?: string }
	| { type: 'stopTasks'; tasks?: unknown; sessionId?: string; all?: boolean }
	| { type: 'resumeTask'; id?: string; sessionId?: string }
	| { type: 'approve'; id?: string; decision?: string; sessionId: string }
	| { type: 'answer'; id?: string; answers?: unknown; manual?: unknown; sessionId: string }
	| { type: 'newSession' }
	| { type: 'resetTodos'; sessionId?: string }
	| { type: 'switchSession'; id?: string }
	| { type: 'renameSession'; id?: string }
	| { type: 'deleteSession'; id?: string }
	| { type: 'forkSession'; id?: string }
	| { type: 'reconnectLocal' }
	| { type: 'openLocalModels'; id?: string }
	| { type: 'showLocalExtension' }
	| { type: 'setHistoryScope'; scope?: string }
	| { type: 'historyVisibility'; visible: boolean }
	| { type: 'openSubagent'; id?: string }
	| { type: 'closeSubagent' }
	| { type: 'openTaskGraph' }
	| { type: 'closeTaskGraph' }
	| { type: 'goalAction'; action: 'set' | 'pause' | 'resume' | 'clear' | 'edit'; objective?: string; tokenBudget?: number | null; sessionId?: string }
	| { type: 'search'; query?: string }
	| { type: 'loadOlder'; before?: number; sessionId?: string }
	| { type: 'rebuildSummary'; sessionId?: string }
	| { type: 'mentionQuery'; id?: string; kind?: string; query?: string }
	| { type: 'openSettings'; scope?: 'user' | 'workspace' | 'session'; sessionId?: string | null; tab?: string; field?: string; providerId?: string }
	| { type: 'configureModel'; sessionId?: string | null }
	| { type: 'resume'; sessionId: string; pauseId: string }
	| { type: 'openUrl'; url?: string }
	| { type: 'openReference'; reference?: unknown; path?: string; kind?: string; start?: number; end?: number; sessionId?: string }
	| { type: 'openPastedText'; id?: string; sessionId?: string; turn?: number; index?: number }
	| { type: 'copy'; text?: string }
	| (ChatTarget & { type: 'fork'; turn?: number })
	| (ChatTarget & { type: 'regenerate'; turn?: number })
	| (ChatTarget & { type: 'editPrompt'; turn?: number; text?: string; restoreFiles?: boolean; references?: unknown; referenceSpans?: unknown })
	| { type: 'deleteMessages'; sessionId?: string; turn?: number }
	| (PromptTarget & { type: 'generate'; trigger?: string; text?: string })
	| (ChatTarget & { type: 'setSwipe'; turn?: number; index?: number })
	| (ChatTarget & { type: 'setMode'; mode?: string })
	| { type: 'previewPlan'; name?: string; relative?: string; sessionId?: string; model?: string; mode?: string }
	| { type: 'buildPlan'; name?: string; relative?: string; sessionId?: string; model?: string; mode?: string }
	| (ChatTarget & { type: 'setApproval'; approval?: string })
	| (ChatTarget & { type: 'setSandboxMode'; sandboxMode?: string })
	| (ChatTarget & { type: 'setReasoningEffort'; effort?: string })
	| (ChatTarget & { type: 'setContextWindow'; window?: number })
	| (ChatTarget & { type: 'setModel'; model?: string })
	| (ChatTarget & { type: 'review' })
	| (ChatTarget & { type: 'keepAll' })
	| (ChatTarget & { type: 'undoAll' })
	| (ChatTarget & { type: 'openFile'; path?: string });

export interface ModelSetup {
	action: 'configure' | 'switch' | 'local-key' | 'remote-key' | 'reconnect' | 'wait' | 'extension' | 'settings';
	hint: string;
	label: string;
	providerId?: string;
	scope?: 'workspace' | 'user';
}

export type ChatHostMessage = {
	type: string;
	[key: string]: any;
};

export function isChatGuestMessage(value: unknown): value is ChatGuestMessage {
	return Boolean(value) && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string';
}
