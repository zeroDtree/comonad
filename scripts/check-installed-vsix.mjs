// SPDX-License-Identifier: AGPL-3.0-only
// node scripts/check-installed-vsix.mjs [--candidate DIR] [--baseline M0_DIR]
// With a baseline, each case starts by installing and using the old builds in a fresh VS Code profile.
import { execFile, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { provider } from './vsix-tests/provider.mjs';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const fromEditor = createRequire(join(root, 'apps/vscode/package.json'));
const { downloadAndUnzipVSCode, resolveCliPathFromVSCodeExecutablePath } = fromEditor('@vscode/test-electron');
const { pdfOf } = fromEditor('@comonad/harness/testing');
const { values } = parseArgs({ options: { baseline: { type: 'string' }, candidate: { type: 'string', default: root } } });
const baseline = values.baseline && artifacts(values.baseline);
const candidate = artifacts(values.candidate);
const code = process.env.COMONAD_VSCODE_EXECUTABLE || await downloadAndUnzipVSCode({
	version: '1.148.0',
	// Share the editor download with the single-extension and paired test suites.
	cachePath: join(root, 'apps/vscode/.vscode-test'),
});
// Like @vscode/test-electron, launch the unpacked editor without Chromium's
// setuid helper on hosted Linux runners. Keep local and custom installs unchanged.
const editorArgs = process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true'
	&& process.env.RUNNER_ENVIRONMENT === 'github-hosted' && !process.env.COMONAD_VSCODE_EXECUTABLE
	? ['--no-sandbox', '--disable-gpu-sandbox'] : [];
// Run the Windows CLI directly so a path with spaces or shell syntax is always a single argument.
const windows = process.platform === 'win32';
const cli = windows ? code : resolveCliPathFromVSCodeExecutablePath(code);
const cliArgs = windows ? [resolve(code, '..', 'resources/app/out/cli.js')] : [];

if (baseline) {
	await scenario('main-only', { comonad: candidate.comonad });
	await scenario('local-only', { 'comonad-local': candidate['comonad-local'] });
}
await scenario(baseline ? 'both' : 'fresh', candidate);

function artifacts(dir) {
	const paths = readdirSync(dir);
	function one(pattern) {
		const files = paths.filter(file => pattern.test(file));
		if (files.length !== 1) {
			throw new Error(`Expected one ${pattern} in ${dir}, found ${files.length}`);
		}
		return resolve(dir, files[0]);
	}
	return {
		comonad: one(/^comonad-\d.*\.vsix$/),
		'comonad-local': one(/^comonad-local-\d.*\.vsix$/),
		'comonad-extension-pack': one(/^comonad-extension-pack\.vsix$/),
	};
}

// Both builds can have the same version. Check the exact bytes loaded, including the unchanged end.
function digest(path) {
	const args = [path, 'extension/dist/extension.js'];
	const opts = { maxBuffer: 100 * 1024 * 1024 };
	const bytes = windows
		? execFileSync('tar', ['-xOf', ...args], opts)
		: execFileSync('unzip', ['-p', ...args], opts);
	return createHash('sha256').update(bytes).digest('hex');
}

async function scenario(name, upgrade) {
	const home = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'co-vsix-'));
	const fixture = await provider();
	try {
		for (const path of ['ext', 'ud/User', 'driver', 'fixtures', '.comonad/plugins', '.comonad-local']) {
			mkdirSync(join(home, path), { recursive: true, mode: 0o700 });
		}
		const write = (file, value) => writeFileSync(join(home, file), JSON.stringify(value), { mode: 0o600 });
		write('ud/User/settings.json', {
			'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'update.mode': 'none',
			'telemetry.telemetryLevel': 'off', 'chat.disableAIFeatures': true,
		});
		write('driver/package.json', {
			name: 'comonad-vsix-driver', publisher: 'test', version: '1.0.0', engines: { vscode: '^1.137.0' },
		});
		write('.comonad-local/settings.json', fixture.settings);
		write('.comonad/cordis.yml', [{ id: 'vsix-matrix', name: './plugins/probe.cjs' }]);
		const probe = join(import.meta.dirname, 'vsix-tests/probe.cjs');
		const plugin = join(home, '.comonad/plugins/probe.cjs');
		copyFileSync(probe, plugin);
		writeFileSync(join(home, 'fixtures/sample.pdf'), pdfOf(['First page', 'Second page']));
		// Keep user credentials, VS Code instance handles and login shell state outside this test.
		const env = {
			HOME: home, USERPROFILE: home, COMONAD_HOME: home, VSCODE_CLI: '1',
			PATH: windows ? process.env.PATH : '/usr/bin:/bin:/usr/sbin:/sbin',
			SHELL: '/bin/sh', TMPDIR: home, TMP: home, TEMP: home,
			XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, APPDATA: home, LOCALAPPDATA: home,
			COMONAD_VSIX_FIXTURE_KEY: fixture.key,
		};
		for (const key of ['DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'SystemRoot', 'WINDIR']) {
			if (process.env[key]) {
				env[key] = process.env[key];
			}
		}
		const common = [`--user-data-dir=${home}/ud`, `--extensions-dir=${home}/ext`, '--use-mock-keychain'];
		const installed = {};
		async function install(files, phase) {
			const args = Object.values(files).flatMap(path => ['--install-extension', path]);
			if (args.length) {
				await run(cli, [...cliArgs, ...common, '--force', '--do-not-include-pack-dependencies', ...args], {
					cwd: home, env: windows ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env, timeout: 60_000,
				});
			}
			Object.assign(installed, files);
			const expected = { comonad: digest(installed.comonad), 'comonad-local': digest(installed['comonad-local']) };
			await run(code, [
				...editorArgs, ...common, '--disable-gpu', '--disable-telemetry', '--skip-welcome', '--skip-release-notes',
				'--no-cached-data', '--disable-updates', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
				`--extensionDevelopmentPath=${home}/driver`,
				`--extensionTestsPath=${join(import.meta.dirname, 'vsix-tests/driver.cjs')}`,
			], {
				cwd: home, timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
				env: { ...env, COMONAD_VSIX_CASE: JSON.stringify({ phase, root: home, expected }) },
			});
			assert.deepEqual(readFileSync(plugin), readFileSync(probe), 'third-party plugin changed');
			return JSON.parse(readFileSync(join(home, `${phase}.json`), 'utf8'));
		}
		if (baseline) {
			await install(baseline, 'seed');
		}
		const result = await install(upgrade, baseline ? 'upgrade' : 'fresh');
		if (!baseline) {
			result.restarted = (await install({}, 'restart')).reinstalled;
			assert.equal(result.restarted, true);
		}
		console.log(JSON.stringify({ name, ...result, calls: fixture.check() }));
	} catch (error) {
		const message = [error.message, error.stdout, error.stderr, ...fixture.errors].filter(Boolean).join('\n').slice(-4000);
		throw new Error(`${name} failed\n${message.replaceAll(fixture.key, '[redacted]')}`);
	} finally {
		fixture.close();
		rmSync(home, { recursive: true, force: true, maxRetries: 5 });
	}
}
