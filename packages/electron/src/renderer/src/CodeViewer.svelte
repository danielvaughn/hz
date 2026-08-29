<script lang="ts">
	import { HighlightStyle, LanguageDescription, syntaxHighlighting } from '@codemirror/language';
	import { languages } from '@codemirror/language-data';
	import { indentWithTab } from '@codemirror/commands';
	import { Compartment, EditorState, StateEffect, StateField, type Range } from '@codemirror/state';
	import { Decoration, EditorView, keymap, type DecorationSet } from '@codemirror/view';
	import { basicSetup } from 'codemirror';
	import { tags } from '@lezer/highlight';
	import { onMount } from 'svelte';
	import type { HighlightCategory, HighlightMark, SourcePosition, SourceRange } from '../../shared/desktop';

	let { content, path, highlights = [], sourceMapHighlights = [], onChange, onSelectionChange, onFocusChange }: {
		content: string;
		path: string;
		highlights?: HighlightMark[];
		sourceMapHighlights?: SourceRange[];
		onChange?: (content: string) => void;
		onSelectionChange?: (selection: SourceRange | null) => void;
		onFocusChange?: (focused: boolean) => void;
	} = $props();
	let host: HTMLDivElement;
	let view: EditorView | null = null;
	let focused = false;
	let renderedPath = '';
	const language = new Compartment();
	let languageRequest = 0;
	const setHighlights = StateEffect.define<HighlightMark[]>();
	const setSourceMapHighlights = StateEffect.define<SourceRange[]>();
	const revealSourceMapMeasureKey = {};
	const sourceHighlightStyle = HighlightStyle.define([
		{ tag: tags.keyword, color: 'var(--syntax-keyword)' },
		{ tag: [tags.function(tags.variableName), tags.labelName], color: 'var(--syntax-function)' },
		{ tag: [tags.typeName, tags.className, tags.namespace], color: 'var(--syntax-type)' },
		{ tag: [tags.definition(tags.variableName), tags.propertyName, tags.attributeName], color: 'var(--syntax-property)' },
		{ tag: [tags.string, tags.special(tags.string)], color: 'var(--syntax-string)' },
		{ tag: [tags.number, tags.bool, tags.null], color: 'var(--syntax-number)' },
		{ tag: [tags.regexp, tags.escape], color: 'var(--syntax-regexp)' },
		{ tag: [tags.operator, tags.punctuation], color: 'var(--syntax-operator)' },
		{ tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--syntax-comment)', fontStyle: 'italic' },
		{ tag: [tags.meta, tags.annotation], color: 'var(--syntax-meta)' },
		{ tag: tags.invalid, color: 'var(--danger)', textDecoration: 'underline' }
	]);

	function highlightDecoration(category: HighlightCategory): Decoration {
		return Decoration.mark({ class: `cm-intent-${category}` });
	}

	function highlightRanges(marks: HighlightMark[]): Range<Decoration>[] {
		return marks.slice().sort((left, right) => left.from - right.from || left.to - right.to)
			.map((mark) => highlightDecoration(mark.category).range(mark.from, mark.to));
	}

	const highlightField = StateField.define<DecorationSet>({
		create: () => Decoration.none,
		update(decorations, transaction) {
			let next = decorations.map(transaction.changes);
			for (const effect of transaction.effects) {
				if (effect.is(setHighlights)) next = Decoration.set(highlightRanges(effect.value), true);
			}
			return next;
		},
		provide: (field) => EditorView.decorations.from(field)
	});

	function positionToOffset(doc: EditorState['doc'], position: SourcePosition): number | null {
		if (position.line < 1 || position.line > doc.lines) return null;
		const line = doc.line(position.line);
		if (position.column < 0 || position.column > line.length) return null;
		return line.from + position.column;
	}

	function sourceMapDecorations(doc: EditorState['doc'], ranges: SourceRange[]): DecorationSet {
		const decorations: Range<Decoration>[] = [];
		const highlightedLines = new Set<number>();
		for (const range of ranges) {
			const from = positionToOffset(doc, range.from);
			const to = positionToOffset(doc, range.to);
			if (from === null || to === null || to < from) continue;
			let lastLine = range.to.line;
			if (range.to.column === 0 && lastLine > range.from.line) lastLine -= 1;
			for (let lineNumber = range.from.line; lineNumber <= lastLine; lineNumber += 1) {
				if (highlightedLines.has(lineNumber)) continue;
				highlightedLines.add(lineNumber);
				decorations.push(Decoration.line({ class: 'cm-source-map-line' }).range(doc.line(lineNumber).from));
			}
			if (to > from) decorations.push(Decoration.mark({ class: 'cm-source-map-range' }).range(from, to));
		}
		return Decoration.set(decorations, true);
	}

	function updateSourceMapHighlights(ranges: SourceRange[]): void {
		if (!view) return;
		view.dispatch({ effects: setSourceMapHighlights.of(ranges) });
		const firstRange = ranges[0];
		view.requestMeasure({
			key: revealSourceMapMeasureKey,
			read(measuredView): number | null {
				if (!firstRange || measuredView !== view) return null;
				const from = positionToOffset(measuredView.state.doc, firstRange.from);
				const to = positionToOffset(measuredView.state.doc, firstRange.to);
				if (from === null || to === null) return null;
				const fromCoordinates = measuredView.coordsAtPos(from);
				const toCoordinates = measuredView.coordsAtPos(to);
				const viewport = measuredView.scrollDOM.getBoundingClientRect();
				return !fromCoordinates || !toCoordinates || fromCoordinates.top < viewport.top ||
					toCoordinates.bottom > viewport.bottom ? from : null;
			},
			write(offset, measuredView): void {
				if (offset !== null && measuredView === view) {
					measuredView.dispatch({ effects: EditorView.scrollIntoView(offset, { y: 'center' }) });
				}
			}
		});
	}

	const sourceMapField = StateField.define<DecorationSet>({
		create: () => Decoration.none,
		update(decorations, transaction) {
			let next = decorations.map(transaction.changes);
			for (const effect of transaction.effects) {
				if (effect.is(setSourceMapHighlights)) next = sourceMapDecorations(transaction.state.doc, effect.value);
			}
			return next;
		},
		provide: (field) => EditorView.decorations.from(field)
	});

	function selectedSourceRange(state: EditorState): SourceRange | null {
		const selection = state.selection.main;
		if (selection.empty) {
			const line = state.doc.lineAt(selection.head);
			if (line.text.trim().length === 0) return null;
			return {
				from: { line: line.number, column: 0 },
				to: { line: line.number, column: line.length }
			};
		}
		const fromLine = state.doc.lineAt(selection.from);
		const toLine = state.doc.lineAt(selection.to);
		return {
			from: { line: fromLine.number, column: selection.from - fromLine.from },
			to: { line: toLine.number, column: selection.to - toLine.from }
		};
	}

	async function applyLanguage(filePath: string): Promise<void> {
		const request = ++languageRequest;
		const description = filePath.toLowerCase().endsWith('.hz')
			? null
			: LanguageDescription.matchFilename(languages, filePath);
		const support = description ? await description.load() : [];
		if (request !== languageRequest || !view) return;
		view.dispatch({ effects: language.reconfigure(support) });
	}

	const theme = EditorView.theme(
		{
			'&': { height: '100%', backgroundColor: 'transparent', color: '#d8d6d0', fontSize: '13px' },
			'.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.72', overflow: 'auto' },
			'.cm-content': { padding: '22px 0 64px' },
			'.cm-line': { padding: '0 28px 0 14px' },
			'.cm-gutters': { backgroundColor: '#121311', borderRight: 'none', color: '#555850' },
			'.cm-lineNumbers .cm-gutterElement': { minWidth: '44px', padding: '0 10px 0 12px' },
			'.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'rgba(217, 164, 80, 0.035)' },
			'&.cm-focused': { outline: 'none' },
			'.cm-selectionBackground, ::selection': { backgroundColor: 'rgba(217, 164, 80, 0.18) !important' },
			'.cm-cursor': { borderLeftColor: '#d9a450' },
			'.cm-foldPlaceholder': { backgroundColor: '#24251f', border: '1px solid #35372f', color: '#a6a89f' },
			'.cm-intent-action': { color: '#d9a66c' },
			'.cm-intent-object': { color: '#86b8d9' },
			'.cm-intent-condition': { color: '#c997c7' },
			'.cm-intent-value': { color: '#a8c98f' },
			'.cm-intent-identifier': { color: '#79b8b3' },
			'.cm-intent-control': { color: '#c88d87' },
			'.cm-intent-operator': { color: '#c9b477' },
			'.cm-intent-type': { color: '#8fa8d4' },
			'.cm-intent-comment': { color: '#77746e', fontStyle: 'italic' },
			'.cm-intent-directive': { color: '#d6d3d1', fontWeight: '600' },
			'.cm-intent-resource': { color: '#77aaa0' },
			'.cm-intent-modifier': { color: '#b5a5d2' },
			'.cm-source-map-line': {
				backgroundColor: 'rgba(217, 164, 80, 0.028)',
				backgroundImage: 'linear-gradient(rgba(217, 164, 80, 0.38), rgba(217, 164, 80, 0.38))',
				backgroundPosition: '4px 0',
				backgroundRepeat: 'no-repeat',
				backgroundSize: '2px 100%'
			},
			'.cm-source-map-range': {
				backgroundColor: 'rgba(217, 164, 80, 0.065)',
				borderRadius: '2px'
			}
		},
		{ dark: true }
	);

	onMount(() => {
		renderedPath = path;
		view = new EditorView({
			parent: host,
			state: EditorState.create({
				doc: content,
				extensions: [basicSetup, keymap.of([indentWithTab]), language.of([]), syntaxHighlighting(sourceHighlightStyle), highlightField, sourceMapField, theme, EditorView.domEventHandlers({
					focus: () => { focused = true; onFocusChange?.(true); },
					blur: () => { focused = false; onFocusChange?.(false); }
				}), EditorView.updateListener.of((update) => {
					if (update.docChanged) onChange?.(update.state.doc.toString());
					if (update.selectionSet || update.docChanged) onSelectionChange?.(selectedSourceRange(update.state));
				})]
			})
		});
		onSelectionChange?.(selectedSourceRange(view.state));
		return () => {
			if (focused) onFocusChange?.(false);
			focused = false;
			view?.destroy();
			view = null;
		};
	});

	$effect(() => {
		if (!view) return;
		const pathChanged = renderedPath !== path;
		const contentChanged = view.state.doc.toString() !== content;
		if (!pathChanged && !contentChanged) return;
		renderedPath = path;
		view.dispatch({
			...(contentChanged ? { changes: { from: 0, to: view.state.doc.length, insert: content } } : {}),
			...(pathChanged ? { selection: { anchor: 0 } } : {})
		});
	});

	$effect(() => {
		if (view) void applyLanguage(path);
	});

	$effect(() => {
		if (view) view.dispatch({ effects: setHighlights.of(highlights) });
	});

	$effect(() => {
		updateSourceMapHighlights(sourceMapHighlights);
	});

</script>

<div class="code-viewer" bind:this={host}></div>

<style>
	.code-viewer { height: 100%; min-height: 0; }
</style>
