import assert from 'node:assert/strict';
import test from 'node:test';
import type { GeneratedMetadataState, SourceRange } from '../src/shared/desktop.ts';
import { sourcePathsForSelection, sourceRangesForSelection } from '../src/renderer/src/source-map-highlights.ts';

const firstSourceRange: SourceRange = {
	from: { line: 2, column: 0 },
	to: { line: 3, column: 12 }
};
const secondSourceRange: SourceRange = {
	from: { line: 7, column: 0 },
	to: { line: 7, column: 24 }
};

function metadata(status: 'current' | 'stale' = 'current'): GeneratedMetadataState {
	return {
		specificationPath: 'hz/example.hz',
		artifactPath: '.huzzah/generated/hz/example.hz.json',
		artifactStatus: 'ready',
		highlighting: { status: 'current', marks: [] },
		sourceMaps: [{
			path: 'src/example.ts',
			status,
			...(status === 'current' ? { mappings: [
				{
					specification: { from: { line: 1, column: 0 }, to: { line: 1, column: 18 } },
					source: [firstSourceRange]
				},
				{
					specification: { from: { line: 2, column: 0 }, to: { line: 2, column: 22 } },
					source: [secondSourceRange, firstSourceRange]
				}
			] } : {})
		}]
	};
}

test('returns every current source file affected by the specification selection', () => {
	const value = metadata();
	value.sourceMaps.push({
		path: 'src/second.ts',
		status: 'current',
		mappings: [{
			specification: { from: { line: 2, column: 0 }, to: { line: 2, column: 22 } },
			source: [{ from: { line: 4, column: 0 }, to: { line: 4, column: 10 } }]
		}]
	});
	value.sourceMaps.push({ path: 'src/stale.ts', status: 'stale' });

	assert.deepEqual(sourcePathsForSelection(value, {
		path: 'hz/example.hz',
		range: { from: { line: 2, column: 2 }, to: { line: 2, column: 8 } }
	}), ['src/example.ts', 'src/second.ts']);
});

test('returns no affected source files for missing, stale, or unrelated mappings', () => {
	const selection = {
		path: 'hz/example.hz',
		range: { from: { line: 1, column: 0 }, to: { line: 1, column: 4 } }
	};
	assert.deepEqual(sourcePathsForSelection(undefined, selection), []);
	assert.deepEqual(sourcePathsForSelection(metadata('stale'), selection), []);
	assert.deepEqual(sourcePathsForSelection(metadata(), { ...selection, path: 'hz/other.hz' }), []);
});

test('returns source ranges whose specification ranges overlap the selection', () => {
	assert.deepEqual(sourceRangesForSelection(metadata(), {
		path: 'hz/example.hz',
		range: { from: { line: 1, column: 4 }, to: { line: 2, column: 5 } }
	}, 'src/example.ts'), [firstSourceRange, secondSourceRange]);
});

test('ignores stale maps, unrelated specifications, and unopened source paths', () => {
	const selection = {
		path: 'hz/example.hz',
		range: { from: { line: 1, column: 0 }, to: { line: 1, column: 4 } }
	};
	assert.deepEqual(sourceRangesForSelection(metadata('stale'), selection, 'src/example.ts'), []);
	assert.deepEqual(sourceRangesForSelection(metadata(), { ...selection, path: 'hz/other.hz' }, 'src/example.ts'), []);
	assert.deepEqual(sourceRangesForSelection(metadata(), selection, 'src/other.ts'), []);
});
