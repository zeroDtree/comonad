// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

suite('Chat message deletion', () => {

	test('the title bar and prompt offer one selection mode', () => {
		const root = join(__dirname, '..', '..');
		const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
			contributes: {
				commands: { command: string; icon?: string }[];
				menus: Record<string, { command: string; when?: string }[]>;
			};
		};
		const command = manifest.contributes.commands.find((entry) => entry.command === 'comonad.selectMessages');
		assert.ok(command, 'the command is contributed');
		assert.match(String(command.icon), /^\$\(trash\)$/);
		for (const menu of ['view/title', 'editor/title']) {
			assert.ok(
				manifest.contributes.menus[menu].some((entry) => entry.command === 'comonad.selectMessages' && String(entry.when).includes('comonad.chat')),
				`${menu} exposes the command on the chat`,
			);
		}

		const panel = readFileSync(join(root, 'src/ui/chat-panel.ts'), 'utf8');
		assert.match(panel, /case 'deleteMessages'/);
		assert.match(panel, /ctx\.sessions\.deleteFrom\(/);
		assert.match(panel, /ctx\.agent\.isRunning\(/);
		assert.match(panel, /showWarningMessage\(/);
		assert.match(panel, /delete-cancelled/);
		assert.match(panel, /delete-done/);
		assert.match(panel, /comonad\.selectMessages/);
		assert.match(panel, /id="delete-bar"/);

		const guest = readFileSync(join(root, 'src/webview/chat.ts'), 'utf8');
		assert.match(guest, /let deleteMode/);
		assert.match(guest, /function startDeleteMode/);
		assert.match(guest, /function applyDeleteSelection/);
		assert.match(guest, /delete-confirm/);
		assert.match(guest, /type: 'deleteMessages'/);
		assert.match(guest, /turn-pick/);
		const css = readFileSync(join(root, 'resources/chat.css'), 'utf8');
		assert.match(css, /#delete-bar/);
		assert.match(css, /#messages\.selecting/);
		assert.match(css, /\.turn-pick/);
		assert.match(css, /\.turn\.selected/);
	});
});
