// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from './atomic-file';

/** The schema version this build of the harness knows how to read and write. */
export const STATE_SCHEMA_VERSION = 1;
export const STATE_SCHEMA_FILE = '.schema.json';
export const STATE_SCHEMA_LOCK = '.schema.lock';

const LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 20;
const LOCK_STALE_MS = 60_000;

export class StateSchemaError extends Error {}

export interface StateSchema {
	version: number;
	updatedAt: number;
}

export interface StateMigration {
	/** The additive schema version produced by this step. Steps run once, in ascending order. */
	version: number;
	run(root: string): void;
}

function schemaPath(root: string): string {
	return join(root, STATE_SCHEMA_FILE);
}

function lockPath(root: string): string {
	return join(root, STATE_SCHEMA_LOCK);
}

function validateKnownVersion(knownVersion: number): void {
	if (!Number.isSafeInteger(knownVersion) || knownVersion < 0) {
		throw new StateSchemaError(`invalid known state schema version ${String(knownVersion)}`);
	}
}

function parseStateSchema(file: string, text: string): StateSchema {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new StateSchemaError(`invalid state schema at ${file}: ${(error as Error).message}`);
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new StateSchemaError(`invalid state schema at ${file}: expected a JSON object`);
	}
	const { version, updatedAt } = parsed as Record<string, unknown>;
	if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
		throw new StateSchemaError(`invalid state schema version at ${file}: ${String(version)}`);
	}
	if (updatedAt !== undefined && (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0)) {
		throw new StateSchemaError(`invalid state schema updatedAt at ${file}`);
	}
	return { version, updatedAt: typeof updatedAt === 'number' ? updatedAt : 0 };
}

/**
 * Read the recorded schema version without creating or changing anything: a missing root or
 * version file is simply unversioned state. Malformed files fail closed with StateSchemaError.
 */
export function readStateSchema(root: string): StateSchema | undefined {
	const file = schemaPath(root);
	let text: string;
	try {
		text = readFileSync(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
	if (text.charCodeAt(0) === 0xfeff) {
		text = text.slice(1);
	}
	return parseStateSchema(file, text);
}

/**
 * Read-only guard for every write path. A state version at or below `knownVersion` is compatible;
 * a newer version is refused with StateSchemaError naming it, and nothing on disk is touched.
 */
export function assertStateSchema(root: string, knownVersion = STATE_SCHEMA_VERSION): StateSchema | undefined {
	validateKnownVersion(knownVersion);
	const schema = readStateSchema(root);
	if (schema && schema.version > knownVersion) {
		throw new StateSchemaError(
			`state schema version ${schema.version} is newer than known version ${knownVersion} at ${schemaPath(root)}; refusing to write`,
		);
	}
	return schema;
}

function writeStateSchema(root: string, version: number): StateSchema {
	const schema: StateSchema = { version, updatedAt: Date.now() };
	writePrivateFile(schemaPath(root), `${JSON.stringify(schema, null, 2)}\n`);
	return schema;
}

/**
 * Write-path guard. An existing compatible version is returned untouched; a fresh state records
 * the current version under the migration lock so two first writers cannot race the file.
 */
export function ensureStateSchema(root: string, knownVersion = STATE_SCHEMA_VERSION): StateSchema {
	const existing = assertStateSchema(root, knownVersion);
	if (existing) {
		return existing;
	}
	return withSchemaLock(root, () => {
		const raced = assertStateSchema(root, knownVersion);
		if (raced) {
			return raced;
		}
		mkdirSync(root, { recursive: true, mode: 0o700 });
		return writeStateSchema(root, knownVersion);
	});
}

function validateMigrations(migrations: readonly StateMigration[], knownVersion: number): void {
	let previous = 0;
	for (const migration of migrations) {
		if (!Number.isSafeInteger(migration.version) || migration.version < 1) {
			throw new StateSchemaError(`invalid state migration version ${String(migration.version)}`);
		}
		if (migration.version > knownVersion) {
			throw new StateSchemaError(`state migration version ${migration.version} is newer than known version ${knownVersion}`);
		}
		if (migration.version <= previous) {
			throw new StateSchemaError(`state migrations must be ordered by ascending version (${migration.version} after ${previous})`);
		}
		previous = migration.version;
	}
}

/**
 * Serialize additive migrations with the migration lock. The version is checked again after the
 * lock is held, so a competing process that already completed the same upgrade runs nothing and
 * the recorded version is written once at the end. A newer recorded version is refused before the
 * lock file or directory is created, leaving nothing destructive behind.
 */
export function migrateStateSchema(
	root: string,
	migrations: readonly StateMigration[] = [],
	knownVersion = STATE_SCHEMA_VERSION,
): StateSchema {
	const initial = assertStateSchema(root, knownVersion);
	validateMigrations(migrations, knownVersion);
	if (initial?.version === knownVersion) {
		return initial;
	}
	return withSchemaLock(root, () => {
		const current = assertStateSchema(root, knownVersion);
		if (current?.version === knownVersion) {
			// Another process finished the same upgrade while this one waited for the lock.
			return current;
		}
		const from = current?.version ?? 0;
		for (const migration of migrations) {
			if (migration.version > from && migration.version <= knownVersion) {
				migration.run(root);
			}
		}
		mkdirSync(root, { recursive: true, mode: 0o700 });
		return writeStateSchema(root, knownVersion);
	});
}

function sleep(milliseconds: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function staleLock(file: string): boolean {
	try {
		const stat = statSync(file);
		let pid: number | undefined;
		try {
			const parsed = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown };
			if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
				pid = parsed.pid;
			}
		} catch {
			// A partially written lock has no owner yet; its age decides.
		}
		if (pid !== undefined) {
			try {
				process.kill(pid, 0);
				return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
					unlinkSync(file);
					return true;
				}
				return false;
			}
		}
		if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
			unlinkSync(file);
			return true;
		}
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT';
	}
}

function withSchemaLock<T>(root: string, action: () => T): T {
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const file = lockPath(root);
	const token = randomUUID();
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			writeFileSync(file, JSON.stringify({ token, pid: process.pid, at: Date.now() }), { flag: 'wx', mode: 0o600 });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
				throw error;
			}
			if (staleLock(file)) {
				continue;
			}
			if (Date.now() >= deadline) {
				throw new StateSchemaError(`state migration lock ${file} is held by another process`);
			}
			sleep(LOCK_RETRY_MS);
		}
	}
	try {
		return action();
	} finally {
		try {
			const held = JSON.parse(readFileSync(file, 'utf8')) as { token?: unknown };
			if (held?.token === token) {
				unlinkSync(file);
			}
		} catch {
			// Never remove a lock this process cannot prove it owns.
		}
	}
}
