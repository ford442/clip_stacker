# Undo history

Undo is patch-based: a history entry stores what changed, not a copy of the
project. This page is the design; `AGENTS.md` (*Undo history*) has the map of
files.

## What is undoable

One domain, `ProjectDoc` (`src/history/projectDoc.ts`):

| Undoable | Not undoable |
| --- | --- |
| clips, lanes, A/B groups, transitions | selection on its own (restored with each step, never a step) |
| titles, captions, caption style | playhead, scrubbing |
| master audio, its markers, master bus | `uiStore` (tools, drop mode, finishing *view*) |
| nested sequences (and which one is open) | workspace layout, Inspector sections |
| finishing, export settings, output colour, timecode | preview / render caches, proxies |

Finishing, export settings, colour management and timecode live in
`settingsStore`; the history reads and writes them through the same binding
(`src/store/editorHistory.ts`), so the Export tab's controls are steps like
any timeline edit.

## An entry

```ts
interface HistoryEntry {
  label: string;               // "Ripple delete Interview"
  patches: Patch[];            // Immer patches: before → after
  inversePatches: Patch[];     // after → before
  selectionBefore: string | null;
  selectionAfter: string | null;
  timestamp: number;
}
```

Patches come from a structural diff of the state when the step opened against
the state when it sealed (`patchDiff.ts`). The stores update immutably with
structural sharing, so the diff skips every subtree whose reference did not
change and its cost is proportional to the edit, not the project. Arrays of
entities align by `id` (`clipId` for lane items), so deleting one clip of 500
is one `remove` patch, not 499 `replace`s. Undo concatenates the inverse
patches and applies them once with Immer's `applyPatches`, which copies the
values it restores — nothing in history aliases live state.

Diffing at the boundary, rather than recording patches from an Immer draft
only, is what lets every existing `pushHistory(); set…()` call site, and
direct `settingsStore` writes, be steps without being rewritten. New code
should prefer `transact(label, (draft) => …)`.

## Boundaries

- `transact(label, run)` is one step; transacts nested inside it join it.
- `pushHistory(label)` opens a step and leaves it open until the next
  boundary — the next checkpoint, a transact, undo / redo, a load — so the
  async work that legacy call sites do after it lands in the same step.
- `pushHistoryDebounced(key, label)` joins the open step while `key` repeats
  (keyboard nudges, slider ticks). It no longer depends on a timer.
- A **gesture** (`hooks/useHistoryGestures.ts`) — pointer down to up, a key
  held down, focus in a text field — makes everything inside it one step, so
  a slider drag is one step whatever it calls. A gesture that records nothing
  adds no step: a track-height drag writes lane state, but nothing asked for a
  step, so it stays out of history.
- A change made with no step open (an analysis result landing on a clip, a
  derived field) is folded into the newest entry when it changes the
  document's shape, and otherwise left alone, so undo never fails on it.
- A direct `settingsStore` write with no step open is its own step, labelled
  from what changed ("Adjust Bloom & glow", "Change export settings").

## Object URLs

Clips own `blob:` URLs. A URL is revoked only when no live clip, A/B variant,
master audio, open step or entry on either stack references it, and that is
checked whenever entries are dropped (a new edit clears redo, the budget
trims the oldest, a load resets). Redo therefore never brings back a revoked
URL, and a split, which shares its source's URL, never loses it.

## Memory budget

`patchMeasure.ts` estimates what each entry retains (strings, arrays, objects,
typed arrays; shared objects once). The oldest entries go once the total
passes 32 MiB, but never below 50 steps (and never above 1000). The
`editorHistory.test.ts` 500-clip project runs 120 mixed edits (trims,
ripple deletes, finishing slider drags), keeps at least 50 steps inside the
budget, and walks 50 of them back.

## Failure

If a patch no longer applies (it should not happen; a bug elsewhere could
cause it), history is cleared and the edit stays as it is — never half
applied — and the error says so.

## History panel

Inspector → **History**: one row per step, oldest first, with its time.
The current step is highlighted, undone steps are dimmed, and clicking any
row undoes or redoes to it in one application. The toolbar's Undo / Redo
tooltips name the step ("Undo Ripple delete Interview").

## Schema migrations

`src/project/migrations/` brings a saved project up to
`PROJECT_SCHEMA_VERSION` before `applyProjectData` coerces it: one pure
`vN → vN+1` function per version, run in order, never mutating the input. A
missing version is 1. v1 → v2 and v2 → v3 only stamp the version (v1's pixel
layout is converted in coercion, which needs the resolved clip layout, keyed
on the version the file was saved at). Each version has a fixture project
under `fixtures/` and a test that it loads through the chain.

## Not built

A persisted operation log (crash recovery that replays steps over the last
autosave). It needs media that survives a reload, which waits for the OPFS
`MediaStore` (#279).
