// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

/** A real HTTP/SSE peer. Count requests here, beyond the command bridge and any client retry. */
export async function provider() {
	const key = randomUUID();
	const calls = [];
	const closed = new Set();
	const errors = [];
	const server = createServer((req, res) => {
		serve(req, res).catch(error => {
			errors.push(error);
			res.writeHead(400).end();
		});
	});

	async function serve(req, res) {
		if (req.method === 'GET' && req.url === '/v1/models') {
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ data: [{ id: 'matrix' }] }));
			return;
		}
		assert.equal(req.method, 'POST');
		assert.equal(req.url, '/v1/chat/completions');
		assert.ok(req.headers.authorization === `Bearer ${key}`, 'expected the local fixture credential');
		let body = '';
		for await (const chunk of req.setEncoding('utf8')) {
			body += chunk;
		}
		const { messages, model, stream } = JSON.parse(body);
		assert.equal(model, 'matrix');
		assert.equal(stream, true);
		const prompt = messages.at(-1).content;
		const id = prompt.split(' ', 1)[0];
		calls.push(id);
		if (id === 'chunks') {
			assert.ok(prompt === `chunks ${'🙂汉'.repeat(80_000)}`, 'multibyte upload was corrupted');
		}

		if (id === 'quiet') {
			// Check before allowing the test host to exit. Shutdown also closes sockets.
			for (let i = 0; i < 100 && closed.size < 2; i++) {
				await delay(10);
			}
			assert.deepEqual(closed, new Set(['cancel', 'timeout']));
		}
		res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
		const send = (content, finish_reason = null) => {
			res.write(`data: ${JSON.stringify({ id, choices: [{ delta: { content }, finish_reason }] })}\n\n`);
		};
		send('matrix-');
		if (id === 'cancel' || id === 'timeout') {
			// A stalled response must be aborted by the extension, before the next successful call.
			res.once('close', () => closed.add(id));
			return;
		}
		send('reply');
		send('', 'stop');
		res.end('data: [DONE]\n\n');
	}

	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		errors, key,
		settings: {
			providers: {
				custom: {
					provider: 'custom', model: 'matrix', wire: 'chat-completions',
					base: `http://127.0.0.1:${server.address().port}/v1`,
					keySource: 'env', keyEnv: 'COMONAD_VSIX_FIXTURE_KEY',
				},
			},
		},
		check() {
			assert.deepEqual(errors, []);
			assert.deepEqual(calls, ['chunks', 'cancel', 'reconnect', 'lost', 'timeout', 'quiet']);
			return calls;
		},
		close() {
			server.close();
			server.closeAllConnections();
		},
	};
}
