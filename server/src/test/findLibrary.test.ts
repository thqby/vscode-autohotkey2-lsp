import assert from 'assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { findLibrary } from '../lexer2';

suite('Test findLibrary', () => {
	let dir: string;
	setup(() => {
		dir = mkdtempSync(join(tmpdir(), 'ahk-lib-'));
	});
	teardown(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	test('resolves local Lib without trailing separator', () => {
		const libdir = join(dir, 'Lib');
		mkdirSync(libdir);
		const file = join(libdir, 'Util.ahk');
		writeFileSync(file, 'Util() {\n}\n');
		const result = findLibrary('<Util>', [libdir]);
		assert.ok(result);
		assert.strictEqual(result.path, file);
	});
});
