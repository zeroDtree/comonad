// SPDX-License-Identifier: AGPL-3.0-only

/** One ordered server event. `seq` is assigned by the hub and never reused. */
export interface EventRecord {
	readonly seq: number;
	readonly type: string;
	[key: string]: unknown;
}

/** Returns false when the subscriber cannot keep up; the hub drops it. */
export type Subscriber = (item: EventRecord) => boolean;

interface Entry {
	readonly send: Subscriber;
	closed: boolean;
}

export interface EventHubOptions {
	/** Retained items available for a reconnect cursor. */
	capacity?: number;
}

/**
 * A resumable event log. Subscribers see every published item in order; a reconnecting
 * client names the cursor it last saw and receives what it missed, or `undefined` when
 * the cursor fell out of the retained window and the client must resynchronize.
 */
export class EventHub {
	readonly capacity: number;
	private current = 0;
	private buffer: EventRecord[] = [];
	private readonly entries = new Set<Entry>();

	constructor(options: EventHubOptions = {}) {
		this.capacity = Math.max(1, options.capacity ?? 2000);
	}

	get seq(): number {
		return this.current;
	}

	get subscribers(): number {
		return this.entries.size;
	}

	publish(type: string, payload: Record<string, unknown> = {}): EventRecord {
		const item: EventRecord = { ...payload, seq: ++this.current, type };
		this.buffer.push(item);
		if (this.buffer.length > this.capacity) {
			this.buffer.splice(0, this.buffer.length - this.capacity);
		}
		for (const entry of [...this.entries]) {
			if (entry.closed) {
				continue;
			}
			let kept = false;
			try {
				kept = entry.send(item);
			} catch {
				kept = false;
			}
			if (!kept) {
				entry.closed = true;
				this.entries.delete(entry);
			}
		}
		return item;
	}

	subscribe(send: Subscriber): () => void {
		const entry: Entry = { send, closed: false };
		this.entries.add(entry);
		return () => {
			entry.closed = true;
			this.entries.delete(entry);
		};
	}

	/** Items after `cursor`, or undefined when the cursor is outside the retained window. */
	since(cursor: number): EventRecord[] | undefined {
		if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.current) {
			return undefined;
		}
		if (cursor === this.current) {
			return [];
		}
		const oldest = this.buffer.length ? this.buffer[0].seq : this.current + 1;
		if (cursor < oldest - 1) {
			return undefined;
		}
		return this.buffer.filter(item => item.seq > cursor);
	}
}
