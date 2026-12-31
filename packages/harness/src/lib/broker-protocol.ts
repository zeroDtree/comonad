// SPDX-License-Identifier: AGPL-3.0-only
import { isAbsolute, join, relative, sep } from 'node:path';
import { isInsideReal, realPathFor } from './scratch';
import {
	asSandboxMode,
	isInside,
	SYSTEM_READ_PREFIXES,
	sandboxReads,
	sandboxWrites,
	writeScopeFor,
	type SandboxMode,
	type SandboxOptions,
	type WriteScope,
} from './sandbox';

/**
 * The sandbox broker protocol. The extension host is the only process that may apply an OS sandbox;
 * a sandboxed child asks it to spawn a further child. The request carries a tool name and arguments,
 * never a profile: the broker derives the profile from the token's capability, and can only narrow
 * that capability. A request the outer sandbox could not have made itself is refused.
 */

export const MAX_BROKER_DEPTH = 4;

export type BrokerTool = 'run_shell' | 'run_shell_readonly' | 'run_shell_test';

/** What the broker is allowed to hand a nested child. Roots are canonical absolute paths. */
export interface BrokerCapability {
	sessionId: string;
	rootSessionId: string;
	workspace: string;
	scratch: string;
	sandboxMode: SandboxMode;
	/** Paths the caller may write. `['/']` means the caller is full-access. */
	writeRoots: string[];
	/** The scope those roots came from; the broker narrows requests against this, not against a path guess. */
	writeScope: WriteScope;
	read: 'workspace' | 'all';
	network: boolean;
	depth: number;
	denyReadPaths: string[];
	/** The request kinds this capability may still open; the broker checks this before any path. */
	tools: Set<BrokerTool | 'vscodeTest'>;
}

export interface BrokerOpenInput {
	sessionId: string;
	rootSessionId: string;
	workspace: string;
	scratch: string;
	sandboxMode: SandboxMode;
	write?: 'none' | 'scratch';
	network: boolean;
	denyReadPaths: readonly string[];
}

export interface BrokerHandle {
	socket: string;
	token: string;
}

/** The service the shell tools use to open a session; absent in a headless test kernel without it. */
export interface BrokerApi {
	open(input: BrokerOpenInput): Promise<BrokerHandle>;
}

export type BrokerErrorCode =
	| 'BrokerTokenInvalid'
	| 'BrokerCapabilityDenied'
	| 'BrokerDepthExceeded'
	| 'BrokerRequestInvalid'
	| 'BrokerSpawnFailed';

/** A fixed Git operation. Pathspecs are separate argv entries and never shell input. */
export interface GitReadCommand {
	git: 'status' | 'diff' | 'staged';
	excludes: string[];
	denyReadPaths: string[];
}

function absolutePath(value: unknown): value is string {
	return typeof value === 'string' && isAbsolute(value) && !value.includes('\0');
}

function validGitRead(command: GitReadCommand): boolean {
	if (!command || !['status', 'diff', 'staged'].includes(command.git)) {
		return false;
	}
	const path = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0');
	return Array.isArray(command.excludes)
		&& command.excludes.every((item) => path(item) && /^:\(exclude(?:,glob|,literal)?\)/.test(item))
		&& Array.isArray(command.denyReadPaths)
		&& command.denyReadPaths.every(absolutePath);
}

/** Git can read old file contents from the index even when the sandbox denies their disk paths. */
export function gitReadArgv(command: GitReadCommand, workspace: string, denied: readonly string[] = command.denyReadPaths): string[] {
	const excludes = new Set(command.excludes);
	for (const path of denied) {
		if (isInside(workspace, path)) {
			excludes.add(`:(exclude,literal)${relative(workspace, path).split(sep).join('/')}`);
		}
	}
	const args = command.git === 'status'
		? ['status', '--porcelain=v1', '--branch']
		: ['diff', '--no-ext-diff', '--no-textconv', ...(command.git === 'staged' ? ['--cached'] : [])];
	return ['git', '--no-optional-locks', ...args, '--', '.', ...excludes];
}

export interface BrokerExecRequest {
	type: 'exec';
	tool: BrokerTool;
	command: string | GitReadCommand;
	cwd: string;
	workspace: string;
	scratch?: string;
	/** The nested tool's own sandbox mode; the broker checks it is inside the capability. */
	mode: SandboxMode;
	/** A nested shell cannot opt into more than its parent allowed. Missing means offline. */
	network?: boolean;
	denyReadPaths?: readonly string[];
	timeoutMs?: number;
	/** A small whitelist of the caller's environment (HOME/TMPDIR/PATH/...), never secrets. */
	env?: Record<string, string>;
}

export interface BrokerVscodeRequest {
	type: 'vscodeTest';
	executable: string;
	args: string[];
	cwd: string;
	workspace: string;
	scratch: string;
	userData: string;
	extensions: string;
	env?: Record<string, string>;
}

export type BrokerRequest = BrokerExecRequest | BrokerVscodeRequest | { type: 'cancel' };

export interface BrokerAuth {
	type: 'auth';
	token: string;
}

export type BrokerResponse =
	| { type: 'ready' }
	| { type: 'started'; id: string }
	| { type: 'stdout'; id: string; data: string }
	| { type: 'stderr'; id: string; data: string }
	| { type: 'exit'; id: string; code: number; timedOut?: boolean; aborted?: boolean }
	| { type: 'error'; code: BrokerErrorCode; message: string };

export type BrokerDecision =
	| { ok: true; options: SandboxOptions; child: BrokerCapability }
	| { ok: false; code: BrokerErrorCode; message: string };

/** The socket path a session's broker listens on. It lives inside the (short) scratch tree. */
export function brokerSocketPath(scratch: string): string {
	return join(scratch, '.broker', 'broker.sock');
}

/** The request kinds a write/read scope can still support. */
function toolsFor(write: WriteScope, read: 'workspace' | 'all'): Set<BrokerTool | 'vscodeTest'> {
	const tools = new Set<BrokerTool | 'vscodeTest'>(['run_shell_readonly']);
	if (write !== 'none') {
		tools.add('run_shell');
	}
	if (write === 'scratch' || write === 'all') {
		tools.add('run_shell_test');
		if (read === 'all') {
			tools.add('vscodeTest');
		}
	}
	return tools;
}

/** The capability an outer tool call gives the broker before any child exists. */
export function brokerCapabilityFor(input: BrokerOpenInput): BrokerCapability {
	const workspace = realPathFor(input.workspace);
	const scratch = realPathFor(input.scratch);
	const write = writeScopeFor({ sandboxMode: input.sandboxMode, write: input.write });
	const writeRoots =
		write === 'all' ? ['/'] : write === 'workspace' ? [workspace] : write === 'scratch' ? [scratch] : [];
	return {
		sessionId: input.sessionId,
		rootSessionId: input.rootSessionId,
		workspace,
		scratch,
		sandboxMode: input.sandboxMode,
		writeRoots,
		writeScope: write,
		read: sandboxReads(input.sandboxMode),
		network: input.network,
		depth: 1,
		denyReadPaths: input.denyReadPaths.map((path) => realPathFor(isAbsolute(path) ? path : join(workspace, path))),
		tools: toolsFor(write, sandboxReads(input.sandboxMode)),
	};
}

const ENV_KEYS = new Set([
	'PATH',
	'HOME',
	'TMPDIR',
	'TMP',
	'TEMP',
	'XDG_CACHE_HOME',
	'XDG_CONFIG_HOME',
	'XDG_DATA_HOME',
	'COMONAD_HOME',
	'COMONAD_SCRATCH',
	'COMONAD_WORKSPACE',
	'DISPLAY',
	'LANG',
	'LC_ALL',
	'TERM',
	// The VS Code test runner's own payload: the files, Mocha options and preloads. Without it the
	// nested extension host starts but the runner has nothing to run.
	'VSCODE_TEST_OPTIONS',
]);

function within(roots: readonly string[], target: string): boolean {
	return roots.some((root) => (root === '/' ? true : isInsideReal(root, target)));
}

function readable(cap: BrokerCapability, target: string): boolean {
	if (cap.read === 'all') {
		return true;
	}
	return (
		isInsideReal(cap.workspace, target) ||
		isInsideReal(cap.scratch, target) ||
		SYSTEM_READ_PREFIXES.some((prefix) => isInsideReal(prefix, target))
	);
}

function modeWithin(request: SandboxMode, outer: SandboxMode): boolean {
	if (sandboxReads(request) === 'all' && sandboxReads(outer) !== 'all') {
		return false;
	}
	const rank = { none: 0, workspace: 1, all: 2 } as const;
	return rank[sandboxWrites(request)] <= rank[sandboxWrites(outer)];
}

function whitelistEnv(env: Record<string, string> | undefined): NodeJS.ProcessEnv | undefined {
	if (!env) {
		return undefined;
	}
	const out: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (ENV_KEYS.has(key) && typeof value === 'string') {
			out[key] = value;
		}
	}
	return Object.keys(out).length ? out : undefined;
}

function timeout(value: number | undefined): number {
	return Math.max(250, Math.min(value ?? 60_000, 300_000));
}

/** The write scope the capability itself allows, before the request narrows it. */
function capabilityWrite(cap: BrokerCapability): WriteScope {
	return cap.writeScope;
}

/** The narrower of two write scopes. `scratch` sits between no writes and workspace writes. */
function narrower(
	requested: 'none' | 'scratch' | 'workspace' | 'all',
	allowed: 'none' | 'scratch' | 'workspace' | 'all',
): 'none' | 'scratch' | 'workspace' | 'all' {
	const rank = { none: 0, scratch: 1, workspace: 2, all: 3 } as const;
	return rank[requested] <= rank[allowed] ? requested : allowed;
}

function deny(code: BrokerErrorCode, message: string): BrokerDecision {
	return { ok: false, code, message };
}

/**
 * Checks one request against a capability and builds the profile the broker will apply. The child
 * capability is the intersection of the parent capability and the request's own write/read scope.
 */
export function checkBrokerRequest(cap: BrokerCapability, req: BrokerRequest): BrokerDecision {
	if (!req || (req.type !== 'exec' && req.type !== 'vscodeTest' && req.type !== 'cancel')) {
		return deny('BrokerRequestInvalid', 'unknown request type');
	}
	if (req.type === 'cancel') {
		return deny('BrokerRequestInvalid', 'a cancel request does not open a child');
	}
	const requestedTool = req.type === 'exec' ? req.tool : 'vscodeTest';
	if (!cap.tools.has(requestedTool)) {
		return deny('BrokerCapabilityDenied', `${requestedTool} is not allowed by the outer capability`);
	}
	if (cap.depth >= MAX_BROKER_DEPTH) {
		return deny('BrokerDepthExceeded', `sandbox depth ${cap.depth} reached the limit ${MAX_BROKER_DEPTH}`);
	}
	if (!absolutePath(req.workspace) || !absolutePath(req.cwd) || (req.scratch !== undefined && !absolutePath(req.scratch))) {
		return deny('BrokerRequestInvalid', 'expected absolute sandbox paths');
	}
	if (req.type === 'exec') {
		if (asSandboxMode(req.mode) !== req.mode ||
			(req.network !== undefined && typeof req.network !== 'boolean') ||
			(req.denyReadPaths !== undefined && (!Array.isArray(req.denyReadPaths) || !req.denyReadPaths.every(absolutePath)))) {
			return deny('BrokerRequestInvalid', 'invalid nested sandbox policy');
		}
		if (typeof req.command !== 'string' && (
			req.tool !== 'run_shell_readonly' || (req.mode !== 'workspace-read' && req.mode !== 'read-only') || !validGitRead(req.command)
		)) {
			return deny('BrokerRequestInvalid', 'expected a read-only Git request');
		}
		const git = typeof req.command === 'string' ? undefined : req.command;
		if (!modeWithin(req.mode, cap.sandboxMode)) {
			return deny(
				'BrokerCapabilityDenied',
				`requested sandbox mode ${req.mode} is wider than the outer mode ${cap.sandboxMode}`,
			);
		}
		const workspace = realPathFor(req.workspace);
		const cwd = realPathFor(req.cwd);
		const scratch = realPathFor(req.scratch ?? cap.scratch);
		if (cwd !== workspace || !readable(cap, workspace) || !within([cap.scratch, workspace], scratch)) {
			return deny('BrokerCapabilityDenied', 'the command must run in a readable workspace with a permitted scratch tree');
		}
		const denied = [...(req.denyReadPaths ?? []), ...(git?.denyReadPaths ?? [])];
		const denyReadPaths = [...new Set([...cap.denyReadPaths, ...denied.map((path) => realPathFor(path))])];
		if (denyReadPaths.some((path) => isInside(path, workspace))) {
			return deny('BrokerCapabilityDenied', 'the workspace is denied by policy');
		}
		const network = !git && cap.network && req.network === true;
		const requested = writeScopeFor({
			sandboxMode: req.mode,
			write: req.tool === 'run_shell_readonly' ? 'none' : req.tool === 'run_shell_test' ? 'scratch' : undefined,
		});
		// The request may ask for more than the outer tool promised (a full-access nested policy under
		// a scratch-only test shell, for example). The profile is built from the *narrower* of the two.
		const write = narrower(requested, capabilityWrite(cap));
		if (write === 'workspace' && !within(cap.writeRoots, workspace)) {
			return deny('BrokerCapabilityDenied', `requested workspace ${workspace} is outside the outer write roots`);
		}
		if (write === 'scratch' && !within(cap.writeRoots, scratch)) {
			return deny('BrokerCapabilityDenied', `requested scratch ${scratch} is outside the outer write roots`);
		}
		// A test shell's workspace is read-only; only its scratch has to sit inside the outer capture.
		// A workspace-write run_shell, by contrast, promises writes to its workspace, so that path must
		// be inside the outer write roots when the effective profile is the scratch.
		if (write === 'scratch' && req.tool === 'run_shell' && !within(cap.writeRoots, workspace)) {
			return deny('BrokerCapabilityDenied', `requested workspace ${workspace} is outside the outer write roots`);
		}
		// Both promises matter when the tool narrows a writable mode. In particular a
		// read-only call in workspace-only mode must never inherit all reads from its parent.
		const confined = cap.read === 'workspace' || sandboxReads(req.mode) === 'workspace';
		const mode: SandboxMode = write === 'none'
			? confined ? 'workspace-read' : 'read-only'
			: confined ? 'workspace-only' : req.mode;
		const extraWriteRoots = write === 'scratch' && req.tool === 'run_shell' ? [workspace] : [];
		const env = git ? undefined : whitelistEnv(req.env);
		// The test shell's own scratch is authoritative for these; a caller's inherited HOME/TMPDIR
		// may point at the outer scratch and would make `$COMONAD_SCRATCH` disagree with the tool.
		if (env && req.tool !== 'run_shell_readonly') {
			for (const key of ['HOME', 'TMPDIR', 'TMP', 'TEMP', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'COMONAD_SCRATCH']) {
				delete env[key];
			}
		}
		const options: SandboxOptions = {
			sandboxMode: mode,
			write: write === 'none' ? 'none' : write === 'scratch' ? 'scratch' : undefined,
			scratch,
			extraWriteRoots,
			network,
			denyReadPaths,
			timeoutMs: timeout(req.timeoutMs),
			extraEnv: env,
		};
		const childWriteRoots = write === 'none' ? []
			: write === 'scratch' ? [scratch, ...extraWriteRoots]
			: write === 'workspace' ? [workspace] : ['/'];
		return {
			ok: true,
			options,
			child: {
				...cap,
				workspace,
				scratch,
				sandboxMode: mode,
				writeRoots: childWriteRoots,
				writeScope: write,
				depth: cap.depth + 1,
				network,
				denyReadPaths,
				read: sandboxReads(mode),
				tools: toolsFor(write, sandboxReads(mode)),
			},
		};
	}

	// VS Code is launched with the scratch-write profile: the install lives outside scratch and is
	// therefore read-only; user-data, extensions and the test copy live inside scratch and are writable.
	if (cap.read !== 'all') {
		return deny('BrokerCapabilityDenied', 'the outer read scope is confined to the workspace; VS Code needs all reads');
	}
	if (!absolutePath(req.scratch) || !absolutePath(req.userData) || !absolutePath(req.extensions) ||
		!absolutePath(req.executable) || !Array.isArray(req.args) || req.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
		return deny('BrokerRequestInvalid', 'invalid VS Code launch arguments');
	}
	const scratch = realPathFor(req.scratch);
	const userData = realPathFor(req.userData);
	const extensions = realPathFor(req.extensions);
	const workspace = realPathFor(req.workspace);
	const cwd = realPathFor(req.cwd);
	const executable = realPathFor(req.executable);
	if (!within(cap.writeRoots, scratch)) {
		return deny('BrokerCapabilityDenied', `requested scratch ${scratch} is outside the outer write roots`);
	}
	if (!within([scratch], userData) || !within([scratch], extensions)) {
		return deny('BrokerCapabilityDenied', 'user-data and extensions must live inside the scratch tree');
	}
	if (within([scratch], executable)) {
		return deny('BrokerCapabilityDenied', 'the VS Code executable must live outside the scratch tree');
	}
	if (!readable(cap, executable) || !readable(cap, workspace) || !readable(cap, cwd)) {
		return deny('BrokerCapabilityDenied', 'the VS Code install or test workspace is outside the outer read scope');
	}
	const env = whitelistEnv(req.env);
	if (env) {
		for (const key of ['HOME', 'TMPDIR', 'TMP', 'TEMP', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'COMONAD_SCRATCH']) {
			delete env[key];
		}
	}
	const options: SandboxOptions = {
		sandboxMode: 'workspace-write',
		write: 'scratch',
		scratch,
		network: cap.network,
		denyReadPaths: cap.denyReadPaths,
		timeoutMs: 0,
		extraEnv: env,
		// The test host is an extension-host process; its VSCODE_* IPC markers and Electron-as-Node
		// marker would make the real Code binary join the parent instance instead of starting its own.
		dropEnv: [
			'ELECTRON_RUN_AS_NODE',
			'ELECTRON_NO_ATTACH_CONSOLE',
			'VSCODE_AMD_ENTRYPOINT',
			'VSCODE_CLI',
			'VSCODE_CODE_CACHE_PATH',
			'VSCODE_CRASH_REPORTER_PROCESS_TYPE',
			'VSCODE_CWD',
			'VSCODE_DEV',
			'VSCODE_HANDLES_UNCAUGHT_ERRORS',
			'VSCODE_IPC_HOOK',
			'VSCODE_IPC_HOOK_CLI',
			'VSCODE_L10N_BUNDLE_LOCATION',
			'VSCODE_NLS_CONFIG',
			'VSCODE_PID',
		],
	};
	return {
		ok: true,
		options,
		child: {
			...cap,
			workspace,
			scratch,
			sandboxMode: 'workspace-write',
			writeRoots: [scratch],
			writeScope: 'scratch',
			depth: cap.depth + 1,
			denyReadPaths: cap.denyReadPaths,
			tools: toolsFor('scratch', 'all'),
		},
	};
}
