import assert from 'node:assert/strict';
import test from 'node:test';
import type { GeneratedMetadataState, SourceMapping } from '../src/shared/desktop.ts';
import { excerptFilesFor, excerptGaps, excerptSpans } from '../src/renderer/src/source-excerpts.ts';

function mapping(specificationLine: number, sourceFrom: number, sourceTo: number): SourceMapping {
	return {
		specification: { from: { line: specificationLine, column: 0 }, to: { line: specificationLine, column: 10 } },
		source: [{ from: { line: sourceFrom, column: 0 }, to: { line: sourceTo, column: 4 } }]
	};
}

function metadata(sourceMaps: GeneratedMetadataState['sourceMaps']): GeneratedMetadataState {
	return {
		specificationPath: 'hz/example.hz',
		artifactPath: '.huzzah/generated/hz/example.hz.json',
		artifactStatus: 'ready',
		highlighting: { status: 'current', marks: [] },
		sourceMaps
	};
}

test('orders excerpt files by where they first appear in the specification', () => {
	const files = excerptFilesFor(metadata([
		{ path: 'src/later.ts', status: 'current', mappings: [mapping(5, 1, 2)] },
		{ path: 'src/changed.ts', status: 'stale', staleReason: 'source' },
		{ path: 'src/earlier.ts', status: 'current', mappings: [mapping(9, 1, 1), mapping(2, 4, 4)] }
	]));
	assert.deepEqual(files.map((file) => file.path), ['src/earlier.ts', 'src/later.ts', 'src/changed.ts']);
});

test('dims specification-stale files and withholds source-stale ranges', () => {
	const files = excerptFilesFor(metadata([
		{ path: 'src/a.ts', status: 'stale', staleReason: 'specification', mappings: [mapping(1, 3, 4)] },
		{ path: 'src/b.ts', status: 'stale', staleReason: 'source' },
		{ path: 'src/c.ts', status: 'missing' }
	]));
	assert.deepEqual(files[0], { path: 'src/a.ts', status: 'dimmed', ranges: [mapping(1, 3, 4).source[0]] });
	assert.equal(files[1]?.status, 'changed');
	assert.equal(files[2]?.status, 'unavailable');
	assert.ok(!('ranges' in files[1]!));
});

test('returns no excerpt files without a ready artifact', () => {
	assert.deepEqual(excerptFilesFor(undefined), []);
	assert.deepEqual(excerptFilesFor({ ...metadata([]), artifactStatus: 'missing' }), []);
});

test('pads mapped ranges with context and merges nearby spans', () => {
	const ranges = [mapping(1, 20, 21), mapping(2, 27, 27), mapping(3, 60, 62)].flatMap((item) => item.source);
	assert.deepEqual(excerptSpans(100, ranges, 3), [{ from: 17, to: 30 }, { from: 57, to: 65 }]);
});

test('absorbs small gaps at the start and end of a file', () => {
	const ranges = [mapping(1, 5, 5), mapping(2, 94, 95)].flatMap((item) => item.source);
	assert.deepEqual(excerptSpans(100, ranges, 3), [{ from: 1, to: 8 }, { from: 91, to: 100 }]);
});

test('ignores a range ending at column zero of the following line', () => {
	const range = { from: { line: 10, column: 0 }, to: { line: 12, column: 0 } };
	assert.deepEqual(excerptSpans(100, [range], 0), [{ from: 10, to: 11 }]);
});

test('collapses everything outside the visible spans', () => {
	assert.deepEqual(excerptGaps(100, [{ from: 17, to: 30 }, { from: 57, to: 65 }]), [
		{ from: 1, to: 16 }, { from: 31, to: 56 }, { from: 66, to: 100 }
	]);
	assert.deepEqual(excerptGaps(10, []), [{ from: 1, to: 10 }]);
});
