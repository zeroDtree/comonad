// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { MODEL_DEFINITIONS, providerLabel } from '@comonad/model-host';
import type { AuthScheme, ProviderEntry } from '@comonad/model';

export interface LocalSettingsData {
	providers: Record<string, ProviderEntry>;
}

export interface LocalProviderDraft {
	id: string;
	provider?: string;
	wire?: string;
	base: string;
	model?: string;
	keyEnv?: string | string[] | null;
	keySource?: 'keychain' | 'env';
	chatPath?: string;
	modelsPath?: string;
	auth?: AuthScheme;
	headers?: Record<string, string>;
	options?: Record<string, unknown>;
	retry?: Record<string, unknown>;
	timeouts?: ProviderEntry['timeouts'];
	fallback?: string[];
	models?: Record<string, unknown>;
	modelRules?: { prefix?: string; skip?: string };
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]*$/;
const DEFINITIONS = new Map(MODEL_DEFINITIONS.map((definition) => [definition.id, definition]));
const WIRES = new Set(MODEL_DEFINITIONS.flatMap((definition) => Object.keys(definition.wires)));

export interface ProviderValidation {
	entry?: ProviderEntry;
	errors: string[];
}

export class LocalSettingsConflict extends Error {
	constructor() {
		super('This provider changed on disk. Reload before editing it again.');
	}
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringMap(value: unknown): Record<string, string> | undefined {
	const source = object(value);
	if (!source) {
		return undefined;
	}
	return Object.values(source).every(row => typeof row === 'string')
		? source as Record<string, string> : undefined;
}

function sanitizeProvider(id: string, raw: unknown): ProviderEntry | undefined {
	const value = object(raw);
	if (!value || typeof value.base !== 'string' || !value.base.trim()) {
		return undefined;
	}
	const entry: ProviderEntry = { id, base: value.base.trim() };
	if (typeof value.provider === 'string') {
		entry.provider = value.provider;
	}
	if (typeof value.wire === 'string') {
		entry.wire = value.wire;
	}
	if (typeof value.model === 'string') {
		entry.model = value.model;
	}
	if (typeof value.keyEnv === 'string' || Array.isArray(value.keyEnv)) {
		entry.keyEnv = value.keyEnv as string | string[];
	} else if (value.keyEnv === null) {
		entry.keyEnv = null;
	}
	if (value.keySource === 'keychain' || value.keySource === 'env') {
		entry.keySource = value.keySource;
	}
	for (const field of ['chatPath', 'modelsPath'] as const) {
		if (typeof value[field] === 'string') {
			entry[field] = value[field] as string;
		}
	}
	for (const field of ['auth', 'headers', 'options', 'retry', 'timeouts', 'models', 'modelRules', 'fallback'] as const) {
		if (value[field] !== undefined) {
			(entry as unknown as Record<string, unknown>)[field] = value[field];
		}
	}
	return entry;
}

export class LocalModelSettings {
	readonly path: string;
	private entriesValue: ProviderEntry[] = [];
	private rawValue: Record<string, ProviderEntry> = {};
	/** A hash of the last loaded provider set; the watcher and a save collapse into one notify. */
	private revisionValue = '';
	private pending: Promise<void> = Promise.resolve();
	private unreadable = false;

	constructor(path = join(process.env.COMONAD_HOME?.trim() || homedir(), '.comonad-local', 'settings.json')) {
		this.path = path;
	}

	private async document(): Promise<Record<string, unknown>> {
		let source: string;
		try {
			source = await readFile(this.path, 'utf8');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				return {};
			}
			throw error;
		}
		try {
			const doc = object(JSON.parse(source));
			if (doc && (doc.providers === undefined || object(doc.providers))) {
				return doc;
			}
		} catch {
			// Do not include a JSON parser's raw settings excerpt in diagnostics.
		}
		throw new Error('Invalid local model settings. Repair the settings file before saving.');
	}

	private serialize<T>(work: () => Promise<T>): Promise<T> {
		const result = this.pending.then(work);
		this.pending = result.then(() => {}, () => {});
		return result;
	}

	load(): Promise<boolean> {
		return this.serialize(async () => {
			// Keep activation and watcher reloads available while a user repairs the file.
			const doc = await this.document().catch(() => undefined);
			this.unreadable = !doc;
			return this.apply(object(doc?.providers) ?? {});
		});
	}

	get loadFailed(): boolean {
		return this.unreadable;
	}

	private apply(raw: Record<string, unknown>): boolean {
		const entries: ProviderEntry[] = [];
		const clean: Record<string, ProviderEntry> = {};
		for (const [rawId, value] of Object.entries(raw)) {
			const id = rawId.trim().toLowerCase();
			if (!PROVIDER_ID.test(id)) {
				continue;
			}
			const entry = sanitizeProvider(id, value);
			if (entry) {
				entries.push(entry);
				clean[id] = entry;
			}
		}
		this.entriesValue = entries;
		this.rawValue = clean;
		const next = createHash('sha1').update(JSON.stringify(clean)).digest('hex').slice(0, 12);
		const changed = next !== this.revisionValue;
		this.revisionValue = next;
		return changed;
	}

	/** The content hash the remote side logs and uses to ignore a duplicate notification. */
	revision(): string {
		return this.revisionValue;
	}

	entries(): ProviderEntry[] {
		return this.entriesValue;
	}

	raw(): Record<string, ProviderEntry> {
		return { ...this.rawValue };
	}

	provider(id: string): ProviderEntry | undefined {
		return Object.hasOwn(this.rawValue, id) ? this.rawValue[id] : undefined;
	}

	/** Re-read immediately before a native key operation, including after an open prompt. */
	assertEndpoint(entry: ProviderEntry): Promise<void> {
		return this.serialize(async () => {
			const providers = object((await this.document()).providers) ?? {};
			const matches = Object.keys(providers).filter(key => key.trim().toLowerCase() === entry.id);
			if (matches.length !== 1 || sanitizeProvider(entry.id, providers[matches[0]])?.base !== entry.base) {
				throw new LocalSettingsConflict();
			}
		});
	}

	async save(providers: Record<string, ProviderEntry>): Promise<void> {
		const clean: Record<string, ProviderEntry> = {};
		for (const [rawId, value] of Object.entries(providers)) {
			const id = rawId.trim().toLowerCase();
			const entry = sanitizeProvider(id, value);
			if (entry) {
				clean[id] = entry;
			}
		}
		await this.write(() => clean);
	}

	/** For panel edits, null requires a new row and a snapshot requires an unchanged row. */
	async saveOne(entry: ProviderEntry, expected?: ProviderEntry | null): Promise<void> {
		const validation = this.validate({ ...entry, id: entry.id });
		if (!validation.entry) {
			throw new Error(validation.errors.join('; '));
		}
		await this.replaceRow(validation.entry.id, validation.entry, expected);
	}

	delete(id: string, expected?: ProviderEntry): Promise<void> {
		return this.replaceRow(id.trim().toLowerCase(), undefined, expected);
	}

	private replaceRow(id: string, entry?: ProviderEntry, expected?: ProviderEntry | null): Promise<void> {
		return this.write(providers => {
			const matches = Object.keys(providers).filter(key => key.trim().toLowerCase() === id);
			const previous = matches.length ? object(providers[matches[0]]) : undefined;
			const current = sanitizeProvider(id, previous);
			if (expected !== undefined) {
				if (expected === null ? matches.length > 0 : matches.length !== 1 || !isDeepStrictEqual(current, expected)) {
					throw new LocalSettingsConflict();
				}
			}
			for (const key of matches) {
				delete providers[key];
			}
			if (entry) {
				// Keep future/hand-written fields that this editor does not own.
				const extra = { ...previous };
				for (const key of Object.keys(current ?? {})) {
					delete extra[key];
				}
				delete extra.origin;
				providers[id] = { ...extra, ...entry };
			}
			return providers;
		});
	}

	validate(raw: unknown): ProviderValidation {
		const value = object(raw);
		const errors: string[] = [];
		if (!value) {
			return { errors: ['provider must be an object'] };
		}
		const id = typeof value.id === 'string' ? value.id.trim().toLowerCase() : '';
		if (!PROVIDER_ID.test(id) || id.length > 64) {
			errors.push('id must be lowercase letters, digits, dot, underscore or dash (max 64)');
		}
		const base = typeof value.base === 'string' ? value.base.trim() : '';
		let url: URL | undefined;
		try {
			url = new URL(base);
			if (url.protocol !== 'http:' && url.protocol !== 'https:') {
				errors.push('base must be an http(s) URL');
			}
			if (url.username || url.password) {
				errors.push('base must not contain credentials');
			}
		} catch {
			errors.push('base must be a valid URL');
		}
		const definitionId = typeof value.provider === 'string' ? value.provider : id;
		const definition = DEFINITIONS.get(definitionId);
		if (!definition) {
			errors.push('provider definition is unknown');
		}
		if (typeof value.wire === 'string' && value.wire && !WIRES.has(value.wire)) {
			errors.push('wire protocol is unknown');
		} else if (typeof value.wire === 'string' && value.wire && definition && !definition.wires[value.wire]) {
			errors.push('wire protocol is unavailable for this provider');
		}
		let keyEnv: string | string[] | null | undefined;
		if (value.keyEnv === null || value.keyEnv === undefined) {
			keyEnv = value.keyEnv as null | undefined;
		} else if (typeof value.keyEnv === 'string') {
			const names = value.keyEnv.split(',').map(name => name.trim()).filter(Boolean);
			keyEnv = names.length > 1 ? names : names[0] || null;
		} else if (Array.isArray(value.keyEnv) && value.keyEnv.every((name) => typeof name === 'string')) {
			const names = value.keyEnv.map((name) => name.trim()).filter(Boolean);
			keyEnv = names;
		} else {
			errors.push('keyEnv must be a string, an array of strings, or null');
		}
		if (keyEnv && (Array.isArray(keyEnv) ? keyEnv : [keyEnv]).some(name => /[\s=,\0]/.test(name))) {
			errors.push('keyEnv accepts variable names only. Separate names with commas.');
		}
		if (value.keySource !== undefined && value.keySource !== 'keychain' && value.keySource !== 'env') {
			errors.push('keySource must be keychain or env');
		}
		for (const field of ['chatPath', 'modelsPath', 'model'] as const) {
			if (value[field] !== undefined && typeof value[field] !== 'string') {
				errors.push(`${field} must be a string`);
			}
		}
		const headers = value.headers === undefined ? undefined : stringMap(value.headers);
		if (value.headers !== undefined && !headers) {
			errors.push('headers must be an object of string values');
		}
		const jsonFields = ['options', 'retry', 'timeouts', 'models'] as const;
		for (const field of jsonFields) {
			if (value[field] !== undefined && !object(value[field])) {
				errors.push(`${field} must be an object`);
			}
		}
		const timeouts = object(value.timeouts);
		for (const field of ['connectMs', 'idleMs', 'progressMs']) {
			const ms = timeouts?.[field];
			if (ms !== undefined && (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0)) {
				errors.push(`timeouts.${field} must be a non-negative number in milliseconds`);
			}
		}
		const fallback = Array.isArray(value.fallback)
			? value.fallback.filter((item): item is string => typeof item === 'string').map((item) => item.replace(/^local\//, ''))
			: undefined;
		if (value.fallback !== undefined && (!Array.isArray(value.fallback) || fallback?.length !== value.fallback.length)) {
			errors.push('fallback must be an array of provider ids');
		}
		const modelRules = object(value.modelRules);
		if (value.modelRules !== undefined && !modelRules) {
			errors.push('modelRules must be an object');
		}
		if (modelRules?.prefix !== undefined && typeof modelRules.prefix !== 'string') {
			errors.push('modelRules.prefix must be a string');
		}
		if (modelRules?.skip !== undefined) {
			if (typeof modelRules.skip !== 'string') {
				errors.push('modelRules.skip must be a string');
			} else {
				try {
					new RegExp(modelRules.skip);
				} catch {
					errors.push('modelRules.skip is not a valid regular expression');
				}
			}
		}
		const auth = object(value.auth);
		if (value.auth !== undefined) {
			if (!auth || (auth.kind !== 'bearer' && auth.kind !== 'header' && auth.kind !== 'query')) {
				errors.push('auth must be a valid auth scheme');
			} else if ((auth.kind === 'header' || auth.kind === 'query') && typeof auth.name !== 'string') {
				errors.push('auth.name is required for header/query auth');
			}
		}
		if (errors.length) {
			return { errors };
		}
		const entry: ProviderEntry = {
			id,
			base,
			...(typeof value.provider === 'string' ? { provider: value.provider } : {}),
			...(typeof value.wire === 'string' && value.wire ? { wire: value.wire } : {}),
			...(typeof value.model === 'string' && value.model ? { model: value.model } : {}),
			...(keyEnv !== undefined ? { keyEnv } : {}),
			...(value.keySource === 'keychain' || value.keySource === 'env' ? { keySource: value.keySource } : {}),
			...(typeof value.chatPath === 'string' && value.chatPath ? { chatPath: value.chatPath } : {}),
			...(typeof value.modelsPath === 'string' && value.modelsPath ? { modelsPath: value.modelsPath } : {}),
			...(headers ? { headers } : {}),
			...(object(value.options) ? { options: value.options as never } : {}),
			...(object(value.retry) ? { retry: value.retry as never } : {}),
			...(object(value.timeouts) ? { timeouts: value.timeouts as ProviderEntry['timeouts'] } : {}),
			...(fallback ? { fallback } : {}),
			...(object(value.models) ? { models: value.models as never } : {}),
			...(modelRules ? { modelRules: modelRules as ProviderEntry['modelRules'] } : {}),
			...(auth ? { auth: auth as never } : {}),
		};
		return { entry, errors: [] };
	}

	private write(update: (providers: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
		return this.serialize(async () => {
			// Merge only the requested row into the latest document, including hand edits
			// made since the panel opened. Leave an unreadable document untouched.
			const doc = await this.document();
			const providers = update(object(doc.providers) ?? {});
			const content = JSON.stringify({ ...doc, providers }, null, 2) + '\n';
			await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
			const temp = `${this.path}.${randomUUID()}.tmp`;
			const file = await open(temp, 'wx', 0o600);
			try {
				try {
					await file.writeFile(content);
					await file.sync();
				} finally {
					await file.close();
				}
				await rename(temp, this.path);
			} finally {
				await rm(temp, { force: true });
			}
			this.unreadable = false;
			this.apply(providers);
		});
	}
}

export function providerPreset(id: string): { definitionId: string; label: string } {
	const definition = DEFINITIONS.get(id);
	return { definitionId: definition?.id ?? id, label: providerLabel(definition?.id ?? id) };
}
