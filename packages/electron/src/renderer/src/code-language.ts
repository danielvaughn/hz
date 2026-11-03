import { HighlightStyle, LanguageDescription, type LanguageSupport } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { tags } from '@lezer/highlight';

/** Syntax colors for real source code, shared by every CodeMirror surface. */
export const sourceHighlightStyle = HighlightStyle.define([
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

/** The language support for a path, or nothing for specifications and unknown files. */
export async function languageFor(path: string): Promise<LanguageSupport | []> {
	if (path.toLowerCase().endsWith('.hz')) return [];
	const description = LanguageDescription.matchFilename(languages, path);
	return description ? await description.load() : [];
}
