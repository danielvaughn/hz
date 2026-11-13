# Implicit state machines in `packages/electron`

An inventory of places where several variables together encode one state, with the transitions
spread across handlers. Each entry lists the variables, the states they really represent, and
what goes wrong because the machine is implicit.

Paths are relative to `packages/electron`. Line numbers were correct when this was written and
will drift.

**Status:** machines 1 (the sync and review lifecycle in the renderer) and 3 (the proposal registry
and approval transaction in `src/main/reconciliation-service.ts`) have been made explicit and are
not listed below. The numbering is kept from the original inventory, so it skips them.

**Approach:** no shared state machine utility. Replace each cluster of booleans with one
discriminated `phase` union and keep the guards next to it. Revisit a shared helper only if the
same mechanics show up in two converted machines. The one pattern that already repeats is the
latest-wins token (`synchronizationRun`, `metadataRequest`, `generation`, `watcherGeneration`).

## Larger machines

### 2. Open tab / file buffer (renderer)

`src/renderer/src/App.svelte:37-64`, `1141-1270`

- **Variables:** `state` (loading / ready / error), `dirty`, `saving`, `saveError`, `conflict`
  (`undefined` = none, `null` = deleted on disk, a preview = changed on disk), and
  `preview.kind`.
- **Real states:** loading, load failed, clean, dirty, saving, edited during save, save failed,
  conflict (changed), conflict (deleted), gone externally, unsupported.
- **Problems:**
  - The guards are re-derived in at least seven places (`hasUnsavedChanges`, `editFile`,
    `saveTab`, `closeTab`, `openReview`, `regenerateMappings`, `confirmDiscardChanges`) with
    slightly different predicates.
  - A conflict where the disk version is deleted or non-text has no resolution buttons
    (`:1454`) and `editFile` drops edits, so the only exit is closing the tab.
  - `state: 'error'` covers both "never loaded" and "was open, then deleted externally".

### 4. Open-project session across three main-process objects

`src/main/index.ts:369-404`, `594-605`

- **Variables:** `repositoryService.root`, `projectService.repositoryPath`, the menu items'
  enabled state, `quitting`, and the window count.
- **Real states:** no project / project open / project open with no window (macOS) / quitting.
- **Problems:** each IPC handler advances the three objects by hand, in a different order each
  time.
  - `repository:new` opens the project service inside `createProject` before the repository
    service is opened.
  - Window-all-closed uses `suspend` (keeps proposals) where close uses `close` (rejects them).

### 5. App shell screen (renderer)

`src/renderer/src/App.svelte:79-81`, `90-94`, `121`, `131-146`, `1337-1508`

- **Variables:** `loadingRepository`, `repositoryState.status`, `repositoryError`, `activePage`,
  `projectState`, `initializingProject`, `initializedSpecDirectory` (with a 2-second timeout),
  `initializingPlan`.
- **Real states:** restoring / launch / launch with missing recent / initialize (required,
  running, awaiting watcher, blocked) / workspace / settings.
- **Problems:**
  - `loadingRepository` means both "restoring on startup" and "a dialog is open".
  - The two reset paths disagree: `applyRepositoryState` (`:475`) clears history, source
    contents, selection and `initializedSpecDirectory`, while `closeRepository` (`:566`) does
    not.
  - Neither path closes the new-folder, rename or command-palette modals.

## Smaller machines

### 6. Right-pane view mode (renderer)

`src/renderer/src/App.svelte:124`, `168-170`, `1371-1403`

- **Variables:** `sourceView`, `reviewProposal`, `loadingReview`, `rightNavigatorVisible`,
  `activePaneIndex`.
- **Real states:** the right pane shows sync progress / review / source excerpts / file editor.
- **Note:** the template if-chain is the only transition table. `filesOnly` and
  `viewToggleLocked` are derived from the same variables separately.

### 7. Modals and overlays (renderer)

`src/renderer/src/App.svelte:103-120`, `1280-1308`

- **Variables:** `newFileOpen` / `creatingFile` / `newFileError`, the same triple for new folder
  and rename, `commandPaletteOpen`, `historyOpen` / `historyLoading` / `historyError`.
- **Real states:** each is closed / editing / submitting / failed.
- **Problems:**
  - Nothing enforces that only one is open; the Escape ordering in the keydown handler is the
    implicit precedence.
  - Escape closes the new-file dialog even while `creatingFile` is true (`:1303`), although the
    buttons and backdrop are disabled in that state.

### 8. Per-tab background jobs (renderer)

`src/renderer/src/App.svelte:49-63`, `868-950`

- **Variables:** per tab, `metadataLoading` + `metadataRequest`; `highlighting.status`;
  `mapping.status`.
- **Real states:** idle (the field is undefined) / running / complete / error, with a
  latest-wins token for metadata.
- **Note:** re-entry is guarded differently for each job. Mapping checks
  `mapping.status === 'running'` in the function; highlighting relies on the palette button
  being disabled.

### 9. Generated metadata freshness (both processes)

`src/main/generated-metadata.ts:278-331`, `src/renderer/src/App.svelte:1077-1097`

- **Variables:** artifact hashes in main; the tab's `dirty` flag in the renderer.
- **Real states:** current / stale because the spec changed / stale because the source changed /
  missing / invalid.
- **Note:** freshness is computed twice. Main compares hashes; the renderer overlays its own
  staleness for unsaved edits (`staleMetadata`, `preserveEditedHighlighting`).

### 10. Project discovery and refresh (main)

`src/main/project-service.ts:36-39`

- **Variables:** `repositoryPath`, `state`, `generation`, `refreshTimer`.
- **Real states:** closed / loading / ready; refresh idle / scheduled / in flight.
- **Problems:**
  - One `generation` counter serves both session identity (`reset`) and refresh ordering
    (`refresh`).
  - A superseded `refresh()` still returns its stale state to the caller, and
    `getSyncSummary` acts on that return value.

### 11. File watcher (main)

`src/main/repository-service.ts:69-74`, `349-413`

- **Variables:** `watcher`, `watcherTimer`, `watcherGeneration`, `pendingWatcherPaths`,
  `internalWrites`.
- **Real states:** stopped / watching / debouncing / flushing, plus per-path suppression of the
  app's own writes, keyed by a timestamp.

### 12. Agent conversation sequence (main)

`src/main/reconciliation-service.ts:494` (`AgentReconciliationRunner.run`)

- **Variables:** none; the state is the position in the function.
- **Real states:** propose → one correction retry on an invalid response → mapping.

### 13. Layout drags (renderer)

`src/renderer/src/App.svelte:71-73`, `238-287`; `src/renderer/src/ReviewPanel.svelte:30-32`,
`116-139`

- **Variables:** `layoutDrag` (already a union), `resizingReviewTree` + `reviewTreeBounds`, a
  body class, and window listeners.
- **Real states:** idle / dragging.
- **Note:** the body class and listeners are shadow state that has to be kept in step by hand.

### 14. Settings page and review panel latch (renderer)

`src/renderer/src/SettingsPage.svelte:9-11`, `src/renderer/src/ReviewPanel.svelte:28`

- **Variables:** `settingsState === null`, `error`, `saveQueue`; `initializedProposalId`.
- **Real states:** loading / loaded / load failed, with saves queued; a once-per-proposal
  initialization latch.

## Already explicit

These are discriminated unions today and need no work: `RepositoryState`, `HuzzahConfigState`,
`GitState`, `InitializationPlan`, `ReviewProposal`, `SourceContent`, `SaveFileResult`.

## Suggested order

1. Machine 2, which has the most scattered guards.
2. Machine 5 together with 7, since the reset paths and the modals overlap.
3. Machine 4.
4. The rest as they get in the way.
