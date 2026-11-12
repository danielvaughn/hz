<script lang="ts">
	import { syntaxHighlighting } from '@codemirror/language';
	import { Compartment, EditorState, StateEffect, StateField, type Range, type Text } from '@codemirror/state';
	import { Decoration, EditorView, WidgetType, highlightSpecialChars, lineNumbers, type DecorationSet } from '@codemirror/view';
	import { onMount, untrack } from 'svelte';
	import type { SourcePosition, SourceRange } from '../../shared/desktop';
	import { languageFor, sourceHighlightStyle } from './code-language';
	import { excerptGaps, excerptSpans, type LineSpan } from './source-excerpts';

	let { path, content, ranges, selected = [], reveal = false, onOpenLine }: {
		path: string;
		content: string;
		/** Every mapped range in this file; decides which lines are visible. */
		ranges: SourceRange[];
		/** The ranges linked to the specification cursor. */
		selected?: SourceRange[];
		/** Scroll the first selected range into view. */
		reveal?: boolean;
		/** Open the full file at a line. */
		onOpenLine?: (line: number) => void;
	} = $props();

	let host: HTMLDivElement;
	let view: EditorView | null = null;
	const language = new Compartment();
	let languageRequest = 0;

	const setGaps = StateEffect.define<LineSpan[]>();
	const expandGap = StateEffect.define<number>();
	const setSelected = StateEffect.define<SourceRange[]>();

	class GapWidget extends WidgetType {
		readonly gap: LineSpan;
		constructor(gap: LineSpan) { super(); this.gap = gap; }
		eq(other: GapWidget): boolean { return other.gap.from === this.gap.from && other.gap.to === this.gap.to; }
		toDOM(editor: EditorView): HTMLElement {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'cm-excerpt-gap';
			const count = this.gap.to - this.gap.from + 1;
			button.textContent = `⋯ ${count} ${count === 1 ? 'line' : 'lines'}`;
			button.title = `Show lines ${this.gap.from}–${this.gap.to}`;
			button.addEventListener('click', () => editor.dispatch({ effects: expandGap.of(this.gap.from) }));
			return button;
		}
	}

	function gapDecorations(doc: Text, gaps: LineSpan[]): DecorationSet {
		return Decoration.set(gaps
			.filter((gap) => gap.from <= doc.lines)
			.map((gap) => Decoration.replace({ widget: new GapWidget(gap), block: true })
				.range(doc.line(gap.from).from, doc.line(Math.min(gap.to, doc.lines)).to)));
	}

	// Block decorations must come from state, not a view plugin.
	const gapField = StateField.define<{ gaps: LineSpan[]; decorations: DecorationSet }>({
		create: () => ({ gaps: [], decorations: Decoration.none }),
		update(value, transaction) {
			let gaps = value.gaps;
			for (const effect of transaction.effects) {
				if (effect.is(setGaps)) gaps = effect.value;
				if (effect.is(expandGap)) gaps = gaps.filter((gap) => gap.from !== effect.value);
			}
			return gaps === value.gaps && !transaction.docChanged
				? value
				: { gaps, decorations: gapDecorations(transaction.state.doc, gaps) };
		},
		provide: (field) => EditorView.decorations.from(field, (value) => value.decorations)
	});

	function positionToOffset(doc: Text, position: SourcePosition): number | null {
		if (position.line < 1 || position.line > doc.lines) return null;
		const line = doc.line(position.line);
		return line.from + Math.min(Math.max(position.column, 0), line.length);
	}

	function selectedDecorations(doc: Text, selectedRanges: SourceRange[]): DecorationSet {
		const decorations: Range<Decoration>[] = [];
		const lines = new Set<number>();
		for (const range of selectedRanges) {
			const from = positionToOffset(doc, range.from);
			const to = positionToOffset(doc, range.to);
			if (from === null || to === null || to < from) continue;
			const lastLine = range.to.column === 0 && range.to.line > range.from.line ? range.to.line - 1 : range.to.line;
			for (let line = range.from.line; line <= Math.min(lastLine, doc.lines); line += 1) {
				if (lines.has(line)) continue;
				lines.add(line);
				decorations.push(Decoration.line({ class: 'cm-source-map-line' }).range(doc.line(line).from));
			}
			if (to > from) decorations.push(Decoration.mark({ class: 'cm-source-map-range' }).range(from, to));
		}
		return Decoration.set(decorations, true);
	}

	const selectedField = StateField.define<DecorationSet>({
		create: () => Decoration.none,
		update(decorations, transaction) {
			let next = decorations.map(transaction.changes);
			for (const effect of transaction.effects) {
				if (effect.is(setSelected)) next = selectedDecorations(transaction.state.doc, effect.value);
			}
			return next;
		},
		provide: (field) => EditorView.decorations.from(field)
	});

	const theme = EditorView.theme(
		{
			'&': { backgroundColor: 'transparent', color: '#d5d6dc', fontSize: '12.5px' },
			'.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.62', overflowX: 'auto', overflowY: 'hidden' },
			'.cm-content': { padding: '6px 0' },
			'.cm-line': { padding: '0 18px 0 12px' },
			'.cm-gutters': { backgroundColor: 'transparent', borderRight: '1px solid var(--line-soft)', color: '#4d4e54' },
			'.cm-lineNumbers .cm-gutterElement': { minWidth: '40px', padding: '0 10px 0 10px', cursor: 'pointer' },
			'.cm-lineNumbers .cm-gutterElement:hover': { color: 'var(--text-secondary)' },
			'&.cm-focused': { outline: 'none' },
			'.cm-selectionBackground, ::selection': { backgroundColor: 'rgba(150, 156, 170, 0.24) !important' },
			'.cm-excerpt-gap': {
				// No margin: CodeMirror measures block widgets by their border box, and any
				// margin would push the line-number gutter out of step with the code.
				display: 'block',
				width: '100%',
				margin: '0',
				padding: '5px 12px',
				border: '0',
				borderTop: '1px solid var(--line-soft)',
				borderBottom: '1px solid var(--line-soft)',
				background: 'rgba(255, 255, 255, 0.018)',
				color: 'var(--text-muted)',
				font: '11px/1.6 var(--font-mono)',
				textAlign: 'left',
				cursor: 'pointer'
			},
			'.cm-excerpt-gap:hover': { color: 'var(--text)', background: 'rgba(255, 255, 255, 0.04)' },
			'.cm-source-map-line': {
				backgroundColor: 'rgba(10, 132, 255, 0.04)',
				backgroundImage: 'linear-gradient(rgba(10, 132, 255, 0.5), rgba(10, 132, 255, 0.5))',
				backgroundPosition: '3px 0',
				backgroundRepeat: 'no-repeat',
				backgroundSize: '2px 100%'
			},
			'.cm-source-map-range': { backgroundColor: 'rgba(10, 132, 255, 0.08)', borderRadius: '2px' }
		},
		{ dark: true }
	);

	let gapKey = '';

	// Metadata reloads after every repository change and hands over equal but new ranges;
	// only collapse again when the visible lines really change, so expanded gaps stay open.
	function resetGaps(): void {
		if (!view) return;
		const lineCount = view.state.doc.lines;
		const gaps = excerptGaps(lineCount, excerptSpans(lineCount, ranges));
		const key = gaps.map((gap) => `${gap.from}-${gap.to}`).join(',');
		if (key === gapKey) return;
		gapKey = key;
		view.dispatch({ effects: setGaps.of(gaps) });
	}

	function revealSelected(): void {
		const first = selected[0];
		if (!view || !first) return;
		const offset = positionToOffset(view.state.doc, first.from);
		if (offset !== null) view.dispatch({ effects: EditorView.scrollIntoView(offset, { y: 'nearest', yMargin: 64 }) });
	}

	onMount(() => {
		view = new EditorView({
			parent: host,
			state: EditorState.create({
				doc: content,
				extensions: [
					EditorState.readOnly.of(true),
					EditorView.editable.of(false),
					lineNumbers({
						domEventHandlers: {
							click: (editor, line) => {
								onOpenLine?.(editor.state.doc.lineAt(line.from).number);
								return true;
							}
						}
					}),
					highlightSpecialChars(),
					language.of([]),
					syntaxHighlighting(sourceHighlightStyle),
					gapField,
					selectedField,
					theme
				]
			})
		});
		resetGaps();
		return () => {
			view?.destroy();
			view = null;
		};
	});

	$effect(() => {
		const nextContent = content;
		void ranges;
		if (!view) return;
		if (view.state.doc.toString() !== nextContent) {
			// Replacing the document drops line decorations, so restore the linked ranges.
			view.dispatch({
				changes: { from: 0, to: view.state.doc.length, insert: nextContent },
				effects: setSelected.of(untrack(() => selected))
			});
		}
		resetGaps();
	});

	$effect(() => {
		const request = ++languageRequest;
		void languageFor(path).then((support) => {
			if (request === languageRequest && view) view.dispatch({ effects: language.reconfigure(support) });
		});
	});

	let selectedKey = '';

	$effect(() => {
		const nextSelected = selected;
		const shouldReveal = reveal;
		if (!view) return;
		const key = `${shouldReveal}|${nextSelected.map((range) =>
			`${range.from.line}:${range.from.column}-${range.to.line}:${range.to.column}`).join(',')}`;
		if (key === selectedKey) return;
		selectedKey = key;
		view.dispatch({ effects: setSelected.of(nextSelected) });
		if (shouldReveal) revealSelected();
	});
</script>

<div class="excerpt-viewer" bind:this={host}></div>
