// SPDX-License-Identifier: AGPL-3.0-only

function escapeAttribute(text: string): string {
	return text
		.replaceAll('&', '&amp;')
		.replaceAll('"', '&quot;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll("'", '&#39;');
}

export interface ReviewDocumentOptions {
	nonce: string;
	cspSource: string;
	cspExtra?: string;
	style: string;
	assetStyles?: readonly string[];
	script: string;
	assetScripts?: readonly string[];
}

export function reviewDocument(options: ReviewDocumentOptions): string {
	const nonce = options.nonce;
	const assetStyles = (options.assetStyles ?? [])
		.map((src) => `<link rel="stylesheet" href="${escapeAttribute(src)}" />`).join('\n');
	const assetScripts = (options.assetScripts ?? [])
		.map((src) => `<script nonce="${nonce}" src="${escapeAttribute(src)}"></script>`).join('\n');
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${options.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${options.cspSource} data:; font-src ${options.cspSource};${options.cspExtra ? ' ' + options.cspExtra : ''}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
${assetStyles}
<link rel="stylesheet" href="${escapeAttribute(options.style)}" />
</head>
<body>
<header id="rv-top">
	<div id="rv-summary"></div>
	<div id="rv-actions">
		<button id="rv-files-toggle" type="button" class="rv-ghost" aria-pressed="true" title="Show or hide the file list">Files</button>
		<button id="rv-wrap" type="button" class="rv-ghost" aria-pressed="false" title="Wrap long lines">Wrap</button>
		<button id="rv-undo-all" type="button" class="rv-ghost">Undo All</button>
		<button id="rv-keep-all" type="button" class="rv-primary">Keep All</button>
	</div>
</header>
<div id="rv-body">
	<nav id="rv-files" aria-label="Pending files">
		<div id="rv-files-head">
			<span id="rv-files-title">Files</span>
			<span id="rv-files-count"></span>
		</div>
		<div id="rv-file-list"></div>
		<div id="rv-note"></div>
	</nav>
	<main id="rv-main">
		<div id="rv-file-head" hidden>
			<button id="rv-prev" type="button" class="rv-ghost" title="Previous file">‹</button>
			<button id="rv-next" type="button" class="rv-ghost" title="Next file">›</button>
			<button id="rv-path" type="button" class="rv-link"></button>
			<span id="rv-badges"></span>
			<span class="rv-spacer"></span>
			<button id="rv-open-diff" type="button" class="rv-ghost" hidden>Open Diff</button>
			<button id="rv-undo-file" type="button" class="rv-ghost">Undo File</button>
			<button id="rv-keep-file" type="button" class="rv-primary">Keep File</button>
		</div>
		<div id="rv-empty" hidden></div>
		<div id="rv-hunks"></div>
	</main>
</div>
<div id="rv-notice" role="status" aria-live="polite" hidden></div>
${assetScripts}
<script nonce="${nonce}" src="${escapeAttribute(options.script)}"></script>
</body>
</html>`;
}
