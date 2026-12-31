#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const usage = `Usage: comonad-ssh [options] HOST -- [run options] "prompt"
       comonad-ssh --resume ID [options] HOST -- [resume options]
  --resume ID        Explicitly retry a paused turn over a fresh bridge
  --local PATH       Local comonad executable (default comonad)
  --remote PATH      Remote comonad executable (default comonad)
  --cwd PATH         Absolute workspace on the remote POSIX host
  --ssh-config PATH  Optional OpenSSH configuration

The host must already be trusted by SSH. Use GatewayPorts no or clientspecified.
A resume may repeat a model request if its previous outcome is unknown.`;

// The SSH command is interpreted by the remote login shell. Quote each argument
// separately, including executable names, workspace paths and untrusted prompts.
function quote(value) {
	return "'" + value.replaceAll("'", "'\\''") + "'";
}

function sshEnv() {
	return Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'LANG', 'LC_ALL', 'TMPDIR']
		.filter(key => process.env[key]).map(key => [key, process.env[key]]));
}

async function run() {
	const { values, positionals: [host, ...args] } = parseArgs({
		options: {
			local: { type: 'string', default: 'comonad' },
			remote: { type: 'string', default: 'comonad' },
			cwd: { type: 'string' },
			resume: { type: 'string' },
			'ssh-config': { type: 'string' },
			help: { type: 'boolean', short: 'h' },
		},
		allowPositionals: true,
	});
	if (values.help) {
		console.log(usage);
		return 0;
	}
	if (process.platform === 'win32' || !host || !/^[a-zA-Z0-9_\[][a-zA-Z0-9._@:\[\]%-]*$/.test(host)
		|| (values.resume !== undefined && (!values.resume.trim() || values.resume.startsWith('-')))
		|| (!args.length && !values.resume) || !values.local || !values.remote || values.remote.startsWith('-') || (values.cwd && !values.cwd.startsWith('/'))
		|| args.some(arg => /^--bridge-(stdin|port)(=|$)/.test(arg))) {
		throw new Error(usage);
	}
	const dir = mkdtempSync(join(tmpdir(), 'comonad-'));
	const socket = join(dir, 'ssh');
	const active = new Set();
	let interrupted = 0;
	function stop(code) {
		interrupted ||= code;
		for (const child of active) {
			child.kill();
		}
	}
	const interrupt = () => stop(130);
	const terminate = () => stop(143);
	process.once('SIGINT', interrupt);
	process.once('SIGTERM', terminate);

	function launch(file, argv, stdio, env = sshEnv(), timeout = 0) {
		if (interrupted) {
			throw new Error('Interrupted');
		}
		const child = spawn(file, argv, { stdio, env, timeout });
		active.add(child);
		const result = new Promise(resolve => {
			child.on('error', () => resolve(1));
			child.once('close', code => {
				active.delete(child);
				resolve(code ?? 1);
			});
		});
		return { child, result };
	}

	try {
		// A private multiplexing master lets us wait for the reverse-forward ACK.
		// No provider environment or local login agent is forwarded to the host.
		const master = launch('ssh', [
			...(values['ssh-config'] ? ['-F', values['ssh-config']] : []),
			'-M', '-S', socket, '-N', '-T', '-o', 'ControlPersist=no', '-o', 'BatchMode=yes',
			'-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
			'-o', 'StrictHostKeyChecking=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ClearAllForwardings=yes',
			'-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'PermitLocalCommand=no', host,
		], ['ignore', 'ignore', 'inherit']);
		const limit = Date.now() + 30_000;
		while (!existsSync(socket)) {
			if (!active.has(master.child) || Date.now() >= limit) {
				throw new Error('Could not establish the SSH control connection');
			}
			await delay(25);
		}

		const local = launch(values.local, ['model', 'serve', '--port', '0', '--bootstrap-fd', '3'],
			['ignore', 'ignore', 'inherit', 'pipe'], process.env);
		const bootstrap = local.child.stdio[3];
		const startup = setTimeout(() => bootstrap.destroy(new Error('Model host startup timeout')), 30_000);
		let record = Buffer.alloc(0);
		try {
			for await (const chunk of bootstrap) {
				if (record.length + chunk.length > 256) {
					throw new Error('Invalid model host bootstrap');
				}
				record = Buffer.concat([record, chunk]);
			}
		} finally {
			clearTimeout(startup);
		}
		let localPort;
		try {
			localPort = JSON.parse(record.toString('utf8')).port;
		} catch {
			throw new Error('Model host failed to start');
		}
		if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535 || record.at(-1) !== 10) {
			throw new Error('Invalid model host port');
		}
		// The control socket is authoritative. Never fall back to a new SSH connection.
		const control = ['-F', '/dev/null', '-S', socket, '-T', '-o', 'ProxyCommand=false', '-o', 'ExitOnForwardFailure=yes'];
		const forwarding = launch('ssh', [
			...control, '-O', 'forward', '-R', '127.0.0.1:0:127.0.0.1:' + localPort, host,
		], ['ignore', 'pipe', 'inherit'], sshEnv(), 10_000);
		let allocated = '';
		for await (const chunk of forwarding.child.stdout) {
			allocated += chunk;
		}
		const port = Number(allocated.trim());
		if (await forwarding.result || !Number.isInteger(port) || port < 1 || port > 65535) {
			throw new Error('The SSH host refused the loopback forward');
		}
		const cwd = values.cwd ? 'cd ' + quote(values.cwd) + ' && ' : '';
		const action = values.resume ? ['session', 'resume', values.resume] : ['run'];
		const command = cwd + 'exec ' + [values.remote, ...action, '--bridge-stdin', '--bridge-port', String(port), ...args]
			.map(quote).join(' ');
		const remote = launch('ssh', [...control, host, command], ['pipe', 'inherit', 'inherit']);
		remote.child.stdin.on('error', () => remote.child.kill());
		remote.child.stdin.end(record, () => record.fill(0));
		const code = await remote.result;
		return interrupted || code;
	} catch (error) {
		if (interrupted) {
			return interrupted;
		}
		throw error;
	} finally {
		stop(0);
		for (const child of active) {
			const reap = setTimeout(() => child.kill('SIGKILL'), 2_000);
			child.once('close', () => clearTimeout(reap));
			reap.unref();
		}
		process.off('SIGINT', interrupt);
		process.off('SIGTERM', terminate);
		rmSync(dir, { recursive: true, force: true });
	}
}

try {
	process.exitCode = await run();
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
