// SPDX-License-Identifier: AGPL-3.0-only
import { basename, join, relative } from 'node:path';
import type { Context } from 'cordis';
import { sniffDocument } from '../lib/attachments';
import { MAX_IMAGE_BYTES, looksLikeImagePath, sniffImage } from '../lib/images';
import { executionFor } from '../lib/local-execution';
import { isDeniedRead } from '../lib/sandbox';
import { readable, walkFiles, writeText } from '../lib/tool-files';
import { objectSchema, type ToolSpec } from '../lib/types';
import { MAX_GREP_MAX_HITS } from '../services/settings';

/** Workspace file tools. Every path the model names goes through `guardPath`. */

const GREP_CONCURRENCY = 8;
const GREP_MAX_FILE_BYTES = 1_000_000;
const GREP_HEAD_BYTES = 8_192;
const TEXT_READ_CAP = 30_000;
const TEXT_READ_BYTES = 120_000;

/** A PDF page argument: absent, a valid range, or `null` when the text is not a range. */
function parsePages(value?: string): { start: number; end: number } | null | undefined {
	if (value === undefined || !value.trim()) {
		return undefined;
	}
	const match = /^(\d+)(?:-(\d+))?$/.exec(value.trim());
	if (!match) {
		return null;
	}
	const start = Number(match[1]);
	const end = match[2] ? Number(match[2]) : start;
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
		return null;
	}
	return { start, end };
}

function looksBinary(head: Buffer): boolean {
	return head.includes(0);
}

function grepLimit(requested: unknown, fallback: number): number {
	const value = typeof requested === 'number' ? requested : typeof requested === 'string' ? Number(requested) : fallback;
	if (!Number.isFinite(value)) {
		return fallback;
	}
	return Math.min(MAX_GREP_MAX_HITS, Math.max(1, Math.round(value)));
}

async function readLineWindow(reader: AsyncIterable<string>, startLine: number, lines: number): Promise<string> {
	const from = Math.max(1, startLine) - 1;
	const count = Math.max(1, lines);
	const slice: string[] = [];
	let index = 0;
	for await (const line of reader) {
		if (index++ < from) {
			continue;
		}
		if (slice.length >= count) {
			return `${slice.join('\n')}\n[...more lines]`;
		}
		slice.push(`${index}\t${line}`);
	}
	return slice.join('\n');
}

function specs(settings: { grepMaxHits: number }): ToolSpec[] {
	return [
		{
			name: 'list_dir',
			description: 'List files and directories. A relative path resolves against the workspace.',
			capability: 'ro',
			needsNetwork: false,
			needsWorkspace: true,
			parameters: objectSchema({ path: { type: 'string', description: 'Directory relative to the workspace root.' } }, ['path']),
			async execute(args, ctx) {
				const { path } = args as { path: string };
				const target = await readable(ctx, path);
				const workspace = await readable(ctx, '.');
				const entries = await executionFor(ctx).list(target);
				const lines = entries
					.filter((entry) => entry.name !== '.DS_Store')
					.filter((entry) => !isDeniedRead(workspace, join(target, entry.name), ctx.policy.denyReadPaths))
					.map((entry) => `${entry.isDirectory() ? 'dir ' : 'file'}\t${entry.name}`)
					.sort();
				return lines.join('\n') || '(empty)';
			},
		},
		{
			name: 'read_file',
			description:
				'Read a file. A relative path resolves against the workspace; the sandbox mode sets what is readable. Text is returned as UTF-8 (capped at 30,000 characters when read whole); PNG, JPEG, GIF and WebP images are attached to the model as image content; PDFs are read as page-marked text (install the PDF plugin), optionally with a page range. Optionally start at a line and limit the number of lines for text files.',
			capability: 'ro',
			needsNetwork: false,
			needsWorkspace: true,
			parameters: objectSchema(
				{
					path: { type: 'string' },
					startLine: { type: 'number', description: '1-based first line. Text files only.' },
					lines: { type: 'number', description: 'How many lines to read (defaults to 200). Text files only.' },
					pages: { type: 'string', description: 'PDF page range, e.g. "1-5". PDFs only.' },
				},
				['path'],
			),
			async execute(args, ctx) {
				const { path, startLine, lines, pages } = args as { path: string; startLine?: number; lines?: number; pages?: string };
				const target = await readable(ctx, path);
				const execution = executionFor(ctx);
				const info = await execution.lstat(target);
				const read = (limit?: number) => execution.read(target, { limit, signal: ctx.signal });
				const head = await read(1_024);
				if (sniffDocument(head)) {
					const range = parsePages(pages);
					if (range === null) {
						return `Error: "${pages}" is not a page range; use a page or a range such as 1-5.`;
					}
					if (!ctx.resolveReference) {
						return `Error: PDF support is not installed. Install "PDF documents" from Settings → Plugins → Install…`;
					}
					const resolved = await ctx.resolveReference(path, range ? { range: { ...range, unit: 'page' } } : undefined);
					const document = resolved?.attachments.find((part) => part.kind === 'document');
					if (document?.kind === 'document' && document.text) {
						return `Read PDF ${path}${document.pages ? ` (pages ${document.pages.start}-${document.pages.end}${document.pageCount ? ` of ${document.pageCount}` : ''})` : ''}:\n${document.text}`;
					}
					const problem = resolved?.errors?.[0]?.message;
					return `Error: ${problem ?? 'the PDF has no extractable text; scanned PDFs are not supported.'}`;
				}
				// Sniff just the header before attempting to load an image or stream a line window.
				const image = sniffImage(head) ?? (info.size > head.length ? sniffImage(await read(64 * 1024)) : undefined);
				const window = startLine !== undefined || lines !== undefined;
				if (image) {
					if (info.size > MAX_IMAGE_BYTES) {
						return `Error: image ${path} (${image.mime}, ${image.width}x${image.height}, ${info.size} bytes) is too large to attach (limit ${MAX_IMAGE_BYTES} bytes).`;
					}
					const data = await read();
					const note = window ? ' startLine/lines were ignored; they apply to text files.' : '';
					return {
						content: `Read image ${path} (${image.mime}, ${image.width}x${image.height}, ${data.byteLength} bytes).${note}`,
						images: [{ data, mime: image.mime, name: basename(path) }],
					};
				}
				if (looksLikeImagePath(path)) {
					return `Error: ${path} has an image extension but is not a valid PNG, JPEG, GIF or WebP image.`;
				}
				if (window) {
					return readLineWindow(execution.lines(target, ctx.signal), startLine ?? 1, lines ?? 200);
				}
				const text = (info.size <= head.length ? head : await read(Math.min(info.size, TEXT_READ_BYTES))).toString('utf8');
				if (text.length > TEXT_READ_CAP || info.size > TEXT_READ_BYTES) {
					return `${text.slice(0, TEXT_READ_CAP)}\n[...truncated, ${info.size > TEXT_READ_BYTES ? `${info.size} bytes` : `${text.length} chars`}]`;
				}
				return text;
			},
		},
		{
			name: 'grep_files',
			description:
				'Search files with a case-insensitive JavaScript regular expression. A relative path resolves against the workspace. Skips gitignored, binary and oversized files. Returns path:line:text matches.',
			capability: 'ro',
			needsNetwork: false,
			needsWorkspace: true,
			parameters: objectSchema(
				{
					pattern: { type: 'string', description: 'Case-insensitive JavaScript regular expression.' },
					path: { type: 'string', description: 'Directory or file to search. Defaults to the workspace root.' },
					max: { type: 'number', description: 'Maximum matches to return. Defaults to the grepMaxHits setting.' },
				},
				['pattern'],
			),
			async execute(args, ctx) {
				const { pattern, path = '.', max } = args as { pattern: string; path?: string; max?: number };
				const regex = new RegExp(pattern, 'i');
				const limit = grepLimit(max, settings.grepMaxHits);
				const root = await readable(ctx, path);
				const execution = executionFor(ctx);
				const info = await execution.lstat(root);
				const workspace = await readable(ctx, '.');
				const hits: string[] = [];
				const skipped: string[] = [];
				let truncated = false;
				const inflight = new Set<Promise<void>>();
				const search = async (file: string): Promise<void> => {
					if (hits.length >= limit) {
						truncated = true;
						return;
					}
					let size = 0;
					try {
						size = (await execution.lstat(file)).size;
					} catch {
						return;
					}
					if (size > GREP_MAX_FILE_BYTES) {
						skipped.push(`${relative(workspace, file)} (${size} bytes)`);
						return;
					}
					let head: Buffer;
					try {
						head = await execution.read(file, { limit: GREP_HEAD_BYTES, signal: ctx.signal });
					} catch {
						return;
					}
					if (looksBinary(head)) {
						skipped.push(`${relative(workspace, file)} (binary)`);
						return;
					}
					let text = '';
					try {
						text = size <= GREP_HEAD_BYTES ? head.toString('utf8') : (await execution.read(file, { limit: size, signal: ctx.signal })).toString('utf8');
					} catch {
						return;
					}
					const lines = text.split('\n');
					for (let index = 0; index < lines.length; index += 1) {
						if (hits.length >= limit) {
							truncated = true;
							return;
						}
						const line = lines[index]!;
						if (regex.test(line)) {
							hits.push(`${relative(workspace, file)}:${index + 1}:${line.trim().slice(0, 240)}`);
						}
					}
				};
				const enqueue = async (file: string): Promise<boolean> => {
					if (hits.length >= limit) {
						truncated = true;
						return false;
					}
					const task = search(file).finally(() => inflight.delete(task));
					inflight.add(task);
					if (inflight.size >= GREP_CONCURRENCY) {
						await Promise.race(inflight);
					}
					return hits.length < limit;
				};
				if (info.isDirectory()) {
					await walkFiles(ctx, workspace, root, enqueue);
				} else {
					await enqueue(root);
				}
				await Promise.all(inflight);
				ctx.signal.throwIfAborted();
				if (hits.length > limit) {
					hits.length = limit;
				}
				if (hits.length >= limit) {
					truncated = true;
				}
				const notes: string[] = [];
				if (truncated) {
					notes.push(`[...truncated at ${limit} hits]`);
				}
				if (skipped.length) {
					notes.push(`[...skipped ${skipped.length} file(s): ${skipped.slice(0, 8).join(', ')}${skipped.length > 8 ? ', …' : ''}]`);
				}
				const body = hits.join('\n') || '(no matches)';
				return notes.length ? `${body}\n${notes.join('\n')}` : body;
			},
		},
		{
			name: 'write_file',
			description: 'Create or replace a UTF-8 file. A relative path resolves against the workspace; the sandbox mode sets what is writable.',
			capability: 'rw',
			trackedWrite: true,
			needsNetwork: false,
			needsWorkspace: true,
			parameters: objectSchema({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
			async execute(args, ctx) {
				const { path, content } = args as { path: string; content: string };
				await writeText(ctx, path, content);
				return `wrote ${path} (${content.length} chars)`;
			},
		},
		{
			name: 'edit_text',
			description:
				'Replace the first occurrence of exact text in a file. If old appears more than once, only the first match is replaced — include enough surrounding context to make it unique. A relative path resolves against the workspace. Use read_file first to copy the text precisely.',
			capability: 'rw',
			trackedWrite: true,
			needsNetwork: false,
			needsWorkspace: true,
			parameters: objectSchema({ path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' } }, ['path', 'old', 'new']),
			async execute(args, ctx) {
				const { path, old, new: replacement } = args as { path: string; old: string; new: string };
				await writeText(ctx, path, (text) => {
					if (!text.includes(old)) {
						throw new Error(`the old text was not found in ${path}`);
					}
					return text.replace(old, () => replacement);
				});
				return `patched ${path}`;
			},
		},
	];
}

export function fsTools(ctx: Context): void {
	const current = () => ctx.settings.get();
	for (const spec of specs({
		get grepMaxHits() {
			return current().grepMaxHits;
		},
	})) {
		ctx.tools.register(spec);
	}
}
fsTools.inject = ['tools', 'settings'];
