// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { rightmostEditorColumn } from '../ui/chat-panel';

suite('Plan paths', () => {

	test('the plan card is wired to preview and build on both sides', () => {
		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'chat.ts'), 'utf8');
		assert.match(guest, /plan-card/);
		assert.match(guest, /plan-build/);
		assert.match(guest, /plan-trigger/);
		assert.match(guest, /button\[data-plan-pick\]/);
		assert.match(guest, /button\[data-plan\]/);
		// The action is read from the button once: comparing the derived type to 'build' is always false.
		assert.ok(!guest.includes("type === 'build'"), 'the payload branches on the button, not the derived type');
		assert.match(guest, /const build = plan\.dataset\.planAction === 'build'/);
		assert.match(guest, /type: build \? 'buildPlan' : 'previewPlan'/);
		assert.match(guest, /model: planBuildModel\(choice\)/);
		assert.match(guest, /mode: planBuildMode\(choice\)/);
		assert.match(guest, /function planBuildMode\(/);
		assert.match(guest, /function planBuildModel\(/);
		assert.match(guest, /Plan updated/);
		assert.match(guest, /edit_plan: 'Edit plan'/);
		assert.match(guest, /edit_plan: 'pencil'/);
		assert.ok(!guest.includes('model: (state && typeof state.model'), 'a card stores only explicit picks');
		assert.ok(!guest.includes("mode: state && (state.mode === 'sw'"), 'a card does not freeze the session mode');
		assert.ok(!guest.includes('.dataset.buildMode'), 'the write-only card defaults are gone');
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /case 'previewPlan'/);
		assert.match(panel, /case 'buildPlan'/);
		assert.match(panel, /const MARKDOWN_PREVIEW_VIEW_TYPE = 'vscode\.markdown\.preview\.editor'/);
		assert.match(panel, /executeCommand\('vscode\.openWith', uri, MARKDOWN_PREVIEW_VIEW_TYPE/);
		assert.match(panel, /rightmostEditorColumn\(vscode\.window\.tabGroups\.all\.map/);
		assert.match(panel, /preserveFocus: quiet/);
		assert.match(panel, /isMarkdownPlanName\(target\.name\)/);
		assert.match(panel, /executeCommand\('markdown\.showPreview', uri\)/);
		assert.ok(!panel.includes('markdown.showPreviewToSide'), 'a preview joins an existing column instead of splitting one off');
		assert.ok(!panel.includes("mode === undefined ? 'sw'"), 'a missing mode is refused, never narrowed');
		assert.match(panel, /const buildMode = asBuildMode\(mode\)/);
		assert.match(panel, /buildPlanPrompt\(target\.relative, content, buildMode\)/);
		assert.match(panel, /isPlanWriterTool/);
		assert.match(panel, /ctx\.model\.keyReady\(modelPick\)/);
		assert.match(panel, /ctx\.sessions\.updateSettings\(session, \{[\s\S]*?modelPick \? \{ model: modelPick \}[\s\S]*?mode: buildMode/);
		const css = readFileSync(join(__dirname, '..', '..', 'resources', 'chat.css'), 'utf8');
		assert.match(css, /\.plan-card/);
		assert.match(css, /\.plan-menu\s*\{[\s\S]*?position:\s*fixed/);
	});

	test('a plan preview joins the rightmost editor column', () => {
		assert.strictEqual(rightmostEditorColumn([]), vscode.ViewColumn.Active, 'no group to join: the active one');
		assert.strictEqual(rightmostEditorColumn([vscode.ViewColumn.One]), vscode.ViewColumn.One);
		assert.strictEqual(
			rightmostEditorColumn([vscode.ViewColumn.Three, vscode.ViewColumn.One, vscode.ViewColumn.Two]),
			vscode.ViewColumn.Three,
		);
	});
});
