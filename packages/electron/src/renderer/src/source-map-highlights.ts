import type { GeneratedMetadataState, SourcePosition, SourceRange } from '../../shared/desktop';

export type SpecificationSelection = {
	path: string;
	range: SourceRange;
};

function comparePositions(left: SourcePosition, right: SourcePosition): number {
	return left.line - right.line || left.column - right.column;
}

function overlaps(left: SourceRange, right: SourceRange): boolean {
	return comparePositions(left.from, right.to) < 0 && comparePositions(left.to, right.from) > 0;
}

export function sourcePathsForSelection(
	metadata: GeneratedMetadataState | undefined,
	selection: SpecificationSelection | null
): string[] {
	if (!selection || metadata?.specificationPath !== selection.path) return [];
	return metadata.sourceMaps.flatMap((sourceMap) =>
		sourceMap.status === 'current' && sourceMap.mappings?.some((mapping) => overlaps(mapping.specification, selection.range))
			? [sourceMap.path]
			: []
	);
}

export function sourceRangesForSelection(
	metadata: GeneratedMetadataState | undefined,
	selection: SpecificationSelection | null,
	sourcePath: string
): SourceRange[] {
	if (!selection || metadata?.specificationPath !== selection.path) return [];
	const sourceMap = metadata.sourceMaps.find((candidate) =>
		candidate.path === sourcePath && candidate.status === 'current'
	);
	if (!sourceMap?.mappings) return [];

	const seen = new Set<string>();
	return sourceMap.mappings
		.filter((mapping) => overlaps(mapping.specification, selection.range))
		.flatMap((mapping) => mapping.source)
		.filter((range) => {
			const key = `${range.from.line}:${range.from.column}-${range.to.line}:${range.to.column}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
}
