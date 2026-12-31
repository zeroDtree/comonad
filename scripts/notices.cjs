// SPDX-License-Identifier: AGPL-3.0-only
const { copyFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');

/** Each application ships a copy of the notices beside its bundled code. */
exports.stageNotices = function stageNotices(directory) {
	mkdirSync(directory, { recursive: true });
	for (const name of ['NOTICE', 'THIRD_PARTY_NOTICES.md']) {
		copyFileSync(join(__dirname, '..', name), join(directory, name));
	}
};
