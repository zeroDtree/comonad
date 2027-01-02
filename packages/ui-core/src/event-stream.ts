// SPDX-License-Identifier: AGPL-3.0-only
import type { StreamEvent } from './types';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';

export interface EventStreamOptions {
	url?: string;
	onEvent: (event: StreamEvent) => void;
	onStateChange?: (state: ConnectionState) => void;
	onResync?: () => void;
}

export class ComonadEventStream {
	private socket: WebSocket | null = null;
	private closed = false;
	private retryDelay = 500;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private pingTimer: ReturnType<typeof setInterval> | null = null;
	private lastSeq: number | null = null;

	constructor(private readonly options: EventStreamOptions) {}

	start(): void {
		this.closed = false;
		this.connect();
	}

	stop(): void {
		this.closed = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.pingTimer) {
			clearInterval(this.pingTimer);
			this.pingTimer = null;
		}
		this.socket?.close();
		this.socket = null;
	}

	private buildUrl(): string {
		const base = this.options.url
			?? `${location.protocol === 'https:' ? 'wss://' : 'ws://'}${location.host}/api/events`;
		if (this.lastSeq !== null) {
			return `${base}${base.includes('?') ? '&' : '?'}since=${this.lastSeq}`;
		}
		return base;
	}

	private connect(): void {
		if (this.closed) {
			return;
		}
		this.options.onStateChange?.('connecting');
		const socket = new WebSocket(this.buildUrl());
		this.socket = socket;

		socket.addEventListener('open', () => {
			if (this.socket !== socket) {
				return;
			}
			this.retryDelay = 500;
			this.options.onStateChange?.('connected');
			if (this.pingTimer) {
				clearInterval(this.pingTimer);
			}
			this.pingTimer = setInterval(() => {
				if (this.socket === socket && socket.readyState === WebSocket.OPEN) {
					socket.send(JSON.stringify({ type: 'ping' }));
				}
			}, 25_000);
		});

		socket.addEventListener('message', (event) => {
			if (this.socket !== socket) {
				return;
			}
			let data: StreamEvent;
			try {
				data = JSON.parse(String(event.data)) as StreamEvent;
			} catch {
				return;
			}
			if (typeof data.seq === 'number') {
				this.lastSeq = data.seq;
			}
			if (data.type === 'resync') {
				this.options.onResync?.();
				return;
			}
			if (data.type === 'pong') {
				return;
			}
			this.options.onEvent(data);
		});

		socket.addEventListener('close', () => {
			if (this.socket !== socket) {
				return;
			}
			if (this.pingTimer) {
				clearInterval(this.pingTimer);
				this.pingTimer = null;
			}
			this.socket = null;
			if (this.closed) {
				return;
			}
			this.options.onStateChange?.('disconnected');
			this.timer = setTimeout(() => this.connect(), this.retryDelay);
			this.retryDelay = Math.min(this.retryDelay * 1.6, 5_000);
		});
	}
}
