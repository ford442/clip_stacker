# Automation

One model for every keyframed parameter (#369): a registry that names each
parameter, one curve format evaluated identically in TypeScript, WGSL and
C++, lanes on the lane and master buses, finishing and transitions, a graph
editor, and Cubase-style read / write / touch / latch recording.

## Parameter registry (`src/automation/params.ts`)

Every automatable parameter has one `AutomatableParam`:

| field | meaning |
| --- | --- |
| `id` | stable id: `clip.opacity`, `bus.eq.0.gainDb`, `master.limiter.ceilingDb`, `finishing.bloom.amount`, `transition.custom0` |
| `label`, `group` | display (pickers, graph editor tree) |
| `unit` | `linear`, `dB`, `deg`, `Hz`, `normalized`, `seconds` |
| `range`, `default` | values are clamped to the range when sampled; `default` is what an empty lane plays |
| `interpolation` | `continuous` or `discrete` (steps) |
| `owner` | `clip`, `text`, `transition`, `track` (lane bus), `master`, `project` (finishing) |
| `runtime` | who evaluates the curve: `gpu`, `engine` (media engine) or `cpu` |
| `clock` | what a key's `t` counts: `clip` (clip-local s), `output` (timeline s) or `progress` (0 … 1) |

Descriptors are kind-level. An instance is a descriptor plus the object that
holds the keys, addressed by a `ParamTarget` (`clipId`, `overlayId`,
`trackId`, `effectId`, `afterClipIndex`). `src/automation/paramAccess.ts`
reads and writes any lane by id; the Inspector, the graph editor, the bus
automation lane and the `setKeyframes` project op all go through it.

Data stays where it always lived, so old projects load unchanged:

| owner | storage |
| --- | --- |
| clip layout / transform / opacity | `Clip.keyframes[prop]` |
| clip volume / pan / speed | `Clip.automation[prop]` |
| titles | `TextOverlay.keyframes[prop]` |
| lane bus FX and duck | `Track.automation[key]` |
| master bus FX | `MasterBusSettings.automation[key]` |
| finishing | `FinishingSettings.automation[id]` |
| transition custom slots | `ClipTransition.automation['transition.customN']` |

The new maps are `AutomationMap`s keyed by `automationKey(paramId, effectId?)`
(`bus.eq.0.gainDb@<effect id>`; ducks and finishing have no effect id). They
are optional (no schema bump); on load malformed keys and empty lanes are
dropped (`readAutomationMap`), and so are curves of an effect that is not in
the chain (`pruneEffectAutomation`). Values are clamped to the parameter's
range when sampled; an id the registry does not know is kept but never read.

Bus parameters are generated per effect kind (EQ bands 0–7: frequency, gain,
Q; compressor, gate, de-esser, limiter ceiling and release; the lane duck).
The limiter's look-ahead is structure (it sets the graph latency) and is not
automatable. Finishing parameters are generated from the preset field specs
(`FINISHING_PASS_SPECS`), so a new numeric finishing field is automatable
with no extra code.

## Curve model v2 (`src/automation/curve.ts`)

A `Keyframe` is `{ t, value }` plus, optionally:

- `easing` (legacy): `linear`, CSS-style `bezier`, `bellCurveSmooth`,
  `bellCurveSharp`, toward the next key.
- `interp` (v2): `hold`, `linear` or `bezier`. When set it wins over `easing`.
- `inT` / `inV`, `outT` / `outV`: value-space tangent handles (time offset ≤ 0
  / ≥ 0 seconds, value offset), read by a `bezier` segment.

A key without `interp` samples exactly as before (byte-identical goldens).
Before the first key a lane plays the first value; after the last, the last.

**Packed layout** (one for TS, C++ and the shader): 7 doubles per key,
`[time, value, kind, x1, y1, x2, y2]`, where the segment fields describe the
segment *leaving* that key. Kinds: `0` linear, `1` CSS bezier, `2` bell
smooth, `3` bell sharp, `4` hold, `5` value bezier (x1 / x2 are the handle
times as fractions of the segment, y1 / y2 the value offsets).

**Sampling.** `compileCurve(keys)` packs once per array (cached in a
`WeakMap`; keyframe arrays are immutable) into a `Float64Array` with a
cursor. `sampleKeyframes` / `sampleCompiledCurve` reuse the cursor's segment
when the next time falls in it (playback), else binary-search, and never
allocate. 1M sequential samples of a 64-key curve run in < 20 ms
(`curve.test.ts`, plain test run; coverage instrumentation only guards
gross regressions).

**Parity.** `curve.h` / `curve.cpp` are the C++ twin and
`webgpu/automationCurve.ts` the WGSL one (≤ 16 keys per curve, evaluated in
the shader; `CURVE_MAX_GPU_KEYS`):

- TS vs C++ (`media_engine.wasm`, `automation_curve_sample`): within 1e-6 on
  300 random curves of every kind (`curve.parity.test.ts`).
- TS vs WGSL on the device (`e2e/shaders.spec.ts`, three seeds, 57 600
  samples): the shader's error beyond what rounding its f32 inputs explains
  is < 1e-6 (measured 4.8e-7). The raw error is < 2e-5: steep bezier
  segments amplify the f32 rounding of `t` itself (5.7e-6 measured). The
  shader uses a polynomial `sin(πx)` for the bell kinds because SwiftShader's
  `sin` is off by ~2e-4.

## Where curves run

**Bus FX (media engine).** `audio/busAutomation.ts` packs each lane's and
the master's curves into `MIX_AUTO_STRIDE` rows (effect row, `MIX_FX_*`
field, key range, min, max) plus one key blob. `BusGraph` samples them every
`kControlFrames` (16) frames of timeline time and retunes the stage in place
(filter and envelope state kept), so a sweep is click-free
(`an_eq_gain_sweep_is_click_free`). `bus_graph_set_automation` allocates only
when the automation outgrows what the graph holds; sampling and retuning are
allocation-free (`rt_safety_tests`). The export premix
(`mix_bus_session_set_automation`) and the preview worklet
(`audio-fx-processor.js`, `automation` with the layout, `transport` on
play / seek → `bus_graph_set_position`) run the same code: an automated EQ
gain, compressor threshold and duck depth null below −90 dBFS between the
worklet and the export (`audioFx.automation.test.ts`), and the session matches
the worklet graph bit for bit (`bus_automation_tests.cpp`).

**Finishing (GPU).** `finishing/finishingAutomation.ts`
`resolveFinishingAt(settings, t)` writes each keyed field's value at output
time `t` into the settings a frame is drawn with; both compositors (preview
worker, export) call it per frame, so preview = export. Unkeyed settings come
back as the same object. Keyed values join the render-cache frame key.

**Transitions (GPU).** `custom0` … `custom3` curves over progress are packed
into the transition uniforms (`curveCounts`, then 16 keys per slot, two
`vec4` per key) and evaluated once per vertex in `vs_main`; the body's
`u.customN` reads the flat-interpolated result. A slot without a curve
uploads nothing past the static block (40 floats). A curve with more than 16
keys is sampled on the CPU into the constant slot.

## UI

- **◇ / ◆ toggles** beside every bus FX field and duck field (lane and master
  dialogs): ◇ adds a key at the playhead with the field's value; with keys,
  the field shows the curve's value at the playhead and an edit sets the key
  there; ◆ on a key removes it. The static setting underneath is what plays
  without keys.
- **Lane automation row** (**A** on a lane header): parameter picker over the
  lane bus's effects and duck, read / write / touch / latch, a fader, and the
  curve. Double-click adds or removes a key; drag moves one, snapped to the
  project's frames and, with the timeline magnet on, to beats.
- **Graph editor** (**Graph** in the timeline tools, or ⌗ on a lane): every
  keyed lane of one clock scope (output timeline, a clip, a transition) on one
  axis, in units or normalized 0 … 1; box select, key and tangent-handle
  drags, linear / hold / ease / flatten, delete, arrow-key nudges by a frame,
  a frame-accurate readout (`HH:MM:SS:FF`). SVG up to 2000 keys, a canvas
  beyond.
- **Finishing → Automation**: a picker over every finishing parameter in the
  registry, ◇ / ◆ at the playhead and a curve editor.
- **Transition editor**: ◇ beside each parameter animates it over the
  transition (a curve from start to end, edited in place).
- Clip and title lanes keep their Inspector keyframe editors (they are
  registry parameters, and the graph editor lists them).

Each key edit, drag (one gesture), command or recording pass is one undo step
(`actions/automationActions.ts` → `editorStore.commitProjectEdit`, which also
restores finishing).

## Recording (`src/automation/recording.ts`, `hooks/useAutomationRecorder.ts`)

A pass starts when the preview starts playing (`playbackStore.playing`) in a
mode other than read, records the fader on every playhead tick, and on stop
merges into the lane and commits **once**:

- **write**: from start to stop, held or not (the fader holds the value the
  pass found until moved).
- **touch**: only while the fader is held; on release the lane ramps back to
  its old curve over 0.1 s.
- **latch**: from the first touch to the stop, keeping the last value.

Written spans replace the keys inside them; the curve before a span is
anchored with a key at the punch-in (also on an empty lane, at its static
value). Points are thinned (Ramer–Douglas–Peucker, 0.2 % of the range).

## Project API

`setKeyframes` takes `param` (any registry id) and the target fields
(`clipId`, `overlayId`, `trackId`, `effectId`, `afterClipIndex`); the old
`prop` + `clipId` form still works. Keys accept `interp` and handles. A
locked lane refuses.

## Not built

- Curves on clip insert effects, sends, or the master loudness stage.
- A ◇ beside every individual finishing slider and clip field: finishing is
  keyed through the Automation section's picker, clips through their
  existing keyframe editors.
- Recording into clip, title or finishing lanes (recording is per lane bus).

Removing an effect from a chain removes its curves in the same undo step
(`pruneEffectAutomation`, `audio/audioBus.ts`); load and save drop any curve
whose effect id is not in the chain, so a hand-edited file cannot carry
orphans either.
