// SPDX-License-Identifier: AGPL-3.0-only
import { reserveOutput, writeOutput } from './output/stdio';
import { serveAcp } from './acp';
import { plugins } from './commands/plugins';
import { serve } from './commands/serve';
import { connectSshBridge } from './ssh';
import { parseArgs } from 'node:util';
import { listSessions } from '@comonad/harness';
import { version } from '../package.json';
import { configure, inputText, UsageError } from './commands/config';
import { conversation } from './commands/turn';
import { webCommand } from './commands/web';
import { NodeHost, NodePaths, type NodeOptions } from '@comonad/host-node';
import { plain } from './output/terminal';
import { EXIT } from './output/turn';

const HELP = `Comonad ${version}

  comonad acp                                    Agent Client Protocol v1 over stdio
  comonad run [--json] [--session ID] PROMPT      Read stdin when PROMPT is absent
  comonad chat [--session ID]                     Interactive terminal
  comonad web [--no-open] [--port N] [--host ADDR]  Local web client for this workspace
  comonad session list [--json]                   Read this workspace's history
  comonad session resume ID [PROMPT] [--json]     Open a specific conversation
  comonad model list [--json]                     List configured models offline
  comonad model serve --bootstrap-fd FD [--port N]   Serve one SSH connection
  comonad plugin list [--json]                    List the shipped plugins
  comonad plugin install|uninstall ID              Manage the CLI copy only
  comonad config [show|trust|untrust]
  comonad config provider ID URL --model NAME [--key-env NAME]
  comonad config model ID                         Select a model
  comonad config set-key ID                       Read one secret from a pipe
  comonad config delete-key ID

  --cwd DIR            Workspace (defaults to the current directory)
  --model ID           Provider, provider:model or local/provider:model
  --no-open            (web) Print the URL without opening a browser
  --read-only          (web) Keep approvals and questions in the terminal only
  --host ADDR          (web) Loopback address literal to bind (default 127.0.0.1)
  --trusted-host H[:P] (web) Also admit this Host authority, for a proxy or tunnel
  --tls-cert FILE      (web) PEM certificate chain for an HTTPS listener
  --tls-key FILE       (web) PEM private key for the certificate
  --port N             (web, model serve) Listener port; 0 lets the OS choose
  --trust              Trust this workspace for one invocation
  --bridge-stdin       Read the one-time bridge record for run or session resume
  --bridge-port N      Override the loopback port on the receiving side
  --fallback-model ID  Explicit runtime fallback for a known unsent bridge call
  --allow-write        Permit workspace edits subject to policy
  --allow-shell        Permit sandboxed commands subject to policy
  --allow-network      Permit network tools subject to policy
  --allow-hooks        Run configured hooks in a trusted workspace
  --allow-mcp          Connect configured MCP servers in a trusted workspace
  --allow-plugins      Load trusted project JavaScript in this process

Run is read-only by default. An unanswered approval is denied.
JSON Lines v1 uses one end event with exit code 0 (ok), 1 (error), 3 (denied),
4 (paused), or 130 (cancelled). Invalid command lines exit with 2.
`;

function parse() {
	try {
		return parseArgs({
			allowPositionals: true,
			options: {
				help: { type: 'boolean', short: 'h' },
				version: { type: 'boolean', short: 'v' },
				json: { type: 'boolean' },
				cwd: { type: 'string' },
				model: { type: 'string' },
				session: { type: 'string' },
				'key-env': { type: 'string' },
				trust: { type: 'boolean' },
				port: { type: 'string' },
				host: { type: 'string' },
				'no-open': { type: 'boolean' },
				'read-only': { type: 'boolean' },
				'trusted-host': { type: 'string', multiple: true },
				'tls-cert': { type: 'string' },
				'tls-key': { type: 'string' },
				'bootstrap-fd': { type: 'string' },
				'bridge-stdin': { type: 'boolean' },
				'bridge-port': { type: 'string' },
				'fallback-model': { type: 'string' },
				'allow-write': { type: 'boolean' },
				'allow-shell': { type: 'boolean' },
				'allow-network': { type: 'boolean' },
				'allow-mcp': { type: 'boolean' },
				'allow-hooks': { type: 'boolean' },
				'allow-plugins': { type: 'boolean' },
			},
		});
	} catch {
		// Parser exceptions can echo an entire argument, including a mistakenly pasted secret.
		throw new UsageError('Invalid options. See comonad --help.');
	}
}

async function main(controller: AbortController): Promise<number> {
	const { positionals: [command, ...args], values } = parse();
	if (values.version || values.help || !command || command === 'help') {
		writeOutput(values.version ? version + '\n' : HELP);
		return EXIT.ok;
	}
	const [action, id] = args;
	if (command === 'model' && action === 'serve' && args.length === 1) {
		return serve(Number(values.port ?? 0), Number(values['bootstrap-fd']), controller.signal);
	}
	const bridge = values['bridge-stdin'];
	const resume = command === 'session' && action === 'resume';
	const canBridge = (command === 'run' && args.join(' ').trim()) || (resume && args.length === 2);
	if ((bridge && (!canBridge || process.stdin.isTTY)) ||
		(!bridge && (values['bridge-port'] !== undefined || values['fallback-model'] !== undefined))) {
		throw new UsageError('A piped bridge requires run with a prompt or session resume with only a session ID.');
	}
	const tty = !bridge && !!process.stdin.isTTY && !!process.stderr.isTTY && !values.json;
	const chat = command === 'chat' || (resume && args.length === 2 && tty);
	if (chat && !tty) {
		throw new UsageError('Chat requires a terminal. Use comonad run for pipes and JSON output.');
	}
	const options: NodeOptions = {
		workspace: values.cwd ?? process.cwd(),
		trust: values.trust,
		fallbackModel: values['fallback-model'],
		model: command === 'config' ? undefined : values.model,
		write: values['allow-write'],
		shell: values['allow-shell'],
		network: values['allow-network'],
		mcp: values['allow-mcp'],
		hooks: values['allow-hooks'],
		plugins: values['allow-plugins'],
		interactive: tty && (chat || resume || command === 'run' || command === 'web'),
		notify: text => process.stderr.write(plain(text) + '\n'),
	};
	if (command === 'web') {
		if (args.length || values.json || values.session !== undefined) {
			throw new UsageError('Web uses its own session list. Use --cwd to choose the workspace.');
		}
		const port = values.port === undefined ? 0 : Number(values.port);
		if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
			throw new UsageError('Expected --port as an integer between 0 and 65535.');
		}
		if (!!values['tls-cert'] !== !!values['tls-key']) {
			throw new UsageError('Pass both --tls-cert and --tls-key, or neither.');
		}
		return webCommand(options, {
			noOpen: !!values['no-open'],
			readOnly: !!values['read-only'],
			port,
			host: values.host,
			trustedHosts: values['trusted-host'],
			tlsCert: values['tls-cert'],
			tlsKey: values['tls-key'],
		}, controller);
	}
	if (command === 'acp') {
		if (args.length || values.json || values.session !== undefined) {
			throw new UsageError('ACP uses its own sessions and JSON-RPC messages over stdio.');
		}
		await serveAcp(options, controller.signal);
		return controller.signal.aborted ? EXIT.cancelled : EXIT.ok;
	}
	if (command === 'run' || command === 'chat' || resume) {
		if ((resume && (!id || values.session !== undefined)) || values.session === '') {
			throw new UsageError('Specify one session ID.');
		}
		let text = (resume ? args.slice(2) : args).join(' ').trim();
		if (!text && command === 'run') {
			text = await inputText(controller.signal);
		}
		if (!text && command === 'run') {
			throw new UsageError('Expected a non-empty prompt.');
		}
		return conversation(options, {
			id: resume ? id : values.session, text, chat, resume, json: !!values.json,
			bridge: bridge ? () => connectSshBridge({
				port: values['bridge-port'] === undefined ? undefined : Number(values['bridge-port']),
				signal: controller.signal,
				clientVersion: version,
			}) : undefined,
		}, controller);
	}
	if (command === 'plugin') {
		await plugins(options.workspace, args, !!values.json);
	} else if (command === 'session' && action === 'list' && args.length === 1) {
		const paths = new NodePaths(options);
		const history = listSessions(paths.storage.sessions, paths.directory);
		if (history.length) {
			paths.protectHistory(options.trust);
		}
		const list = history
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.map(({ id, title, updatedAt, cursor }) => ({ id, title: paths.redactor.text(title), updatedAt, suspended: !!cursor }));
		if (values.json) {
			writeOutput(JSON.stringify(list) + '\n');
		} else {
			for (const item of list) {
				writeOutput(plain(item.id + '\t' + item.title) + '\n');
			}
		}
	} else if (command === 'config' && (action === 'trust' || action === 'untrust')) {
		if (args.length !== 1) {
			throw new UsageError('Choose the workspace using --cwd.');
		}
		const { directory, files } = new NodePaths(options);
		const trusted = action === 'trust';
		files.trust(directory, trusted);
		writeOutput(JSON.stringify({ workspace: directory, trusted }) + '\n');
	} else if (command === 'config') {
		const host = new NodeHost(!action || action === 'show' ? options : { ...options, trust: false });
		const result = await configure(host, args, controller.signal, values.model, values['key-env']);
		writeOutput(host.redactor.json(result) + '\n');
	} else if (command === 'model' && action === 'list' && args.length === 1) {
		const host = new NodeHost(options);
		const list = host.entries().map(({ id, model, origin }) => ({ id: id + ':' + model, origin }));
		if (values.json) {
			writeOutput(host.redactor.json(list) + '\n');
		} else {
			for (const item of list) {
				writeOutput(plain(host.redactor.text(item.id + '\t' + item.origin)) + '\n');
			}
		}
	} else {
		throw new UsageError('Unknown command. See comonad --help.');
	}
	return EXIT.ok;
}

reserveOutput();
const controller = new AbortController();
const cancel = () => controller.abort();
// Closing a pipeline should release the same resources as a terminal interrupt.
process.stdout.on('error', cancel);
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
main(controller).then(code => {
	process.exitCode = code;
}, error => {
	process.stderr.write(plain(error instanceof Error ? error.message : String(error)) + '\n');
	process.exitCode = error instanceof UsageError ? EXIT.usage : controller.signal.aborted ? EXIT.cancelled : EXIT.error;
}).finally(() => {
	process.off('SIGINT', cancel);
	process.off('SIGTERM', cancel);
});
