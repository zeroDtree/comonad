// SPDX-License-Identifier: AGPL-3.0-only

function escapeAttribute(text: string): string {
	return text
		.replaceAll('&', '&amp;')
		.replaceAll('"', '&quot;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll("'", '&#39;');
}

export interface FileReviewDocumentOptions {
	nonce: string;
	cspSource: string;
	cspExtra?: string;
	style: string;
	assetStyles?: readonly string[];
	script: string;
	assetScripts?: readonly string[];
}

export function fileReviewDocument(options: FileReviewDocumentOptions): string {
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
<header id="fr-top">
	<span id="fr-path"></span>
	<span id="fr-badges"></span>
	<span class="fr-spacer"></span>
	<span id="fr-actions">
		<button id="fr-next" type="button" title="Jump to the next change (F8)" aria-keyshortcuts="F8" disabled>Next Change</button>
		<button id="fr-auto" type="button" aria-pressed="true" title="Jump to the next change after Keep or Undo">Auto Jump</button>
		<button id="fr-open" type="button">Open in Editor</button>
		<button id="fr-diff" type="button">Open Diff</button>
		<button id="fr-undo" type="button">Undo File</button>
		<button id="fr-keep" type="button">Keep File</button>
	</span>
</header>
<main id="fr-main">
	<div id="fr-empty" hidden></div>
	<div id="fr-editor"></div>
</main>
<div id="fr-notice" role="status" aria-live="polite" hidden></div>
${assetScripts}
<script nonce="${nonce}" src="${escapeAttribute(options.script)}"></script>
</body>
</html>`;
}
