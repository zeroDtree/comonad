// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldableStep, popupBounds, toolOutcome } from '@comonad/ui-chat/webview/chat-layout';

test('More, model and policy menus leave safe edges in a narrow sidebar', () => {
	for (const width of [280, 300, 320, 360, 420, 560, 800]) {
		for (const height of [320, 520, 640]) {
			for (const top of [12, 110, height - 54]) {
				const trigger = { top, bottom: top + 24, left: width - 110 };
				const menu = { width: 240, height: 260 };
				const bounds = popupBounds({ width, height }, trigger, menu);
				assert.ok(bounds.left >= 8 && bounds.left + menu.width <= width - 8);
				assert.ok(bounds.top >= 8 && bounds.top + bounds.height <= height - 8);
				assert.ok(bounds.top >= trigger.bottom + 6 || bounds.top + bounds.height <= trigger.top - 6);
				assert.ok(bounds.height >= 90);
			}
		}
	}
});

test('a successful process folds without hiding outcomes that need attention', () => {
	assert.ok(foldableStep({ kind: 'thought' }));
	const call = { kind: 'tool', name: 'read_file', status: 'ok', result: 'one line' };
	assert.ok(foldableStep(call));
	assert.ok(foldableStep({ ...call, result: '' }));
	assert.ok(!foldableStep({ kind: 'text' }));
	assert.ok(!foldableStep({ ...call, plan: {} }));
	assert.ok(!foldableStep({ ...call, name: 'delegate' }));
	assert.ok(!foldableStep({ ...call, subagentId: 'child' }));
	for (const [result, status] of [
		[undefined, 'running'], ['Error: file missing', 'error'],
		['Rejected: policy', 'denied'], ['Stopped by the user.', 'stopped'],
	]) {
		assert.equal(toolOutcome({ ...call, result }), status);
		assert.ok(!foldableStep({ ...call, result }));
	}
});
