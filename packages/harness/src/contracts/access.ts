// SPDX-License-Identifier: AGPL-3.0-only
import { capabilitiesOf, isShellCapability, writesWorkspace } from '../lib/policy';
import { meetSandboxMode } from '../lib/subagent';
import type { Capability, SessionPolicy, ToolSpec } from '../lib/types';
import type { Host } from './host';

/** Limits supplied by an embedding client. Never derive them from session or project JSON. */
export interface HostAccess {
	readonly capabilities: readonly Capability[];
	readonly network: boolean;
	readonly denyReadPaths: readonly string[];
	readonly hooks: boolean;
	readonly mcp: boolean;
	readonly projectPlugins: boolean;
	allows(tool: ToolSpec): boolean;
}

function permits(host: Host, access: HostAccess, capability: Capability): boolean {
	if (!access.capabilities.includes(capability)) {
		return false;
	}
	if (isShellCapability(capability)) {
		return host.trusted() && host.sandboxKind() !== 'none';
	}
	return !writesWorkspace(capability) || host.trusted();
}

export function hostAllows(host: Host | undefined, tool: ToolSpec): boolean {
	const access = host?.access;
	return !host || !access || (permits(host, access, tool.capability) && access.allows(tool) &&
		(!tool.needsNetwork || (access.network && host.trusted())) && !tool.unsandboxed);
}

/** Reapply even to complete policies supplied by paused turns and delegated tasks. */
export function constrainPolicy(host: Host, policy: SessionPolicy): SessionPolicy {
	const access = host.access;
	if (!access) {
		return policy;
	}
	const capabilities = [...capabilitiesOf(policy)].filter(capability => permits(host, access, capability));
	const writable = capabilities.some(c => writesWorkspace(c) || c === 'shell_test' || c === 'shell_rw');
	return {
		...policy,
		capabilities,
		workingDirectory: host.workspace(),
		sandboxMode: meetSandboxMode(policy.sandboxMode, writable ? 'workspace-only' : 'workspace-read'),
		denyReadPaths: [...new Set([...access.denyReadPaths, ...policy.denyReadPaths])],
		network: policy.network && access.network && host.trusted(),
	};
}
