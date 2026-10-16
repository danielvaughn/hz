# Huzzah desktop

Electron shell for the Huzzah editor, built with TypeScript, Svelte, Vite, and Tailwind CSS.

From the repository root:

```sh
npm run dev:electron
```

The Electron main process lives in `src/main`, the isolated preload bridge in `src/preload`, and the Svelte renderer in `src/renderer`.

## Repository editor

The desktop app can open or close a local repository, restore the most recently opened repository, browse its files, and open multiple tabs. Supported UTF-8 text files use CodeMirror and save atomically on `Command/Ctrl + S`; unsupported, binary, symlinked, and oversized files remain read-only. Closing a tab or repository with unsaved edits requires explicit confirmation before those edits are discarded.

The repository is watched for external creates, renames, edits, and deletions. The tree refreshes automatically, clean tabs reload from disk, and a revision check surfaces an explicit choice instead of overwriting when a file changes while a local edit is pending.

The renderer has no Node or filesystem access. Repository selection, traversal, validation, and reads are exposed through the typed preload API in `src/shared/desktop.ts`.

Keyboard shortcuts:

- `Command/Ctrl + O`: open a repository
- `Command/Ctrl + W`: close the active tab
- `Command/Ctrl + S`: save the active tab immediately
- `Command/Ctrl + Enter`: review and synchronize saved specification changes

## Generated metadata v1

Artifacts mirror the full repository-relative specification path beneath `.huzzah/generated/` and add `.json`. For example, `hz/auth/login.hz` uses `.huzzah/generated/hz/auth/login.hz.json`.

```json
{
  "version": 1,
  "specification": { "path": "hz/auth/login.hz", "hash": "<sha256>" },
  "highlighting": {
    "taxonomyVersion": 1,
    "marks": [{ "from": 0, "to": 5, "category": "action", "text": "Check" }]
  },
  "sourceMaps": [{
    "path": "src/auth/login.ts",
    "hash": "<sha256>",
    "mappings": [{
      "specification": {
        "from": { "line": 1, "column": 0 },
        "to": { "line": 1, "column": 20 }
      },
      "source": [{
        "from": { "line": 10, "column": 0 },
        "to": { "line": 14, "column": 1 }
      }]
    }]
  }]
}
```

Hashes use UTF-8 text after normalizing CRLF and bare CR line endings to LF. Highlighting is usable only while the specification hash matches. Each source-map target is usable only while both its specification and source hashes match. Unknown artifact versions, unsafe paths, invalid hashes, malformed marks, and invalid ranges are rejected rather than exposed to the renderer.

## Working-tree synchronization proposals

Sync captures Git `HEAD`, Huzzah configuration, and changed-specification diffs. The reconciliation agent uses Pi's native read, grep, find, and list tools against the current repository, so staged and unstaged source edits are part of the implementation it inspects. Untracked files remain outside synchronization.

The agent first returns structured source-file operations relative to the current working tree. A separate request generates source mappings for the resulting proposal. Huzzah materializes only the specifications, source paths, and generated metadata needed to validate the result and derive its single review diff. Reject, repository close, failure, and cancellation do not write to the live repository.

Review ends in Commit or Reject. Commit applies the proposal and commits changed specifications, their generated metadata, and the synchronization's source changes. Any other working-tree change is treated as a manual edit and left uncommitted, including manual edits inside synchronized source files. Commit fails without writing anything when a synchronized source change overlaps a manual edit to the same file relative to `HEAD`.
