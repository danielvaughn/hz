import type { GeneratedMetadataState, SourceRange } from '../../shared/desktop';

/** How many unmapped lines to show around each mapped range. */
export const EXCERPT_CONTEXT_LINES = 3;
/** Gaps this small are shown rather than collapsed; a "⋯ 2 lines" control saves nothing. */
const MIN_COLLAPSED_GAP = 4;

/**
 * One source file the active specification maps to, as the excerpt column shows it.
 * - `current`: mappings are trustworthy and linked to the specification cursor.
 * - `dimmed`: only the specification changed; source ranges are still accurate.
 * - `changed`: the source changed since the map was made; its ranges can't be trusted.
 * - `unavailable`: the file is missing, or its mapping is invalid.
 */
export type ExcerptFile =
	| { path: string; status: 'current' | 'dimmed'; ranges: SourceRange[] }
	| { path: string; status: 'changed' | 'unavailable'; message: string };

/** A mapped source file's contents as read from disk. Excerpts never show unsaved buffers. */
export type SourceContent =
	| { status: 'loading' }
	| { status: 'ready'; content: string }
	| { status: 'error'; message: string };

/** An inclusive, 1-based span of lines to show. */
export type LineSpan = { from: number; to: number };

/**
 * The files to show for a specification, ordered by where they first appear in it, so the
 * column reads in the same order as the pseudocode. Files with no usable mappings follow.
 */
export function excerptFilesFor(metadata: GeneratedMetadataState | undefined): ExcerptFile[] {
	if (!metadata || metadata.artifactStatus !== 'ready') return [];
	const ordered: Array<{ file: ExcerptFile; order: number; index: number }> = metadata.sourceMaps.map((sourceMap, index) => {
		const usable = sourceMap.status === 'current' ||
			(sourceMap.status === 'stale' && sourceMap.staleReason === 'specification');
		if (usable && sourceMap.mappings && sourceMap.mappings.length > 0) {
			const order = Math.min(...sourceMap.mappings.map((mapping) => mapping.specification.from.line));
			return {
				file: {
					path: sourceMap.path,
					status: sourceMap.status === 'current' ? 'current' : 'dimmed',
					ranges: sourceMap.mappings.flatMap((mapping) => mapping.source)
				},
				order,
				index
			};
		}
		const message = sourceMap.status === 'stale'
			? 'Changed since last sync.'
			: sourceMap.status === 'missing'
				? 'This file no longer exists.'
				: sourceMap.message ?? 'The mapping for this file is invalid.';
		return {
			file: { path: sourceMap.path, status: sourceMap.status === 'stale' ? 'changed' : 'unavailable', message },
			order: Number.POSITIVE_INFINITY,
			index
		};
	});
	return ordered
		.sort((left, right) => left.order - right.order || left.index - right.index)
		.map(({ file }) => file);
}

/** The last line a range covers, ignoring a range that ends at column 0 of the next line. */
function lastLineOf(range: SourceRange): number {
	return range.to.column === 0 && range.to.line > range.from.line ? range.to.line - 1 : range.to.line;
}

/**
 * The line spans to show for a file: every mapped range plus surrounding context, merged
 * where they touch. Everything outside these spans is collapsed behind an expander.
 */
export function excerptSpans(
	lineCount: number,
	ranges: SourceRange[],
	context = EXCERPT_CONTEXT_LINES
): LineSpan[] {
	if (lineCount < 1) return [];
	const spans = ranges
		.filter((range) => range.from.line >= 1 && range.from.line <= lineCount)
		.map((range) => ({
			from: Math.max(1, range.from.line - context),
			to: Math.min(lineCount, lastLineOf(range) + context)
		}))
		.sort((left, right) => left.from - right.from);
	const merged: LineSpan[] = [];
	for (const span of spans) {
		const previous = merged.at(-1);
		if (previous && span.from - previous.to - 1 < MIN_COLLAPSED_GAP) previous.to = Math.max(previous.to, span.to);
		else merged.push({ ...span });
	}
	// Absorb small gaps at the edges of the file too.
	if (merged[0] && merged[0].from - 1 < MIN_COLLAPSED_GAP) merged[0].from = 1;
	const last = merged.at(-1);
	if (last && lineCount - last.to < MIN_COLLAPSED_GAP) last.to = lineCount;
	return merged;
}

/** The collapsed line spans between visible spans. */
export function excerptGaps(lineCount: number, spans: LineSpan[]): LineSpan[] {
	const gaps: LineSpan[] = [];
	let next = 1;
	for (const span of spans) {
		if (span.from > next) gaps.push({ from: next, to: span.from - 1 });
		next = span.to + 1;
	}
	if (next <= lineCount) gaps.push({ from: next, to: lineCount });
	return gaps;
}
