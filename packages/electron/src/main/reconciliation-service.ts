import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
	copyFile,
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rename,
	rm,
	unlink,
	writeFile
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

import {
	createAgentSession,
	SessionManager,
	type AgentSession
} from '@earendil-works/pi-coding-agent';

import type {
	InferenceModel,
	InferenceUsage,
	ApproveSynchronizationResult,
	HighlightMark,
	ProposalDiffLine,
	ProposalFileOperation,
	ProposalHighlighting,
	ProposalOperationKind,
	ProposedSourceMapping,
	RegenerateMappingsResult,
	ReconciliationProposal,
	ReviewProposal,
	SourceMapping,
	SpecificationChange
} from '../shared/desktop';
import {
	generatedArtifactPath,
	hashGeneratedText,
	loadGeneratedMetadata,
	persistGeneratedArtifact,
	persistGeneratedHighlighting,
	validateGeneratedMappings
} from './generated-metadata.ts';
import { HighlightingService, type GeneratedHighlighting } from './highlighting-service.ts';
import type { AgentSessionSettings } from './settings-service.ts';

const execFileAsync = promisify(execFile);
const CONFIG_PATH = '.huzzah/config.json';
const GENERATED_DIRECTORY = '.huzzah/generated';
const MAX_MODEL_RESPONSE_BYTES = 8 * 1024 * 1024;
const RECONCILIATION_TIMEOUT_MS = 90_000;
const PROPOSAL_DIRECTORY_PREFIX = 'huzzah-proposal-';
const PROPOSAL_MANIFEST = 'proposal.json';

type CommandFailure = Error & { code?: number | string; stdout?: string; stderr?: string };

export type CapturedSpecification = {
	change: SpecificationChange;
	diff: string;
	content: string | null;
};

export type ReconciliationSnapshot = {
	repositoryPath: string;
	repositoryIdentity: { worktree: string; gitDirectory: string };
	head: string;
	config: { path: typeof CONFIG_PATH; content: string; hash: string; specDirectory: string };
	specifications: CapturedSpecification[];
	fileHashes: Record<string, string | null>;
};

export type ModelFileOperation = {
	kind: ProposalOperationKind;
	path: string;
	oldPath?: string;
	content?: string;
};

export type ModelReconciliation = {
	summary: string;
	commitMessage: string;
	commitDescription: string;
	assumptions: string[];
	warnings: string[];
	operations: ModelFileOperation[];
	mappings: ProposedSourceMapping[];
};

export type ReconciliationRunResult = ModelReconciliation & {
	model: InferenceModel;
	usage: InferenceUsage;
};

export interface ReconciliationRunner {
	run(repositoryPath: string, snapshot: ReconciliationSnapshot): Promise<ReconciliationRunResult>;
}

export type MappingRunResult = {
	mappings: ProposedSourceMapping[];
	model: InferenceModel;
	usage: InferenceUsage;
};

export interface MappingRunner {
	run(repositoryPath: string, specificationPath: string, specification: string): Promise<MappingRunResult>;
}

export interface ProposalHighlighter {
	generate(text: string, repositoryPath?: string): Promise<GeneratedHighlighting>;
}

type ActiveProposal = {
	repositoryPath: string;
	root: string;
	head: string;
	baselinePath: string;
	workspacePath: string;
	reviewBasePath: string;
	snapshot: ReconciliationSnapshot;
	proposal: ReconciliationProposal;
	phase: ProposalPhase;
};

// What a prepared proposal is doing. The phases that carry `settled` write to disk and
// must not be interrupted; `settled` resolves once the proposal is ready again or gone.
type ProposalPhase =
	| { kind: 'ready' }
	// Waiting on the model. Rejecting the proposal abandons the refresh.
	| { kind: 'generating-highlighting' }
	// Brief local writes into the proposal workspace. Rejection waits for them.
	| { kind: 'applying-highlighting'; settled: Promise<void> }
	// The commit transaction. Rejection is refused.
	| { kind: 'approving'; settled: Promise<void> };

type UninterruptiblePhase = Extract<ProposalPhase, { settled: Promise<void> }>['kind'];

// What the service is doing for one repository. A repository without an entry is idle.
type RepositoryActivity =
	| { kind: 'generating' }
	| { kind: 'mapping' }
	| { kind: 'proposed'; proposal: ActiveProposal };

type ApprovalTransaction = {
	originals: Map<string, { exists: boolean; mode?: number }>;
	temporaries: Set<string>;
};

type PersistedProposal = {
	version: 1;
	repositoryPath: string;
	head: string;
	snapshot: ReconciliationSnapshot;
	proposal: ReconciliationProposal;
};

export type ApprovalTransactionHooks = {
	beforeRefUpdate?: () => void | Promise<void>;
	afterRefUpdate?: () => void | Promise<void>;
};

type PreparedHighlighting = ProposalHighlighting & { marks?: HighlightMark[] };

function sha256(value: Buffer | string): string {
	return createHash('sha256').update(value).digest('hex');
}

function portablePath(path: string): string {
	return path.split(sep).join('/');
}

function normalizePath(path: string): string {
	if (typeof path !== 'string' || !path || isAbsolute(path) || path.includes('\\')) {
		throw new Error('The reconciler returned an unsafe file path.');
	}
	const normalized = portablePath(path);
	const parts = normalized.split('/');
	if (parts.some((part) => !part || part === '.' || part === '..')) {
		throw new Error('The reconciler returned an unsafe file path.');
	}
	return normalized;
}

function resolveInside(root: string, path: string): string {
	const target = resolve(root, normalizePath(path));
	const child = relative(root, target);
	if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
		throw new Error('The reconciler returned a path outside its workspace.');
	}
	return target;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyStrings(value: unknown, field: string): string[] {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string' && entry.trim().length > 0)) {
		throw new Error(`The reconciler returned invalid ${field}.`);
	}
	return value.map((entry) => entry.trim());
}

function position(value: unknown): { line: number; column: number } {
	if (!isRecord(value) || !Number.isInteger(value.line) || Number(value.line) < 1 ||
		!Number.isInteger(value.column) || Number(value.column) < 0) {
		throw new Error('The reconciler returned an invalid mapping position.');
	}
	return { line: Number(value.line), column: Number(value.column) };
}

function range(value: unknown): ProposedSourceMapping['specification'] {
	if (!isRecord(value)) throw new Error('The reconciler returned an invalid mapping range.');
	return { from: position(value.from), to: position(value.to) };
}

function mapping(value: unknown): ProposedSourceMapping {
	if (!isRecord(value) || typeof value.specificationPath !== 'string' || typeof value.sourcePath !== 'string' ||
		!Array.isArray(value.source) || value.source.length === 0) {
		throw new Error('The reconciler returned an invalid source mapping.');
	}
	if (Number.isInteger(value.specificationLine) && Number(value.specificationLine) >= 1 &&
		value.source.every((entry) => isRecord(entry) && Number.isInteger(entry.fromLine) && Number(entry.fromLine) >= 1 &&
			Number.isInteger(entry.toLine) && Number(entry.toLine) >= 1)) {
		const specificationLine = Number(value.specificationLine);
		return {
			specificationPath: normalizePath(value.specificationPath),
			sourcePath: normalizePath(value.sourcePath),
			specification: {
				from: { line: specificationLine, column: 0 },
				to: { line: specificationLine, column: 0 }
			},
			source: value.source.map((entry) => {
				const lineRange = entry as { fromLine: number; toLine: number };
				return {
					from: { line: lineRange.fromLine, column: 0 },
					to: { line: lineRange.toLine, column: 0 }
				};
			})
		};
	}
	return {
		specificationPath: normalizePath(value.specificationPath),
		sourcePath: normalizePath(value.sourcePath),
		specification: range(value.specification),
		source: value.source.map(range)
	};
}

function balancedJsonObjects(value: string): string[] {
	const objects: string[] = [];
	for (let start = 0; start < value.length; start += 1) {
		if (value[start] !== '{') continue;
		let depth = 0;
		let quoted = false;
		let escaped = false;
		for (let index = start; index < value.length; index += 1) {
			const character = value[index];
			if (quoted) {
				if (escaped) escaped = false;
				else if (character === '\\') escaped = true;
				else if (character === '"') quoted = false;
				continue;
			}
			if (character === '"') quoted = true;
			else if (character === '{') depth += 1;
			else if (character === '}' && --depth === 0) {
				objects.push(value.slice(start, index + 1));
				start = index;
				break;
			}
		}
	}
	return objects;
}

function jsonCandidates(value: string): string[] {
	const trimmed = value.trim();
	const fenced = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)].map((match) => match[1].trim());
	return [...new Set([trimmed, ...balancedJsonObjects(trimmed), ...fenced])];
}

function validateReconciliationValue(parsed: unknown): ModelReconciliation {
	if (!isRecord(parsed) || typeof parsed.summary !== 'string' || !parsed.summary.trim() ||
		typeof parsed.commitMessage !== 'string' || !parsed.commitMessage.trim() ||
		typeof parsed.commitDescription !== 'string' || !parsed.commitDescription.trim() ||
		!Array.isArray(parsed.operations)) {
		throw new Error('The reconciler returned an invalid proposal.');
	}
	const commitMessage = parsed.commitMessage.trim();
	if (commitMessage.includes('\n') || commitMessage.includes('\r') || commitMessage.length > 72) {
		throw new Error('The reconciler returned an invalid commit message.');
	}
	const operations = parsed.operations.map((value): ModelFileOperation => {
		if (!isRecord(value) || !['create', 'modify', 'rename', 'delete'].includes(String(value.kind)) ||
			typeof value.path !== 'string') {
			throw new Error('The reconciler returned an invalid file operation.');
		}
		const kind = value.kind as ProposalOperationKind;
		const operation: ModelFileOperation = { kind, path: normalizePath(value.path) };
		if (value.oldPath !== undefined) {
			if (typeof value.oldPath !== 'string') throw new Error('The reconciler returned an invalid rename path.');
			operation.oldPath = normalizePath(value.oldPath);
		}
		if (value.content !== undefined) {
			if (typeof value.content !== 'string') throw new Error('The reconciler returned invalid file content.');
			operation.content = value.content;
		}
		if ((kind === 'create' || kind === 'modify') && operation.content === undefined) {
			throw new Error(`${kind} operations must include complete file content.`);
		}
		if (kind === 'rename' && !operation.oldPath) throw new Error('Rename operations must include oldPath.');
		if (kind !== 'rename' && operation.oldPath) throw new Error('Only rename operations may include oldPath.');
		if (kind === 'delete' && operation.content !== undefined) throw new Error('Delete operations cannot include content.');
		return operation;
	});
	return {
		summary: parsed.summary.trim(),
		commitMessage,
		commitDescription: parsed.commitDescription.trim(),
		assumptions: nonEmptyStrings(parsed.assumptions, 'assumptions'),
		warnings: nonEmptyStrings(parsed.warnings, 'warnings'),
		operations,
		mappings: []
	};
}

export function parseReconciliationResponse(value: string): ModelReconciliation {
	if (Buffer.byteLength(value, 'utf8') > MAX_MODEL_RESPONSE_BYTES) {
		throw new Error('The reconciler response was too large.');
	}
	let validationError: unknown;
	for (const candidate of jsonCandidates(value)) {
		let parsed: unknown;
		try { parsed = JSON.parse(candidate); } catch { continue; }
		try { return validateReconciliationValue(parsed); }
		catch (error) { validationError = error; }
	}
	if (validationError) throw validationError;
	throw new Error('The reconciler returned malformed JSON.');
}

async function promptWithTimeout(session: AgentSession, prompt: string): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			void session.abort().catch(() => undefined);
			reject(new Error('Reconciliation timed out.'));
		}, RECONCILIATION_TIMEOUT_MS);
	});
	try { await Promise.race([session.prompt(prompt), timeout]); }
	finally { if (timer) clearTimeout(timer); }
	throwOnInferenceError(session);
}

function throwOnInferenceError(session: AgentSession): void {
	const last = session.messages.findLast((message) => message.role === 'assistant');
	if (last?.role !== 'assistant' || last.stopReason !== 'error') return;
	throw new Error(`The model request failed: ${last.errorMessage ?? 'the provider returned an error without details.'}`);
}

function correctionPrompt(error: unknown): string {
	return `Your previous response could not be accepted because ${error instanceof Error ? error.message : 'it was invalid'}

Return the complete reconciliation proposal again as exactly one valid JSON object. Do not include commentary, analysis, or Markdown fences. Preserve the required summary, commitMessage, commitDescription, assumptions, warnings, and operations with complete file content.`;
}

function mappingResponseContract(coverage: string, sourceState: string): string {
	return `Return only one valid JSON object:
{
  "mappings": [
    {
      "specificationPath": "hz/example.hz",
      "sourcePath": "src/example.ts",
      "specificationLine": 1,
      "source": [{ "fromLine": 1, "toLine": 3 }]
    }
  ]
}

Rules:
- Cover ${coverage}.
- Return at least one mapping entry per non-empty specification line, using a separate entry for each source file.
- Never return a mapping entry for a blank specification line.
- Count specification lines from the complete content below, including leading blank lines.
- Source ranges use inclusive, 1-based fromLine and toLine values.
- A specification line may map to multiple source ranges and multiple source files.
- Return only line numbers; do not count or return columns.
- Map each specification line to the smallest source range or ranges directly responsible for implementing it.
- Do not map an entire function, class, or module when narrower statements implement the line.
- Only when a specification line is descriptive rather than directly executable, map it to the closest enclosing implementation declaration.
- Use only line numbers that exist in the authoritative specification and ${sourceState}.`;
}

export function buildMappingPrompt(snapshot: ReconciliationSnapshot, proposal: ModelReconciliation): string {
	const specifications = snapshot.specifications.flatMap(({ change, content }) => content === null ? [] : [{
		path: change.path,
		content
	}]);
	const proposedSources = proposal.operations.flatMap((operation) =>
		operation.kind !== 'delete' && operation.content !== undefined
			? [{ path: operation.path, content: operation.content }]
			: []
	);
	const operations = proposal.operations.map(({ content: _content, ...operation }) => operation);
	return `Now return source mappings for the proposed synchronized result. Do not propose or discuss source edits in this response.

The complete changed specifications and complete proposed source files below are authoritative. Preserve their exact line numbering, including every leading and interior blank line. For source files not included below, inspect the repository as needed. Also inspect existing artifacts beneath .huzzah/generated: when a proposed source operation affects a file mapped by an unchanged specification, return refreshed mappings for that specification too.

${mappingResponseContract('every non-empty line of every changed specification', 'resulting source')}

<mapping-context-json>
${JSON.stringify({ specifications, operations, proposedSources }, null, 2)}
</mapping-context-json>`;
}

export function buildMappingRegenerationPrompt(specificationPath: string, specification: string): string {
	return `Regenerate source mappings for the complete specification below. Do not propose, modify, or discuss source edits.

Inspect the current repository and the existing artifact beneath .huzzah/generated to find the source files that implement this specification. Treat existing mappings only as clues and independently verify the smallest responsible ranges. The complete specification below is authoritative. Preserve its exact line numbering, including every leading and interior blank line.

${mappingResponseContract('every non-empty line of the specification', 'current source')}

<mapping-context-json>
${JSON.stringify({ specifications: [{ path: specificationPath, content: specification }] }, null, 2)}
</mapping-context-json>`;
}

function parseMappingResponse(value: string): ProposedSourceMapping[] {
	if (Buffer.byteLength(value, 'utf8') > MAX_MODEL_RESPONSE_BYTES) throw new Error('The mapping response was too large.');
	let validationError: unknown;
	for (const candidate of jsonCandidates(value)) {
		let parsed: unknown;
		try { parsed = JSON.parse(candidate); } catch { continue; }
		try {
			if (!isRecord(parsed) || !Array.isArray(parsed.mappings)) throw new Error('The mapper returned an invalid response.');
			return parsed.mappings.map(mapping);
		} catch (error) { validationError = error; }
	}
	if (validationError) throw validationError;
	throw new Error('The mapper returned malformed JSON.');
}

export function buildReconciliationPrompt(snapshot: ReconciliationSnapshot): string {
	return `The user edited pseudocode in one or more .hz files. Synchronize those expressed changes to the actual source code in this repository.

Inspect the current repository using your read, grep, find, and ls tools. The current working tree is the implementation baseline, including existing staged and unstaged edits. Preserve existing behavior unless a changed specification explicitly changes or removes it. Do not modify any files. Return the edits you would make.

Return only one valid JSON object with this exact shape. Do not include commentary, analysis, or Markdown fences:
{
  "summary": "concise review summary",
  "commitMessage": "Short imperative subject",
  "commitDescription": "A fuller explanation of what changed and why.",
  "assumptions": ["meaningful assumption"],
  "warnings": ["review warning"],
  "operations": [
    { "kind": "create|modify|rename|delete", "path": "relative/path", "oldPath": "rename only", "content": "complete resulting UTF-8 content for create/modify and optional rename edits" }
  ]
}

Rules:
- Make commitMessage an imperative commit subject of at most 72 characters with no trailing period.
- Make commitDescription one to three useful sentences that add detail rather than repeating commitMessage.
- Read every changed specification and inspect the source that currently implements it before deciding what to change.
- Every operation is relative to the current working tree.
- Propose source operations only. Never target specifications, .git, ignored files, .huzzah/config.json, or .huzzah/generated.
- Use repository-relative forward-slash paths. Never use absolute paths or .. segments.
- For create and modify, return the complete resulting text, not a patch.
- A rename may include content only when the renamed file also changes.
- Return an empty operations array when source is already consistent.
- Deleting an implementation file is appropriate only when the changed specifications explicitly remove the entire behavior implemented by that file.

Changed specifications and their Git diffs:
${JSON.stringify({
		specifications: snapshot.specifications
	}, null, 2)}`;
}

export class AgentReconciliationRunner implements ReconciliationRunner {
	private readonly sessionSettings: AgentSessionSettings;

	constructor(
		sessionSettings: AgentSessionSettings = async () => ({ thinkingLevel: 'low' })
	) {
		this.sessionSettings = sessionSettings;
	}

	async run(repositoryPath: string, snapshot: ReconciliationSnapshot): Promise<ReconciliationRunResult> {
		let session: AgentSession | undefined;
		try {
			({ session } = await createAgentSession({
				...await this.sessionSettings('reconciliation', repositoryPath),
				cwd: repositoryPath,
				tools: ['read', 'grep', 'find', 'ls'],
				sessionManager: SessionManager.inMemory(repositoryPath)
			}));
			await promptWithTimeout(session, buildReconciliationPrompt(snapshot));
			let output = session.getLastAssistantText();
			if (!output) throw new Error('The reconciler returned no proposal.');
			if (!session.model) throw new Error('No inference model is configured.');
			let proposal: ModelReconciliation;
			try {
				proposal = parseReconciliationResponse(output);
			} catch (error) {
				await promptWithTimeout(session, correctionPrompt(error));
				output = session.getLastAssistantText();
				if (!output) throw new Error('The reconciler returned no corrected proposal.');
				proposal = parseReconciliationResponse(output);
			}
			await promptWithTimeout(session, buildMappingPrompt(snapshot, proposal));
			const mappingOutput = session.getLastAssistantText();
			if (!mappingOutput) throw new Error('The mapper returned no response.');
			proposal.mappings = parseMappingResponse(mappingOutput);
			const stats = session.getSessionStats();
			return {
				...proposal,
				model: { provider: session.model.provider, id: session.model.id },
				usage: {
					tokens: { total: stats.tokens.total, input: stats.tokens.input, output: stats.tokens.output },
					estimatedCostUsd: stats.cost
				}
			};
		} finally {
			session?.dispose();
		}
	}
}

export class AgentMappingRunner implements MappingRunner {
	private readonly sessionSettings: AgentSessionSettings;

	constructor(
		sessionSettings: AgentSessionSettings = async () => ({ thinkingLevel: 'low' })
	) {
		this.sessionSettings = sessionSettings;
	}

	async run(repositoryPath: string, specificationPath: string, specification: string): Promise<MappingRunResult> {
		let session: AgentSession | undefined;
		try {
			({ session } = await createAgentSession({
				...await this.sessionSettings('mapping', repositoryPath),
				cwd: repositoryPath,
				tools: ['read', 'grep', 'find', 'ls'],
				sessionManager: SessionManager.inMemory(repositoryPath)
			}));
			await promptWithTimeout(session, buildMappingRegenerationPrompt(specificationPath, specification));
			const output = session.getLastAssistantText();
			if (!output) throw new Error('The mapper returned no response.');
			if (!session.model) throw new Error('No inference model is configured.');
			const stats = session.getSessionStats();
			return {
				mappings: parseMappingResponse(output),
				model: { provider: session.model.provider, id: session.model.id },
				usage: {
					tokens: { total: stats.tokens.total, input: stats.tokens.input, output: stats.tokens.output },
					estimatedCostUsd: stats.cost
				}
			};
		} finally {
			session?.dispose();
		}
	}
}

export class ReconciliationService {
	private readonly activity = new Map<string, RepositoryActivity>();
	// Bumped by rejectAll. Work that awaits the model compares it afterwards to learn it was cancelled.
	private generation = 0;
	private readonly runner: ReconciliationRunner;
	private readonly temporaryParent: string;
	private readonly gitExecutable: string;
	private readonly highlighter: ProposalHighlighter;
	private readonly approvalHooks: ApprovalTransactionHooks;
	private readonly mappingRunner: MappingRunner;

	constructor(
		runner: ReconciliationRunner = new AgentReconciliationRunner(),
		temporaryParent = tmpdir(),
		gitExecutable = 'git',
		highlighter: ProposalHighlighter = new HighlightingService(),
		approvalHooks: ApprovalTransactionHooks = {},
		mappingRunner: MappingRunner = new AgentMappingRunner()
	) {
		this.runner = runner;
		this.temporaryParent = temporaryParent;
		this.gitExecutable = gitExecutable;
		this.highlighter = highlighter;
		this.approvalHooks = approvalHooks;
		this.mappingRunner = mappingRunner;
	}

	async regenerateMappings(
		repositoryPath: string,
		specDirectory: string,
		specificationPath: string
	): Promise<RegenerateMappingsResult> {
		const current = this.activity.get(repositoryPath);
		if (current) {
			throw new Error(current.kind === 'mapping'
				? 'Mappings are already being regenerated.'
				: 'Finish or reject the current synchronization before regenerating mappings.');
		}
		const generation = this.generation;
		const run: RepositoryActivity = { kind: 'mapping' };
		this.activity.set(repositoryPath, run);
		try {
			const normalizedPath = normalizePath(specificationPath);
			if (normalizedPath !== specificationPath || !normalizedPath.startsWith(`${specDirectory}/`) || !normalizedPath.endsWith('.hz')) {
				throw new Error('Mappings can be regenerated only for a configured specification file.');
			}
			const specification = new TextDecoder('utf-8', { fatal: true }).decode(
				await readFile(resolveInside(repositoryPath, specificationPath))
			);
			const specificationHash = hashGeneratedText(specification);
			const sourceHashes = await this.captureMappingSourceHashes(repositoryPath, specDirectory);
			const generated = await this.mappingRunner.run(repositoryPath, specificationPath, specification);
			if (generation !== this.generation) {
				throw new Error('Mapping regeneration was cancelled. No mappings were changed.');
			}
			const currentSpecification = new TextDecoder('utf-8', { fatal: true }).decode(
				await readFile(resolveInside(repositoryPath, specificationPath))
			);
			if (hashGeneratedText(currentSpecification) !== specificationHash) {
				throw new Error('The specification changed while mappings were being regenerated. No mappings were changed.');
			}
			await this.assertMappingSourcesUnchanged(repositoryPath, sourceHashes, generated.mappings);
			const result = await this.validateAndGroupMappings(
				repositoryPath,
				specDirectory,
				generated.mappings,
				new Set([specificationPath])
			);
			if (result.warnings.length > 0) {
				throw new Error(`${result.warnings[0]} Existing mappings were preserved.`);
			}
			const specificationLines = currentSpecification.replace(/\r\n?/g, '\n').split('\n');
			const regeneratedMappings = result.mappings.get(specificationPath) ?? [];
			if (regeneratedMappings.some(({ mappings }) => mappings.some(({ specification }) =>
				specification.from.line !== specification.to.line ||
				!specificationLines[specification.from.line - 1]?.trim()
			))) {
				throw new Error('The mapper returned a coarse or blank-line specification range. Existing mappings were preserved.');
			}
			const existing = await loadGeneratedMetadata(repositoryPath, specificationPath);
			const marks = existing.highlighting.status === 'current' ? existing.highlighting.marks : undefined;
			const metadata = await persistGeneratedArtifact(
				repositoryPath,
				specificationPath,
				regeneratedMappings,
				marks,
				specificationHash
			);
			return { metadata, model: generated.model, usage: generated.usage };
		} finally {
			if (this.activity.get(repositoryPath) === run) this.activity.delete(repositoryPath);
		}
	}

	hasActiveSynchronization(repositoryPath: string): boolean {
		const kind = this.activity.get(repositoryPath)?.kind;
		return kind === 'generating' || kind === 'proposed';
	}

	private proposalFor(repositoryPath: string, proposalId: string): ActiveProposal | undefined {
		const current = this.activity.get(repositoryPath);
		return current?.kind === 'proposed' && current.proposal.proposal.id === proposalId ? current.proposal : undefined;
	}

	private assertReady(active: ActiveProposal): void {
		if (active.phase.kind === 'ready') return;
		throw new Error(active.phase.kind === 'approving'
			? 'This proposal is already being committed.'
			: 'Wait for proposal highlighting to finish.');
	}

	private async uninterruptible<T>(active: ActiveProposal, kind: UninterruptiblePhase, work: () => Promise<T>): Promise<T> {
		let settle!: () => void;
		active.phase = { kind, settled: new Promise<void>((resolve) => { settle = resolve; }) };
		try {
			return await work();
		} finally {
			active.phase = { kind: 'ready' };
			settle();
		}
	}

	private async captureMappingSourceHashes(repositoryPath: string, specDirectory: string): Promise<Map<string, string>> {
		const paths = (await this.git(repositoryPath, ['ls-files', '-co', '--exclude-standard', '-z']))
			.split('\0')
			.filter((path) => path && path !== CONFIG_PATH && path !== specDirectory &&
				!path.startsWith(`${specDirectory}/`) && path !== GENERATED_DIRECTORY &&
				!path.startsWith(`${GENERATED_DIRECTORY}/`));
		const hashes = new Map<string, string>();
		for (const path of paths) {
			const target = resolveInside(repositoryPath, path);
			const info = await lstat(target);
			if (info.isFile() && !info.isSymbolicLink()) hashes.set(path, sha256(await readFile(target)));
		}
		return hashes;
	}

	private async assertMappingSourcesUnchanged(
		repositoryPath: string,
		sourceHashes: Map<string, string>,
		mappings: ProposedSourceMapping[]
	): Promise<void> {
		for (const path of new Set(mappings.map((mapping) => mapping.sourcePath))) {
			const expected = sourceHashes.get(path);
			try {
				const target = resolveInside(repositoryPath, path);
				const info = await lstat(target);
				if (expected === undefined || !info.isFile() || info.isSymbolicLink() || sha256(await readFile(target)) !== expected) {
					throw new Error(`${path} changed while mappings were being regenerated. No mappings were changed.`);
				}
			} catch (error) {
				if (error instanceof Error && error.message.endsWith('No mappings were changed.')) throw error;
				throw new Error(`${path} changed while mappings were being regenerated. No mappings were changed.`);
			}
		}
	}

	async createProposal(
		repositoryPath: string,
		head: string,
		specDirectory: string,
		changes: SpecificationChange[]
	): Promise<ReconciliationProposal> {
		if (this.activity.get(repositoryPath)?.kind === 'mapping') {
			throw new Error('Wait for mapping regeneration to finish before starting synchronization.');
		}
		await this.rejectAll();
		if (this.activity.has(repositoryPath)) {
			throw new Error('Another operation started for this project. Try synchronizing again.');
		}
		const generation = this.generation;
		const run: RepositoryActivity = { kind: 'generating' };
		this.activity.set(repositoryPath, run);
		let root = '';
		try {
			await mkdir(this.temporaryParent, { recursive: true });
			root = await mkdtemp(join(this.temporaryParent, PROPOSAL_DIRECTORY_PREFIX));
			const baselinePath = join(root, 'baseline');
			const workspacePath = join(root, 'workspace');
			const reviewBasePath = join(root, 'head');
			await Promise.all([mkdir(baselinePath), mkdir(workspacePath), mkdir(reviewBasePath)]);
			const snapshot = await this.captureSnapshot(repositoryPath, head, specDirectory, changes, baselinePath, workspacePath);
			const highlightingPromise = this.generateHighlighting(repositoryPath, workspacePath, changes);
			const [generated, highlighting] = await Promise.all([
				this.runner.run(repositoryPath, snapshot),
				highlightingPromise
			]);
			if (generation !== this.generation) throw new Error('Synchronization was cancelled.');
			await this.materializeProposalContext(
				repositoryPath, head, baselinePath, workspacePath, specDirectory, changes, generated
			);
			await this.applyOperations(repositoryPath, baselinePath, workspacePath, specDirectory, generated.operations);
			const affectedSpecifications = await this.affectedSpecifications(
				baselinePath,
				workspacePath,
				specDirectory,
				changes,
				generated.operations
			);
			const mappingResult = await this.validateAndGroupMappings(
				workspacePath,
				specDirectory,
				generated.mappings,
				affectedSpecifications
			);
			await this.writeProposalMetadata(baselinePath, workspacePath, mappingResult.mappings, highlighting);
			await this.removeObsoleteArtifacts(workspacePath, changes);
			const sourceOperations = await Promise.all(generated.operations.map((operation, index) =>
				this.deriveOperation(repositoryPath, head, reviewBasePath, baselinePath, workspacePath, operation, index, false)
			));
			const metadataOperations = await this.deriveMetadataOperations(
				repositoryPath,
				head,
				reviewBasePath,
				baselinePath,
				workspacePath,
				[...affectedSpecifications, ...this.obsoleteSpecificationPaths(changes)],
				sourceOperations.length
			);
			const id = randomUUID();
			const highlightWarnings = highlighting
				.filter((result) => result.status === 'error')
				.map((result) => `Highlighting failed for ${result.specificationPath}: ${result.message}`);
			const proposal: ReconciliationProposal = {
				status: 'ready',
				id,
				capturedHead: head,
				summary: generated.summary,
				assumptions: generated.assumptions,
				warnings: [...generated.warnings, ...highlightWarnings, ...mappingResult.warnings],
				model: generated.model,
				reconciliationUsage: generated.usage,
				usage: this.combinedUsage(generated.usage, highlighting),
				commitMessage: generated.commitMessage,
				commitDescription: generated.commitDescription,
				operations: [...sourceOperations, ...metadataOperations],
				mappings: generated.mappings,
				highlighting
			};
			await this.captureRelevantHashes(repositoryPath, snapshot, proposal);
			const active: ActiveProposal = {
				repositoryPath, root, head, baselinePath, workspacePath, reviewBasePath, snapshot, proposal,
				phase: { kind: 'ready' }
			};
			await this.persistProposal(active);
			// A cancellation that arrived during the local work above already removed the directory.
			if (generation !== this.generation) throw new Error('Synchronization was cancelled.');
			this.activity.set(repositoryPath, { kind: 'proposed', proposal: active });
			return proposal;
		} catch (error) {
			if (this.activity.get(repositoryPath) === run) this.activity.delete(repositoryPath);
			if (root) await rm(root, { recursive: true, force: true });
			throw error;
		}
	}

	async approve(
		repositoryPath: string,
		proposalId: string,
		commitMessage = '',
		commitDescription = ''
	): Promise<ApproveSynchronizationResult> {
		const active = this.proposalFor(repositoryPath, proposalId);
		if (!active) throw new Error('The reconciliation proposal is no longer available.');
		this.assertReady(active);
		const subject = commitMessage.trim();
		if (!subject) throw new Error('A commit message is required.');
		if (subject.includes('\n') || subject.includes('\r')) throw new Error('The commit subject must be a single line.');
		if (Buffer.byteLength(subject) > 512 || Buffer.byteLength(commitDescription) > 64 * 1024) {
			throw new Error('The commit message is too large.');
		}
		return this.uninterruptible(active, 'approving', () => this.commitProposal(active, subject, commitDescription));
	}

	private async commitProposal(
		active: ActiveProposal,
		subject: string,
		commitDescription: string
	): Promise<ApproveSynchronizationResult> {
		const repositoryPath = active.repositoryPath;
		const paths = this.synchronizedPaths(active);
		const relevantPaths = this.relevantPaths(active, paths);
		const staleReasons = await this.stalenessReasons(active, relevantPaths);
		if (staleReasons.length > 0) return this.staleResult(active, staleReasons);

		const ref = (await this.git(repositoryPath, ['symbolic-ref', '-q', 'HEAD'])).trim();
		if (!ref.startsWith('refs/heads/')) throw new Error('Committing requires an attached local branch.');
		const commit = await this.buildApprovalCommit(active, paths, subject, commitDescription);

		const finalStaleReasons = await this.stalenessReasons(active, relevantPaths);
		if (finalStaleReasons.length > 0) return this.staleResult(active, finalStaleReasons);

		// How far the transaction got, which is exactly what a rollback has to undo.
		let stage: 'applying-files' | 'index-backed-up' | 'ref-updated' = 'applying-files';
		let liveIndexPath = '';
		const indexBackupPath = join(active.root, 'live-index-backup');
		const transaction: ApprovalTransaction = { originals: new Map(), temporaries: new Set() };
		try {
			await this.applyReviewedPaths(active, paths, transaction);
			liveIndexPath = resolve(repositoryPath, (await this.git(repositoryPath, ['rev-parse', '--git-path', 'index'])).trim());
			await copyFile(liveIndexPath, indexBackupPath);
			stage = 'index-backed-up';
			await this.approvalHooks.beforeRefUpdate?.();
			await this.git(repositoryPath, ['update-ref', ref, commit, active.head]);
			stage = 'ref-updated';
			await this.git(repositoryPath, ['reset', '--quiet', commit, '--', ...paths]);
			await this.approvalHooks.afterRefUpdate?.();
		} catch (error) {
			let rollbackError: unknown;
			try {
				if (stage === 'ref-updated') await this.git(repositoryPath, ['update-ref', ref, active.head, commit]);
				if (stage !== 'applying-files') await copyFile(indexBackupPath, liveIndexPath);
				await this.rollbackReviewedPaths(active, paths, transaction);
			} catch (failure) {
				rollbackError = failure;
			}
			if (rollbackError) {
				throw new Error(`Approval failed and rollback was incomplete: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`, { cause: error });
			}
			throw error;
		}

		this.activity.delete(repositoryPath);
		await rm(active.root, { recursive: true, force: true }).catch(() => undefined);
		return { status: 'committed', commit };
	}

	private async buildApprovalCommit(
		active: ActiveProposal,
		paths: string[],
		subject: string,
		commitDescription: string
	): Promise<string> {
		const indexPath = join(active.root, 'approval.index');
		await rm(indexPath, { force: true });
		const gitEnvironment = {
			...process.env,
			GIT_INDEX_FILE: indexPath,
			GIT_WORK_TREE: await this.buildSyncCommitWorktree(active, paths)
		};
		await this.gitWithOptions(active.repositoryPath, ['read-tree', active.head], { env: gitEnvironment });
		if (paths.length > 0) {
			await this.gitWithOptions(active.repositoryPath, ['add', '-f', '-A', '--', ...paths], { env: gitEnvironment });
		}
		const tree = (await this.gitWithOptions(active.repositoryPath, ['write-tree'], { env: gitEnvironment })).trim();
		const body = commitDescription.trim();
		const trailers = this.usageTrailers(active.proposal);
		const message = `${[subject, body, trailers].filter(Boolean).join('\n\n')}\n`;
		const messagePath = join(active.root, 'commit-message.txt');
		await writeFile(messagePath, message, 'utf8');
		return (await this.gitWithOptions(active.repositoryPath, ['commit-tree', tree, '-p', active.head, '-F', messagePath])).trim();
	}

	private async buildSyncCommitWorktree(active: ActiveProposal, paths: string[]): Promise<string> {
		const root = join(active.root, 'sync-commit-worktree');
		await rm(root, { recursive: true, force: true });
		await mkdir(root);
		const authoritativePaths = new Set(active.snapshot.specifications.flatMap(({ change }) =>
			change.kind === 'renamed' ? [change.oldPath, change.path] : [change.path]
		));
		for (const operation of active.proposal.operations) {
			if (!operation.generatedMetadata) continue;
			authoritativePaths.add(operation.path);
			if (operation.oldPath) authoritativePaths.add(operation.oldPath);
		}
		for (const path of paths) {
			const [head, baseline, proposed] = await Promise.all([
				this.headFile(active.repositoryPath, active.head, path),
				this.optionalFile(resolveInside(active.baselinePath, path)),
				this.optionalFile(resolveInside(active.workspacePath, path))
			]);
			const content = authoritativePaths.has(path)
				? proposed
				: await this.syncOnlyContent(active, path, head, baseline, proposed);
			if (content !== null) {
				const target = resolveInside(root, path);
				await mkdir(join(target, '..'), { recursive: true });
				await writeFile(target, content);
			}
		}
		return root;
	}

	private async syncOnlyContent(
		active: ActiveProposal,
		path: string,
		head: Buffer | null,
		baseline: Buffer | null,
		proposed: Buffer | null
	): Promise<Buffer | null> {
		if (baseline !== null && proposed !== null && baseline.equals(proposed)) return head;
		if (baseline === null && proposed === null) return head;
		if (baseline === null) {
			if (head !== null) throw new Error(`Cannot commit the synchronization of ${path} without also committing manual edits to it. Commit or discard those edits and synchronize again.`);
			return proposed;
		}
		if (proposed === null) {
			if (head?.equals(baseline)) return null;
			throw new Error(`Cannot commit the deletion of ${path} without also committing manual edits to it. Commit or discard those edits and synchronize again.`);
		}
		if (head === null) throw new Error(`Cannot commit the synchronization of ${path} without also committing manual edits to it. Commit or discard those edits and synchronize again.`);
		if (head.equals(baseline)) return proposed;
		const mergeRoot = join(active.root, 'sync-merge');
		await mkdir(mergeRoot, { recursive: true });
		const token = randomUUID();
		const headPath = join(mergeRoot, `${token}-head`);
		const baselinePath = join(mergeRoot, `${token}-baseline`);
		const proposedPath = join(mergeRoot, `${token}-proposed`);
		await Promise.all([
			writeFile(headPath, head),
			writeFile(baselinePath, baseline),
			writeFile(proposedPath, proposed)
		]);
		try {
			const result = await execFileAsync(this.gitExecutable, ['merge-file', '-p', '--', headPath, baselinePath, proposedPath], {
				encoding: null, maxBuffer: 32 * 1024 * 1024, timeout: 30_000, windowsHide: true
			});
			return Buffer.from(result.stdout);
		} catch (error) {
			const code = (error as CommandFailure).code;
			if (typeof code === 'number' && code >= 1 && code <= 127) {
				throw new Error(`The synchronization of ${path} overlaps manual edits to it. Commit or discard those edits and synchronize again.`);
			}
			throw error;
		}
	}

	private async optionalFile(path: string): Promise<Buffer | null> {
		try { return await readFile(path); }
		catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; else throw error; }
	}

	private async headFile(repositoryPath: string, head: string, path: string): Promise<Buffer | null> {
		try { return await this.gitBytes(repositoryPath, ['show', `${head}:${path}`]); }
		catch (error) { if ((error as CommandFailure).code === 128) return null; else throw error; }
	}

	private synchronizedPaths(active: ActiveProposal): string[] {
		const paths = new Set<string>();
		for (const { change } of active.snapshot.specifications) {
			paths.add(change.path);
			if (change.kind === 'renamed') paths.add(change.oldPath);
		}
		for (const operation of active.proposal.operations) {
			paths.add(operation.path);
			if (operation.oldPath) paths.add(operation.oldPath);
		}
		return [...paths].sort();
	}

	private relevantPaths(active: ActiveProposal, synchronizedPaths: string[]): string[] {
		return [...new Set([
			...synchronizedPaths,
			...active.proposal.mappings.flatMap((mapping) => [mapping.specificationPath, mapping.sourcePath]),
			...active.proposal.highlighting.map((result) => result.specificationPath)
		])].sort();
	}

	private staleResult(active: ActiveProposal, reasons: string[]): Extract<ApproveSynchronizationResult, { status: 'stale' }> {
		return {
			status: 'stale',
			id: active.proposal.id,
			capturedHead: active.head,
			title: 'Proposal is stale',
			message: 'The project changed after this proposal was prepared. Reject it and synchronize again.',
			reasons
		};
	}

	private async stalenessReasons(active: ActiveProposal, paths: string[]): Promise<string[]> {
		const reasons: string[] = [];
		try {
			const [head, worktree, gitDirectory] = await Promise.all([
				this.git(active.repositoryPath, ['rev-parse', '--verify', 'HEAD']).then((value) => value.trim()),
				realpath(active.repositoryPath),
				this.git(active.repositoryPath, ['rev-parse', '--absolute-git-dir']).then((value) => realpath(value.trim()))
			]);
			if (head !== active.head) reasons.push('HEAD changed.');
			if (worktree !== active.snapshot.repositoryIdentity.worktree || gitDirectory !== active.snapshot.repositoryIdentity.gitDirectory) {
				reasons.push('The project identity changed.');
			}
		} catch {
			reasons.push('The project or HEAD is no longer available.');
		}

		try {
			const config = await readFile(resolveInside(active.repositoryPath, CONFIG_PATH));
			if (sha256(config) !== active.snapshot.config.hash) reasons.push(`${CONFIG_PATH} changed.`);
		} catch {
			reasons.push(`${CONFIG_PATH} is no longer readable.`);
		}

		for (const path of paths) {
			const expected = active.snapshot.fileHashes[path];
			const target = resolveInside(active.repositoryPath, path);
			try {
				const info = await lstat(target);
				if (!info.isFile() || info.isSymbolicLink()) {
					reasons.push(`${path} changed type.`);
					continue;
				}
				if (expected === undefined || expected === null || sha256(await readFile(target)) !== expected) reasons.push(`${path} changed.`);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
					if (expected !== undefined && expected !== null) reasons.push(`${path} was deleted.`);
				} else reasons.push(`${path} is no longer readable.`);
			}
		}
		return [...new Set(reasons)];
	}

	private async applyReviewedPaths(active: ActiveProposal, paths: string[], transaction: ApprovalTransaction): Promise<void> {
		const backupRoot = join(active.root, 'approval-backup');
		await rm(backupRoot, { recursive: true, force: true });
		await mkdir(backupRoot);
		const originals = transaction.originals;
		const prepared = new Map<string, string>();
		const reviewedModes = new Map<string, number>();

		// Validate the complete set before placing transaction files in the worktree.
		for (const path of paths) {
			const target = resolveInside(active.repositoryPath, path);
			try {
				const info = await lstat(target);
				if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Cannot approve over unsupported path ${path}.`);
				originals.set(path, { exists: true, mode: info.mode });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				originals.set(path, { exists: false });
			}

			const reviewed = resolveInside(active.workspacePath, path);
			try {
				const info = await lstat(reviewed);
				if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Reviewed path ${path} is unsupported.`);
				reviewedModes.set(path, info.mode);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
		}

		for (const path of paths) {
			const original = originals.get(path)!;
			if (original.exists) {
				await this.copySnapshotFile(resolveInside(active.repositoryPath, path), resolveInside(backupRoot, path));
			}
		}

		for (const path of paths) {
			const target = resolveInside(active.repositoryPath, path);
			const original = originals.get(path)!;
			const reviewedMode = reviewedModes.get(path);
			if (reviewedMode !== undefined) {
				await mkdir(join(target, '..'), { recursive: true });
				const temporary = join(target, `..`, `.huzzah-approval-${randomUUID()}`);
				await copyFile(resolveInside(active.workspacePath, path), temporary);
				await chmod(temporary, reviewedMode);
				prepared.set(path, temporary);
				transaction.temporaries.add(temporary);
			}
		}

		for (const path of paths) {
			const target = resolveInside(active.repositoryPath, path);
			const temporary = prepared.get(path);
			if (temporary) {
				await rename(temporary, target);
				transaction.temporaries.delete(temporary);
			}
			else await unlink(target).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== 'ENOENT') throw error;
			});
		}
	}

	private async rollbackReviewedPaths(active: ActiveProposal, paths: string[], transaction: ApprovalTransaction): Promise<void> {
		const originals = transaction.originals;
		for (const temporary of transaction.temporaries) {
			await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== 'ENOENT') throw error;
			});
		}
		const backupRoot = join(active.root, 'approval-backup');
		for (const path of paths) {
			const original = originals.get(path);
			if (!original) continue;
			const target = resolveInside(active.repositoryPath, path);
			if (!original.exists) {
				await unlink(target).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== 'ENOENT') throw error;
				});
				continue;
			}
			await mkdir(join(target, '..'), { recursive: true });
			const temporary = join(target, `..`, `.huzzah-rollback-${randomUUID()}`);
			await copyFile(resolveInside(backupRoot, path), temporary);
			if (original.mode !== undefined) await chmod(temporary, original.mode);
			await rename(temporary, target);
		}
	}

	async reject(repositoryPath: string, proposalId: string): Promise<void> {
		for (;;) {
			const active = this.proposalFor(repositoryPath, proposalId);
			if (!active) return;
			if (active.phase.kind === 'approving') {
				throw new Error('This proposal is being committed and can no longer be rejected.');
			}
			if (active.phase.kind === 'applying-highlighting') {
				await active.phase.settled;
				continue;
			}
			this.activity.delete(repositoryPath);
			await rm(active.root, { recursive: true, force: true });
			return;
		}
	}

	async retryHighlighting(repositoryPath: string, proposalId: string, specificationPath: string): Promise<ReconciliationProposal> {
		const active = this.proposalFor(repositoryPath, proposalId);
		if (!active) throw new Error('The reconciliation proposal is no longer available.');
		this.assertReady(active);
		const status = active.proposal.highlighting.find((result) => result.specificationPath === specificationPath);
		if (!status || status.status !== 'error') throw new Error('That specification does not have failed proposal highlighting.');
		active.phase = { kind: 'generating-highlighting' };
		let generated: GeneratedHighlighting;
		try {
			const text = new TextDecoder('utf-8', { fatal: true }).decode(
				await readFile(resolveInside(active.workspacePath, specificationPath))
			);
			generated = await this.highlighter.generate(text, active.repositoryPath);
		} catch (error) {
			active.phase = { kind: 'ready' };
			throw error;
		}
		// The proposal may have been rejected while the model was working.
		if (this.proposalFor(repositoryPath, proposalId) !== active) {
			throw new Error('The reconciliation proposal is no longer available.');
		}
		return this.uninterruptible(active, 'applying-highlighting', () =>
			this.applyRetriedHighlighting(active, specificationPath, generated));
	}

	private async applyRetriedHighlighting(
		active: ActiveProposal,
		specificationPath: string,
		generated: GeneratedHighlighting
	): Promise<ReconciliationProposal> {
		await persistGeneratedHighlighting(active.workspacePath, specificationPath, generated.marks);
		const artifactPath = generatedArtifactPath(specificationPath);
		const retained = active.proposal.operations.filter((operation) => operation.path !== artifactPath);
		const refreshed = await this.deriveMetadataOperations(
			active.repositoryPath,
			active.head,
			active.reviewBasePath,
			active.baselinePath,
			active.workspacePath,
			[specificationPath],
			retained.length
		);
		active.proposal = {
			...active.proposal,
			warnings: active.proposal.warnings.filter((warning) => !warning.startsWith(`Highlighting failed for ${specificationPath}:`)),
			usage: this.combinedUsage(active.proposal.usage, [{
				specificationPath,
				status: 'complete',
				marks: generated.marks,
				model: generated.model,
				usage: generated.usage
			}]),
			operations: [...retained, ...refreshed],
			highlighting: active.proposal.highlighting.map((result) => result.specificationPath === specificationPath ? ({
				specificationPath,
				status: 'complete',
				marks: generated.marks,
				model: generated.model,
				usage: generated.usage
			}) : result)
		};
		await this.persistProposal(active);
		return active.proposal;
	}

	async getActiveProposal(repositoryPath: string): Promise<ReviewProposal | null> {
		const current = this.activity.get(repositoryPath);
		// Only an idle repository can have a proposal left on disk by an earlier session.
		const active = current?.kind === 'proposed' ? current.proposal
			: current ? undefined : await this.restoreProposal(repositoryPath);
		if (!active) return null;
		const reasons = await this.stalenessReasons(active, this.relevantPaths(active, this.synchronizedPaths(active)));
		return reasons.length > 0 ? this.staleResult(active, reasons) : active.proposal;
	}

	async rejectAll(): Promise<void> {
		// Cancels generation and mapping runs now; each notices once its model call returns.
		this.generation += 1;
		const settling = [...this.activity.values()].flatMap((current) =>
			current.kind === 'proposed' && 'settled' in current.proposal.phase ? [current.proposal.phase.settled] : []);
		// An approval either commits, which removes its proposal, or rolls back to ready.
		if (settling.length > 0) await Promise.all(settling);
		const proposals: ActiveProposal[] = [];
		for (const [repositoryPath, current] of this.activity) {
			// A mapping run holds its entry until it stops, so nothing starts beside it.
			if (current.kind === 'mapping') continue;
			if (current.kind === 'proposed') proposals.push(current.proposal);
			this.activity.delete(repositoryPath);
		}
		let persisted: string[] = [];
		try {
			persisted = (await readdir(this.temporaryParent, { withFileTypes: true }))
				.filter((entry) => entry.isDirectory() && entry.name.startsWith(PROPOSAL_DIRECTORY_PREFIX))
				.map((entry) => join(this.temporaryParent, entry.name));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
		// The listing also covers directories of cancelled generations and earlier sessions.
		const roots = new Set([...proposals.map((proposal) => proposal.root), ...persisted]);
		await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })));
	}

	private async persistProposal(active: ActiveProposal): Promise<void> {
		const manifest: PersistedProposal = {
			version: 1,
			repositoryPath: active.repositoryPath,
			head: active.head,
			snapshot: active.snapshot,
			proposal: active.proposal
		};
		const target = join(active.root, PROPOSAL_MANIFEST);
		const temporary = join(active.root, `${PROPOSAL_MANIFEST}.tmp`);
		await writeFile(temporary, `${JSON.stringify(manifest)}\n`, 'utf8');
		await rename(temporary, target);
	}

	private async restoreProposal(repositoryPath: string): Promise<ActiveProposal | undefined> {
		let directories: string[];
		try {
			directories = (await readdir(this.temporaryParent, { withFileTypes: true }))
				.filter((entry) => entry.isDirectory() && entry.name.startsWith(PROPOSAL_DIRECTORY_PREFIX))
				.map((entry) => join(this.temporaryParent, entry.name));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
			throw error;
		}
		for (const root of directories) {
			try {
				const value: unknown = JSON.parse(await readFile(join(root, PROPOSAL_MANIFEST), 'utf8'));
				if (!isRecord(value) || value.version !== 1 || value.repositoryPath !== repositoryPath ||
					typeof value.head !== 'string' || !isRecord(value.snapshot) || !isRecord(value.proposal) ||
					value.proposal.status !== 'ready' || typeof value.proposal.id !== 'string') continue;
				const active: ActiveProposal = {
					repositoryPath,
					root,
					head: value.head,
					baselinePath: join(root, 'baseline'),
					workspacePath: join(root, 'workspace'),
					reviewBasePath: join(root, 'head'),
					snapshot: value.snapshot as ReconciliationSnapshot,
					proposal: value.proposal as ReconciliationProposal,
					phase: { kind: 'ready' }
				};
				// Something else may have claimed the repository while the manifest was being read.
				const current = this.activity.get(repositoryPath);
				if (current) return current.kind === 'proposed' ? current.proposal : undefined;
				this.activity.set(repositoryPath, { kind: 'proposed', proposal: active });
				return active;
			} catch {
				// Ignore incomplete proposal directories left by an interrupted generation.
			}
		}
		return undefined;
	}

	private async captureSnapshot(
		repositoryPath: string,
		head: string,
		specDirectory: string,
		changes: SpecificationChange[],
		baselinePath: string,
		workspacePath: string
	): Promise<ReconciliationSnapshot> {
		const currentHead = (await this.git(repositoryPath, ['rev-parse', '--verify', 'HEAD'])).trim();
		if (currentHead !== head) throw new Error('HEAD changed while synchronization was starting.');
		const [worktree, gitDirectory] = await Promise.all([
			realpath(repositoryPath),
			this.git(repositoryPath, ['rev-parse', '--absolute-git-dir']).then((path) => realpath(path.trim()))
		]);
		const configContent = await readFile(resolveInside(repositoryPath, CONFIG_PATH), 'utf8');
		await Promise.all([
			this.copySnapshotFile(resolveInside(repositoryPath, CONFIG_PATH), resolveInside(baselinePath, CONFIG_PATH)),
			this.copySnapshotFile(resolveInside(repositoryPath, CONFIG_PATH), resolveInside(workspacePath, CONFIG_PATH))
		]);
		await this.materializeChangedSpecifications(repositoryPath, head, baselinePath, workspacePath, changes);
		const specifications = await Promise.all(changes.map(async (change) => ({
			change,
			diff: await this.specificationDiff(repositoryPath, head, workspacePath, change),
			content: change.kind === 'deleted' ? null : await readFile(resolveInside(workspacePath, change.path), 'utf8')
		})));
		const finishedHead = (await this.git(repositoryPath, ['rev-parse', '--verify', 'HEAD'])).trim();
		if (finishedHead !== head) throw new Error('HEAD changed while synchronization was starting.');
		return {
			repositoryPath: worktree,
			repositoryIdentity: { worktree, gitDirectory },
			head,
			config: { path: CONFIG_PATH, content: configContent, hash: sha256(configContent), specDirectory },
			specifications,
			fileHashes: {}
		};
	}

	private async materializeChangedSpecifications(
		repositoryPath: string,
		head: string,
		baselinePath: string,
		workspacePath: string,
		changes: SpecificationChange[]
	): Promise<void> {
		for (const change of changes) {
			const oldPath = change.kind === 'renamed' ? change.oldPath : change.path;
			if (change.kind !== 'added') await this.materializeHeadPair(repositoryPath, head, baselinePath, workspacePath, oldPath);
			if (change.kind === 'deleted') {
				await unlink(resolveInside(workspacePath, oldPath)).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== 'ENOENT') throw error;
				});
				continue;
			}
			if (change.kind === 'renamed') {
				await unlink(resolveInside(workspacePath, change.oldPath)).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== 'ENOENT') throw error;
				});
			}
			await this.copySnapshotFile(
				resolveInside(repositoryPath, change.path),
				resolveInside(workspacePath, change.path)
			);
		}
	}

	private async materializeProposalContext(
		repositoryPath: string,
		head: string,
		baselinePath: string,
		workspacePath: string,
		specDirectory: string,
		changes: SpecificationChange[],
		generated: ReconciliationRunResult
	): Promise<void> {
		const specificationPaths = await this.git(repositoryPath, ['ls-files', '-z', '--', specDirectory]);
		for (const specificationPath of specificationPaths.split('\0').filter((path) => path.toLowerCase().endsWith('.hz'))) {
			await this.materializeLivePair(repositoryPath, baselinePath, workspacePath, specificationPath);
			await this.materializeLivePair(repositoryPath, baselinePath, workspacePath, generatedArtifactPath(specificationPath));
		}
		for (const specificationPath of this.obsoleteSpecificationPaths(changes)) {
			await this.materializeLivePair(repositoryPath, baselinePath, workspacePath, generatedArtifactPath(specificationPath));
		}
		const sourcePaths = new Set([
			...generated.operations.flatMap((operation) => operation.kind === 'rename' ? [operation.oldPath!, operation.path] : [operation.path]),
			...generated.mappings.map((mapping) => mapping.sourcePath)
		]);
		for (const path of sourcePaths) await this.materializeLivePair(repositoryPath, baselinePath, workspacePath, path);
	}

	private async materializeLivePair(
		repositoryPath: string,
		baselinePath: string,
		workspacePath: string,
		path: string
	): Promise<void> {
		const source = resolveInside(repositoryPath, path);
		try {
			const info = await lstat(source);
			if (!info.isFile() || info.isSymbolicLink()) return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
			throw error;
		}
		await Promise.all([
			this.copySnapshotFile(source, resolveInside(baselinePath, path)),
			this.copySnapshotFile(source, resolveInside(workspacePath, path))
		]);
	}

	private async materializeHeadPair(
		repositoryPath: string,
		head: string,
		baselinePath: string,
		workspacePath: string,
		path: string,
		overwrite = true
	): Promise<void> {
		let bytes: Buffer;
		try { bytes = await this.gitBytes(repositoryPath, ['show', `${head}:${path}`]); }
		catch (error) { if ((error as CommandFailure).code === 128) return; else throw error; }
		for (const root of [baselinePath, workspacePath]) {
			const target = resolveInside(root, path);
			if (!overwrite && await this.exists(target)) continue;
			await mkdir(join(target, '..'), { recursive: true });
			await writeFile(target, bytes);
		}
	}

	private async captureRelevantHashes(
		repositoryPath: string,
		snapshot: ReconciliationSnapshot,
		proposal: ReconciliationProposal
	): Promise<void> {
		const paths = new Set([
			...snapshot.specifications.flatMap(({ change }) => change.kind === 'renamed' ? [change.oldPath, change.path] : [change.path]),
			...proposal.operations.flatMap((operation) => operation.oldPath ? [operation.oldPath, operation.path] : [operation.path]),
			...proposal.mappings.flatMap((mapping) => [mapping.specificationPath, mapping.sourcePath]),
			...proposal.highlighting.map((result) => result.specificationPath)
		]);
		for (const path of paths) {
			try {
				const info = await lstat(resolveInside(repositoryPath, path));
				snapshot.fileHashes[path] = info.isFile() && !info.isSymbolicLink()
					? sha256(await readFile(resolveInside(repositoryPath, path))) : null;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				snapshot.fileHashes[path] = null;
			}
		}
		for (const operation of proposal.operations) {
			if (operation.kind === 'create' && !operation.generatedMetadata) snapshot.fileHashes[operation.path] = null;
			if (operation.kind === 'rename') snapshot.fileHashes[operation.path] = null;
		}
	}

	private async copySnapshotFile(source: string, target: string): Promise<void> {
		await mkdir(join(target, '..'), { recursive: true });
		await copyFile(source, target);
	}

	private async specificationDiff(
		repositoryPath: string,
		head: string,
		baselinePath: string,
		change: SpecificationChange
	): Promise<string> {
		const reviewBasePath = join(baselinePath, '..', 'head');
		if (change.kind === 'added') return this.noIndexDiff('/dev/null', resolveInside(baselinePath, change.path));
		const oldPath = change.kind === 'renamed' ? change.oldPath : change.path;
		const oldFile = await this.materializeReviewBase(repositoryPath, head, reviewBasePath, baselinePath, oldPath);
		const newFile = change.kind === 'deleted' ? '/dev/null' : resolveInside(baselinePath, change.path);
		return this.noIndexDiff(oldFile, newFile);
	}

	private async applyOperations(
		repositoryPath: string,
		baselinePath: string,
		workspacePath: string,
		specDirectory: string,
		operations: ModelFileOperation[]
	): Promise<void> {
		const touched = new Set<string>();
		for (const operation of operations) {
			const paths = operation.kind === 'rename' ? [operation.oldPath!, operation.path] : [operation.path];
			for (const path of paths) {
				this.assertAllowedPath(path, specDirectory);
				if (touched.has(path)) throw new Error(`The reconciler targeted ${path} more than once.`);
				touched.add(path);
				if (await this.isIgnored(repositoryPath, path)) throw new Error(`The reconciler targeted ignored path ${path}.`);
			}
			const target = resolveInside(workspacePath, operation.path);
			const baselineTarget = resolveInside(baselinePath, operation.path);
			if (operation.kind === 'create') {
				if (await this.exists(baselineTarget)) throw new Error(`Cannot create existing path ${operation.path}.`);
				await mkdir(join(target, '..'), { recursive: true });
				await writeFile(target, operation.content!, { encoding: 'utf8', flag: 'wx' });
			} else if (operation.kind === 'modify') {
				await this.requireRegularFile(baselineTarget, operation.path);
				await writeFile(target, operation.content!, 'utf8');
			} else if (operation.kind === 'delete') {
				await this.requireRegularFile(baselineTarget, operation.path);
				await unlink(target);
			} else {
				const oldBaseline = resolveInside(baselinePath, operation.oldPath!);
				const oldTarget = resolveInside(workspacePath, operation.oldPath!);
				await this.requireRegularFile(oldBaseline, operation.oldPath!);
				if (await this.exists(baselineTarget)) throw new Error(`Cannot rename onto existing path ${operation.path}.`);
				await mkdir(join(target, '..'), { recursive: true });
				await rename(oldTarget, target);
				if (operation.content !== undefined) await writeFile(target, operation.content, 'utf8');
			}
		}
	}

	private assertAllowedPath(path: string, specDirectory: string): void {
		const normalized = normalizePath(path);
		if (normalized === CONFIG_PATH || normalized === '.git' || normalized.startsWith('.git/') ||
			normalized === GENERATED_DIRECTORY || normalized.startsWith(`${GENERATED_DIRECTORY}/`) ||
			normalized === specDirectory || normalized.startsWith(`${specDirectory}/`)) {
			throw new Error(`The reconciler targeted protected path ${normalized}.`);
		}
	}

	private currentSpecificationPaths(changes: SpecificationChange[]): string[] {
		return changes.flatMap((change) => change.kind === 'deleted' ? [] : [change.path]);
	}

	private obsoleteSpecificationPaths(changes: SpecificationChange[]): string[] {
		return changes.flatMap((change) => change.kind === 'deleted' ? [change.path] : change.kind === 'renamed' ? [change.oldPath] : []);
	}

	private async generateHighlighting(
		repositoryPath: string,
		workspacePath: string,
		changes: SpecificationChange[]
	): Promise<PreparedHighlighting[]> {
		return Promise.all(this.currentSpecificationPaths(changes).map(async (specificationPath): Promise<PreparedHighlighting> => {
			try {
				const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(resolveInside(workspacePath, specificationPath)));
				const generated = await this.highlighter.generate(text, repositoryPath);
				return { specificationPath, status: 'complete', model: generated.model, usage: generated.usage, marks: generated.marks };
			} catch (error) {
				return { specificationPath, status: 'error', message: error instanceof Error ? error.message : 'Highlighting failed.' };
			}
		}));
	}

	private async listSpecifications(workspacePath: string, specDirectory: string): Promise<string[]> {
		const root = resolveInside(workspacePath, specDirectory);
		const found: string[] = [];
		async function visit(directory: string): Promise<void> {
			for (const entry of await readdir(directory, { withFileTypes: true })) {
				if (entry.isSymbolicLink()) continue;
				const path = join(directory, entry.name);
				if (entry.isDirectory()) await visit(path);
				else if (entry.isFile() && entry.name.toLowerCase().endsWith('.hz')) found.push(portablePath(relative(workspacePath, path)));
			}
		}
		await visit(root);
		return found.sort();
	}

	private async affectedSpecifications(
		baselinePath: string,
		workspacePath: string,
		specDirectory: string,
		changes: SpecificationChange[],
		operations: ModelFileOperation[]
	): Promise<Set<string>> {
		const changed = new Set(this.currentSpecificationPaths(changes));
		const affectedSourcePaths = new Set(operations.flatMap((operation) =>
			operation.kind === 'rename' ? [operation.oldPath!, operation.path] : [operation.path]
		));
		const affected = new Set(changed);
		for (const specificationPath of await this.listSpecifications(workspacePath, specDirectory)) {
			if (changed.has(specificationPath)) continue;
			const metadata = await loadGeneratedMetadata(baselinePath, specificationPath);
			if (metadata.sourceMaps.some((sourceMap) => affectedSourcePaths.has(sourceMap.path))) affected.add(specificationPath);
		}
		return affected;
	}

	private async validateAndGroupMappings(
		workspacePath: string,
		specDirectory: string,
		mappings: ProposedSourceMapping[],
		affectedSpecifications: Set<string>
	): Promise<{
		mappings: Map<string, Array<{ path: string; mappings: SourceMapping[] }>>;
		warnings: string[];
	}> {
		const grouped = new Map<string, Map<string, SourceMapping[]>>();
		for (const entry of mappings) {
			if (!entry.specificationPath.startsWith(`${specDirectory}/`) || !entry.specificationPath.endsWith('.hz')) {
				throw new Error('The reconciler mapped a path outside the specification directory.');
			}
			if (!affectedSpecifications.has(entry.specificationPath)) {
				throw new Error(`The reconciler returned a mapping for unaffected specification ${entry.specificationPath}.`);
			}
			this.assertAllowedPath(entry.sourcePath, specDirectory);
			const specificationText = new TextDecoder('utf-8', { fatal: true }).decode(
				await readFile(resolveInside(workspacePath, entry.specificationPath))
			);
			const sourceText = new TextDecoder('utf-8', { fatal: true }).decode(
				await readFile(resolveInside(workspacePath, entry.sourcePath))
			);
			entry.specification = this.wholeLineRange(entry.specification, specificationText);
			entry.source = entry.source.map((sourceRange) => this.wholeLineRange(sourceRange, sourceText));
			const mapping = { specification: entry.specification, source: entry.source };
			validateGeneratedMappings(specificationText, sourceText, [mapping]);
			let sources = grouped.get(entry.specificationPath);
			if (!sources) grouped.set(entry.specificationPath, sources = new Map());
			const sourceMappings = sources.get(entry.sourcePath) ?? [];
			sourceMappings.push(mapping);
			sources.set(entry.sourcePath, sourceMappings);
		}

		const result = new Map<string, Array<{ path: string; mappings: SourceMapping[] }>>();
		const warnings: string[] = [];
		for (const specificationPath of affectedSpecifications) {
			const specificationText = new TextDecoder('utf-8', { fatal: true }).decode(
				await readFile(resolveInside(workspacePath, specificationPath))
			);
			const sourceMaps = [...(grouped.get(specificationPath) ?? new Map()).entries()]
				.map(([path, sourceMappings]) => ({ path, mappings: sourceMappings }));
			const allMappings = sourceMaps.flatMap((sourceMap) => sourceMap.mappings);
			const unmappedLines: number[] = [];
			for (const [index, line] of specificationText.replace(/\r\n?/g, '\n').split('\n').entries()) {
				if (!line.trim()) continue;
				const lineNumber = index + 1;
				if (!allMappings.some((mapping) => mapping.specification.from.line <= lineNumber && mapping.specification.to.line >= lineNumber)) {
					unmappedLines.push(lineNumber);
				}
			}
			if (unmappedLines.length > 0) {
				warnings.push(
					`Source mapping is incomplete for ${specificationPath} (unmapped ${unmappedLines.length === 1 ? 'line' : 'lines'} ${unmappedLines.join(', ')}). Synchronization can still be applied, but navigation from those lines will be unavailable.`
				);
			}
			result.set(specificationPath, sourceMaps);
		}
		return { mappings: result, warnings };
	}

	private wholeLineRange(range: SourceMapping['specification'], text: string): SourceMapping['specification'] {
		const contentLines = text.replace(/\r\n?/g, '\n').split('\n');
		const requestedFrom = Math.min(range.from.line, range.to.line);
		const requestedTo = Math.max(range.from.line, range.to.line);
		const fromLine = Math.max(1, Math.min(requestedFrom, contentLines.length));
		const toLine = Math.max(1, Math.min(requestedTo, contentLines.length));
		return {
			from: { line: fromLine, column: 0 },
			to: { line: toLine, column: contentLines[toLine - 1]?.length ?? 0 }
		};
	}

	private async writeProposalMetadata(
		baselinePath: string,
		workspacePath: string,
		mappings: Map<string, Array<{ path: string; mappings: SourceMapping[] }>>,
		highlighting: PreparedHighlighting[]
	): Promise<void> {
		for (const [specificationPath, sourceMaps] of mappings) {
			const generated = highlighting.find((result) => result.specificationPath === specificationPath);
			const existing = generated ? undefined : await loadGeneratedMetadata(baselinePath, specificationPath);
			const marks = generated?.status === 'complete' ? generated.marks :
				existing?.highlighting.status === 'current' ? existing.highlighting.marks : undefined;
			await persistGeneratedArtifact(workspacePath, specificationPath, sourceMaps, marks);
		}
	}

	private async removeObsoleteArtifacts(workspacePath: string, changes: SpecificationChange[]): Promise<void> {
		for (const specificationPath of this.obsoleteSpecificationPaths(changes)) {
			const target = resolveInside(workspacePath, generatedArtifactPath(specificationPath));
			try { await unlink(target); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
		}
	}

	private async deriveMetadataOperations(
		repositoryPath: string,
		head: string,
		reviewBasePath: string,
		baselinePath: string,
		workspacePath: string,
		specificationPaths: string[],
		startIndex: number
	): Promise<ProposalFileOperation[]> {
		const operations: ProposalFileOperation[] = [];
		for (const specificationPath of new Set(specificationPaths)) {
			const path = generatedArtifactPath(specificationPath);
			const before = resolveInside(baselinePath, path);
			const after = resolveInside(workspacePath, path);
			const beforeExists = await this.exists(before);
			const afterExists = await this.exists(after);
			if (!beforeExists && !afterExists) continue;
			if (beforeExists && afterExists && (await readFile(before)).equals(await readFile(after))) continue;
			const operation: ModelFileOperation = afterExists
				? { kind: beforeExists ? 'modify' : 'create', path }
				: { kind: 'delete', path };
			operations.push(await this.deriveOperation(
				repositoryPath, head, reviewBasePath, baselinePath, workspacePath,
				operation, startIndex + operations.length, true
			));
		}
		return operations;
	}

	private combinedUsage(base: InferenceUsage, highlighting: ProposalHighlighting[]): InferenceUsage {
		return highlighting.reduce((total, result) => result.usage ? ({
			tokens: {
				total: total.tokens.total + result.usage.tokens.total,
				input: total.tokens.input + result.usage.tokens.input,
				output: total.tokens.output + result.usage.tokens.output
			},
			estimatedCostUsd: total.estimatedCostUsd + result.usage.estimatedCostUsd
		}) : total, structuredClone(base));
	}

	private usageTrailers(proposal: ReconciliationProposal): string {
		const reconciliationUsage = proposal.reconciliationUsage ?? this.subtractHighlightingUsage(
			proposal.usage,
			proposal.highlighting
		);
		const lines = [
			'HZ-Version: 1',
			this.usageTrailer('HZ-Reconciliation', proposal.model, reconciliationUsage)
		];
		const highlightingByModel = new Map<string, { model: InferenceModel; usage: InferenceUsage }>();
		for (const result of proposal.highlighting) {
			if (!result.model || !result.usage) continue;
			const key = `${result.model.provider}\0${result.model.id}`;
			const current = highlightingByModel.get(key);
			if (!current) {
				highlightingByModel.set(key, { model: result.model, usage: structuredClone(result.usage) });
				continue;
			}
			current.usage.tokens.input += result.usage.tokens.input;
			current.usage.tokens.output += result.usage.tokens.output;
			current.usage.tokens.total += result.usage.tokens.total;
			current.usage.estimatedCostUsd += result.usage.estimatedCostUsd;
		}
		for (const { model, usage } of highlightingByModel.values()) {
			lines.push(this.usageTrailer('HZ-Highlighting', model, usage));
		}
		return lines.join('\n');
	}

	private usageTrailer(key: string, model: InferenceModel, usage: InferenceUsage): string {
		return `${key}: ${model.provider},${model.id},${usage.tokens.input},${usage.tokens.output},${usage.estimatedCostUsd}`;
	}

	private subtractHighlightingUsage(total: InferenceUsage, highlighting: ProposalHighlighting[]): InferenceUsage {
		return highlighting.reduce((usage, result) => result.usage ? ({
			tokens: {
				total: Math.max(0, usage.tokens.total - result.usage.tokens.total),
				input: Math.max(0, usage.tokens.input - result.usage.tokens.input),
				output: Math.max(0, usage.tokens.output - result.usage.tokens.output)
			},
			estimatedCostUsd: Math.max(0, usage.estimatedCostUsd - result.usage.estimatedCostUsd)
		}) : usage, structuredClone(total));
	}

	private async deriveOperation(
		repositoryPath: string,
		head: string,
		reviewBasePath: string,
		baselinePath: string,
		workspacePath: string,
		operation: ModelFileOperation,
		index: number,
		generatedMetadata: boolean
	): Promise<ProposalFileOperation> {
		const oldPath = operation.kind === 'rename' ? operation.oldPath : operation.kind === 'create' ? undefined : operation.path;
		const newPath = operation.kind === 'delete' ? undefined : operation.path;
		const baselineFile = oldPath ? resolveInside(baselinePath, oldPath) : '';
		const oldFile = oldPath && await this.exists(baselineFile) ? baselineFile : '/dev/null';
		const newFile = newPath ? resolveInside(workspacePath, newPath) : '/dev/null';
		const binary = await this.isBinary(oldFile) || await this.isBinary(newFile);
		const diff = binary ? [] : this.parseDiff(await this.noIndexDiff(oldFile, newFile));
		return {
			id: `${index}-${operation.kind}-${operation.path}`,
			kind: operation.kind,
			path: operation.path,
			oldPath: operation.oldPath,
			generatedMetadata,
			binary,
			additions: diff.filter((line) => line.kind === 'addition').length,
			deletions: diff.filter((line) => line.kind === 'deletion').length,
			diff
		};
	}

	private async materializeReviewBase(
		repositoryPath: string,
		head: string,
		reviewBasePath: string,
		baselinePath: string,
		path: string
	): Promise<string> {
		const target = resolveInside(reviewBasePath, path);
		try {
			const bytes = await this.gitBytes(repositoryPath, ['show', `${head}:${path}`]);
			await mkdir(join(target, '..'), { recursive: true });
			await writeFile(target, bytes);
			return target;
		} catch (error) {
			const failure = error as CommandFailure;
			if (failure.code !== 128) throw error;
			const baseline = resolveInside(baselinePath, path);
			return await this.exists(baseline) ? baseline : '/dev/null';
		}
	}

	private parseDiff(output: string): ProposalDiffLine[] {
		const result: ProposalDiffLine[] = [];
		let oldLine = 0;
		let newLine = 0;
		let inHunk = false;
		for (const text of output.split('\n')) {
			const header = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
			if (header) {
				oldLine = Number(header[1]);
				newLine = Number(header[2]);
				inHunk = true;
				result.push({ kind: 'header', text });
				continue;
			}
			if (!inHunk || text.startsWith('\\ No newline')) continue;
			if (text.startsWith('+')) result.push({ kind: 'addition', text, newLine: newLine++ });
			else if (text.startsWith('-')) result.push({ kind: 'deletion', text, oldLine: oldLine++ });
			else if (text.startsWith(' ')) result.push({ kind: 'context', text, oldLine: oldLine++, newLine: newLine++ });
		}
		return result;
	}

	private async noIndexDiff(oldPath: string, newPath: string): Promise<string> {
		try {
			return await this.git(undefined, ['diff', '--no-index', '--no-ext-diff', '--unified=3', '--', oldPath, newPath]);
		} catch (error) {
			const failure = error as CommandFailure;
			if (failure.code === 1) return failure.stdout ?? '';
			throw error;
		}
	}

	private async isBinary(path: string): Promise<boolean> {
		if (path === '/dev/null') return false;
		const bytes = await readFile(path);
		if (bytes.includes(0)) return true;
		try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return false; }
		catch { return true; }
	}

	private async isIgnored(repositoryPath: string, path: string): Promise<boolean> {
		try {
			await this.git(repositoryPath, ['check-ignore', '--no-index', '-q', '--', path]);
			return true;
		} catch (error) {
			if ((error as CommandFailure).code === 1) return false;
			throw error;
		}
	}

	private async requireRegularFile(path: string, displayPath: string): Promise<void> {
		let info;
		try { info = await lstat(path); }
		catch { throw new Error(`The reconciler targeted missing path ${displayPath}.`); }
		if (!info.isFile() || info.isSymbolicLink()) throw new Error(`The reconciler targeted unsupported path ${displayPath}.`);
	}

	private async exists(path: string): Promise<boolean> {
		try { await lstat(path); return true; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
			throw error;
		}
	}

	private async git(repositoryPath: string | undefined, args: string[]): Promise<string> {
		return this.gitWithOptions(repositoryPath, args);
	}

	private async gitWithOptions(
		repositoryPath: string | undefined,
		args: string[],
		options: { env?: NodeJS.ProcessEnv } = {}
	): Promise<string> {
		const command = repositoryPath ? ['-C', repositoryPath, ...args] : args;
		const result = await execFileAsync(this.gitExecutable, command, {
			encoding: 'utf8',
			maxBuffer: 32 * 1024 * 1024,
			timeout: 30_000,
			windowsHide: true,
			env: options.env
		});
		return result.stdout;
	}

	private async gitBytes(repositoryPath: string, args: string[]): Promise<Buffer> {
		const result = await execFileAsync(this.gitExecutable, ['-C', repositoryPath, ...args], {
			encoding: null,
			maxBuffer: 32 * 1024 * 1024,
			timeout: 30_000,
			windowsHide: true
		});
		return Buffer.from(result.stdout);
	}

}
