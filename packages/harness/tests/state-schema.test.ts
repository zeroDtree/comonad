// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { suite, test } from 'node:test';
import {
	STATE_SCHEMA_FILE,
	STATE_SCHEMA_LOCK,
	STATE_SCHEMA_VERSION,
	StateSchemaError,
	assertStateSchema,
	ensureStateSchema,
	migrateStateSchema,
	readStateSchema,
} from '../src/lib/state-schema';

const worker = '--state-schema-fixture';

function migrationWorker(root: string, marker: string): void {
	migrateStateSchema(root, [{
		version: STATE_SCHEMA_VERSION,
		run() {
			// Hold the lock long enough for the sibling process to contend for it.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
			appendFileSync(marker, `${process.pid}\n`);
		},
	}]);
}

function snapshot(root: string): Array<[string, number, string]> {
	return readdirSync(root).sort().map((name) => {
		const file = join(root, name);
		return [name, statSync(file).mtimeMs, readFileSync(file, 'utf8')];
	});
}

async function crash(child: ChildProcess): Promise<void> {
	if (child.exitCode === null && child.signalCode === null) {
		const exited = once(child, 'exit');
		child.kill('SIGKILL');
		await exited;
	}
}

if (process.argv[2] === worker) {
	migrationWorker(process.argv[3]!, process.argv[4]!);
} else {
	suite('State schema guard', () => {
		test('fresh state records the current version', () => {
			const base = mkdtempSync(join(tmpdir(), 'comonad-state-schema-'));
			const root = join(base, 'state');
			try {
				assert.equal(readStateSchema(root), undefined);
				assert.equal(existsSync(root), false, 'reading a missing root creates nothing');
				const schema = ensureStateSchema(root);
				assert.equal(schema.version, STATE_SCHEMA_VERSION);
				assert.ok(schema.updatedAt > 0);
				const file = join(root, STATE_SCHEMA_FILE);
				assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), schema);
				assert.equal(existsSync(join(root, STATE_SCHEMA_LOCK)), false);
				const before = statSync(file).mtimeMs;
				assert.deepEqual(ensureStateSchema(root), schema);
				assert.equal(statSync(file).mtimeMs, before, 'an existing compatible schema is left untouched');
			} finally {
				rmSync(base, { recursive: true, force: true });
			}
		});

		test('migration applies an additive step from fresh state and records the version', () => {
			const base = mkdtempSync(join(tmpdir(), 'comonad-state-schema-'));
			const root = join(base, 'state');
			try {
				let runs = 0;
				const schema = migrateStateSchema(root, [{
					version: STATE_SCHEMA_VERSION,
					run() { runs += 1; },
				}]);
				assert.equal(runs, 1);
				assert.equal(schema.version, STATE_SCHEMA_VERSION);
				assert.equal(readStateSchema(root)?.version, STATE_SCHEMA_VERSION);
				assert.equal(existsSync(join(root, STATE_SCHEMA_LOCK)), false);
			} finally {
				rmSync(base, { recursive: true, force: true });
			}
		});

		test('a newer state version is refused by name and nothing changes', () => {
			const base = mkdtempSync(join(tmpdir(), 'comonad-state-schema-'));
			const root = join(base, 'state');
			try {
				mkdirSync(root);
				const newer = STATE_SCHEMA_VERSION + 5;
				writeFileSync(join(root, STATE_SCHEMA_FILE), JSON.stringify({ version: newer, updatedAt: 123 }), 'utf8');
				writeFileSync(join(root, 'sentinel.txt'), 'keep', 'utf8');
				const before = snapshot(root);
				const attempts: Array<() => unknown> = [
					() => assertStateSchema(root),
					() => ensureStateSchema(root),
					() => migrateStateSchema(root, [{ version: STATE_SCHEMA_VERSION, run: () => assert.fail('migration must not run') }]),
				];
				for (const attempt of attempts) {
					assert.throws(attempt, (error: unknown) => {
						assert.ok(error instanceof StateSchemaError);
						assert.match(error.message, new RegExp(`version ${newer}`));
						assert.match(error.message, /newer/i);
						return true;
					});
					assert.deepEqual(snapshot(root), before, 'refusal is read-only and non-destructive');
				}
			} finally {
				rmSync(base, { recursive: true, force: true });
			}
		});

		test('read-only checks never mutate fresh or existing state', () => {
			const base = mkdtempSync(join(tmpdir(), 'comonad-state-schema-'));
			const missing = join(base, 'missing');
			const root = join(base, 'state');
			try {
				assert.equal(readStateSchema(missing), undefined);
				assert.equal(assertStateSchema(missing), undefined);
				assert.equal(existsSync(missing), false);
				mkdirSync(root);
				const schema = { version: STATE_SCHEMA_VERSION, updatedAt: 42 };
				writeFileSync(join(root, STATE_SCHEMA_FILE), JSON.stringify(schema), 'utf8');
				writeFileSync(join(root, 'sentinel.txt'), 'keep', 'utf8');
				const before = snapshot(root);
				assert.deepEqual(readStateSchema(root), schema);
				assert.deepEqual(assertStateSchema(root), schema);
				assert.deepEqual(snapshot(root), before);
				assert.equal(existsSync(join(root, STATE_SCHEMA_LOCK)), false);
			} finally {
				rmSync(base, { recursive: true, force: true });
			}
		});

		test('concurrent migrations do not run the same step twice', async () => {
			const base = mkdtempSync(join(tmpdir(), 'comonad-state-schema-'));
			const root = join(base, 'state');
			const marker = join(base, 'migrations.log');
			const children = [
				fork(__filename, [worker, root, marker], { execArgv: [] }),
				fork(__filename, [worker, root, marker], { execArgv: [] }),
			];
			try {
				const exits = await Promise.all(children.map((child) => once(child, 'exit')));
				for (const [code, signal] of exits) {
					assert.equal(signal, null);
					assert.equal(code, 0);
				}
				const runs = readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean);
				assert.equal(runs.length, 1, 'only one process runs the migration');
				assert.equal(readStateSchema(root)?.version, STATE_SCHEMA_VERSION);
				assert.equal(existsSync(join(root, STATE_SCHEMA_LOCK)), false, 'the lock is released');
			} finally {
				await Promise.all(children.map(crash));
				rmSync(base, { recursive: true, force: true });
			}
		});
	});
}
