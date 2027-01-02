// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';

export interface UiPromptButton {
	readonly id: string;
	readonly label: string;
	readonly kind?: 'primary' | 'danger' | 'secondary';
}

export interface UiQuickPickItem {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	readonly detail?: string;
	readonly picked?: boolean;
	readonly kind?: 'separator' | 'item';
}

export type UiPromptRequest =
	| {
		readonly id: string;
		readonly kind: 'confirm';
		readonly title: string;
		readonly message: string;
		readonly detail?: string;
		readonly modal?: boolean;
		readonly buttons: readonly UiPromptButton[];
	}
	| {
		readonly id: string;
		readonly kind: 'input';
		readonly title?: string;
		readonly prompt?: string;
		readonly value?: string;
		readonly placeholder?: string;
		readonly password?: boolean;
		readonly validateHint?: string;
	}
	| {
		readonly id: string;
		readonly kind: 'quickpick';
		readonly title?: string;
		readonly placeholder?: string;
		readonly items: readonly UiQuickPickItem[];
		readonly canPickMany?: boolean;
	};

export type UiPromptResponse =
	| { readonly cancelled: true }
	| { readonly cancelled: false; readonly value?: string; readonly selected?: string[]; readonly button?: string };

interface PendingEntry {
	readonly request: UiPromptRequest;
	readonly resolve: (value: UiPromptResponse) => void;
}

/**
 * Coordinates interactive VS-Code-equivalent dialogs (confirm, input/password, quickpick)
 * between the Node backend host adapters and the connected Desktop/Web React shell.
 */
export class WebUiPrompt {
	private readonly pending = new Map<string, PendingEntry>();
	private activeClientCount = 0;

	constructor(
		private readonly publish: (type: string, payload?: Record<string, unknown>) => void,
		private readonly fallbackInteractive: () => boolean = () => false,
	) {}

	setClientCount(count: number): void {
		this.activeClientCount = count;
	}

	hasClient(): boolean {
		return this.activeClientCount > 0 || this.fallbackInteractive();
	}

	listPending(): UiPromptRequest[] {
		return [...this.pending.values()].map(entry => entry.request);
	}

	respond(id: string, response: UiPromptResponse): boolean {
		const entry = this.pending.get(id);
		if (!entry) {
			return false;
		}
		this.pending.delete(id);
		this.publish('ui.prompt.closed', { id });
		entry.resolve(response);
		return true;
	}

	cancelAll(): void {
		for (const [id, entry] of this.pending.entries()) {
			this.pending.delete(id);
			this.publish('ui.prompt.closed', { id });
			entry.resolve({ cancelled: true });
		}
	}

	private ask(request: UiPromptRequest): Promise<UiPromptResponse> {
		this.pending.set(request.id, {
			request,
			resolve: () => {},
		});
		return new Promise<UiPromptResponse>((resolve) => {
			this.pending.set(request.id, { request, resolve });
			this.publish('ui.prompt', { prompt: request });
		});
	}

	async confirm(options: {
		title?: string;
		message: string;
		detail?: string;
		modal?: boolean;
		buttons: readonly UiPromptButton[];
	}): Promise<string | undefined> {
		const res = await this.ask({
			id: `p-${randomUUID()}`,
			kind: 'confirm',
			title: options.title ?? 'Comonad',
			message: options.message,
			detail: options.detail,
			modal: options.modal ?? true,
			buttons: options.buttons,
		});
		return res.cancelled ? undefined : res.button;
	}

	async input(options: {
		title?: string;
		prompt?: string;
		value?: string;
		placeholder?: string;
		password?: boolean;
		validateHint?: string;
	}): Promise<string | undefined> {
		const res = await this.ask({
			id: `p-${randomUUID()}`,
			kind: 'input',
			title: options.title,
			prompt: options.prompt,
			value: options.value,
			placeholder: options.placeholder,
			password: options.password,
			validateHint: options.validateHint,
		});
		return res.cancelled ? undefined : res.value;
	}

	async quickPick(options: {
		title?: string;
		placeholder?: string;
		items: readonly UiQuickPickItem[];
		canPickMany?: boolean;
	}): Promise<string[] | undefined> {
		const res = await this.ask({
			id: `p-${randomUUID()}`,
			kind: 'quickpick',
			title: options.title,
			placeholder: options.placeholder,
			items: options.items,
			canPickMany: options.canPickMany,
		});
		if (res.cancelled) {
			return undefined;
		}
		return res.selected ?? (res.value ? [res.value] : []);
	}

	async quickPickOne(options: {
		title?: string;
		placeholder?: string;
		items: readonly UiQuickPickItem[];
	}): Promise<string | undefined> {
		const picked = await this.quickPick({ ...options, canPickMany: false });
		return picked?.[0];
	}

	notify(level: 'info' | 'warn' | 'error', text: string, native = false): void {
		this.publish('ui.notice', { level, text, native });
	}

	command(action: string, payload: Record<string, unknown> = {}): void {
		this.publish('ui.command', { action, ...payload });
	}
}
