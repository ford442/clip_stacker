// AudioWorklet processor for the preview's lane buses (see src/wasm/audioFx.ts).
//
// A thin shim over `media_engine_fx.wasm`, the glue-free build of the media
// engine's bus graph (native/media_engine/src/fx/bus.cpp) — the same C++ the
// export premix runs, so preview and export process identical samples. The
// main thread compiles the module and hands it over in `processorOptions`
// (an AudioWorkletGlobalScope has no fetch or importScripts).
//
// Inputs: one per lane bus in packed order, then the direct (unrouted) input.
// Output: the master bus, delayed by the graph's look-ahead (limiters).
//
// Messages in:  { type: 'layout', layout }   retune in place, or rebuild (and its automation)
//               { type: 'transport', timelineFrame, contextFrame }
//                                            the automation clock: timeline frame N enters
//                                            the graph at context frame contextFrame + N - timelineFrame
//               { type: 'reset' }            clear filters and delay lines (seek)
//               { type: 'resetMeter' }       restart integrated / range / peaks
// Messages out: { type: 'ready', latency } / { type: 'error', message }
//               { type: 'meters', values }   about 10 times a second
//
// Until the module is ready, and if it ever fails, the processor passes the
// summed lanes through dry and says so; the main thread shows the
// "FX not previewed" badge. "Fails" includes a trap inside the module: an
// exception escaping `process` would raise `processorerror` and silence the
// node for good, so every call into the module is guarded and a trap
// retires the instance (its state is undefined afterwards).

const QUANTUM = 128;
/** `MIX_BUS_STRIDE` in audio_mix.h: ints per lane bus (first row, row count, flags). */
const BUS_STRIDE = 3;
const METER_INTERVAL_FRAMES = 4800;
/** `MIX_METER_LANE_GR` in audio_mix.h: where the per-lane readouts start. */
const METER_LANE_BASE = 7;
const CS_OK = 0;
const CS_ESTATE = -3;
/** `MIX_AUTO_STRIDE` / `MIX_KEY_STRIDE` in audio_mix.h. */
const AUTO_STRIDE = 6;
const KEY_STRIDE = 7;

class BusFxProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.lanes = Math.max(0, (options && options.numberOfInputs ? options.numberOfInputs : 1) - 1);
    this.layout = opts.layout || null;
    this.exports = null;
    this.graph = 0;
    this.failed = false;
    this.sinceMeter = 0;
    this.lanePtr = 0;
    this.outPtr = 0;
    this.meterPtr = 0;
    this.layoutPtr = 0;
    this.layoutBytes = 0;
    this.autoPtr = 0;
    this.autoBytes = 0;
    this.automated = false;
    this.transport = null;
    /** Timeline frame the graph believes is next (null = unknown: set it). */
    this.position = null;
    this.heapBuffer = null;
    this.f32 = null;
    this.port.onmessage = (event) => this.onMessage(event.data);
    const imports = { env: { emscripten_notify_memory_growth() {} } };
    WebAssembly.instantiate(opts.module, imports).then(
      (instance) => this.guarded('init', () => this.onInstance(instance)),
      (err) => this.fail(`instantiate: ${err && err.message ? err.message : err}`),
    );
  }

  onInstance(instance) {
    const ex = instance.exports;
    this.exports = ex;
    if (typeof ex._initialize === 'function') ex._initialize();
    this.lanePtr = ex.malloc((this.lanes + 1) * QUANTUM * 2 * 4);
    this.outPtr = ex.malloc(QUANTUM * 2 * 4);
    this.meterPtr = ex.malloc((METER_LANE_BASE + this.lanes) * 8);
    if (!this.lanePtr || !this.outPtr || !this.meterPtr) {
      this.fail('out of memory');
      return;
    }
    if (this.layout) this.applyLayout(this.layout);
  }

  fail(message) {
    if (this.failed) return;
    this.failed = true;
    this.port.postMessage({ type: 'error', message });
  }

  /** Run `fn` against the module; a trap fails the processor instead of escaping. */
  guarded(what, fn) {
    try {
      return fn();
    } catch (err) {
      this.fail(`${what}: ${err && err.message ? err.message : err}`);
      return undefined;
    }
  }

  views() {
    const buffer = this.exports.memory.buffer;
    if (buffer !== this.heapBuffer) {
      this.heapBuffer = buffer;
      this.f32 = new Float32Array(buffer);
    }
    return this.f32;
  }

  /** Copy the layout's arrays into the heap; returns pointers or null. */
  stage(layout) {
    const ex = this.exports;
    const effects = layout.effects.length > 0 ? layout.effects : new Float64Array(1);
    const bytes = effects.length * 8 + Math.max(1, layout.buses.length) * 4 + 8;
    if (bytes > this.layoutBytes) {
      if (this.layoutPtr) ex.free(this.layoutPtr);
      this.layoutPtr = ex.malloc(bytes);
      this.layoutBytes = this.layoutPtr ? bytes : 0;
      if (!this.layoutPtr) return null;
    }
    const effectsPtr = (this.layoutPtr + 7) & ~7;
    const busesPtr = effectsPtr + effects.length * 8;
    new Float64Array(ex.memory.buffer, effectsPtr, effects.length).set(effects);
    new Int32Array(ex.memory.buffer, busesPtr, layout.buses.length).set(layout.buses);
    return { effectsPtr, effectCount: layout.effectCount, busesPtr };
  }

  applyLayout(layout) {
    this.layout = layout;
    if (!this.exports || this.failed) return;
    this.guarded('layout', () => this.applyLayoutUnguarded(layout));
  }

  applyLayoutUnguarded(layout) {
    const ex = this.exports;
    // The heap holds exactly `this.lanes` lane blocks (the node's inputs); a
    // layout naming more would make the graph read past them.
    const laneCount = layout.buses.length / BUS_STRIDE;
    if (laneCount !== this.lanes) {
      this.fail(`layout has ${laneCount} lane buses, node has ${this.lanes}`);
      return;
    }
    const staged = this.stage(layout);
    if (!staged) {
      this.fail('out of memory');
      return;
    }
    const args = [
      staged.effectsPtr,
      staged.effectCount,
      staged.busesPtr,
      laneCount,
      layout.masterFirst,
      layout.masterCount,
      layout.outputGainDb,
      layout.finalFirst,
      layout.finalCount,
    ];
    if (this.graph) {
      const status = ex.bus_graph_update(this.graph, ...args);
      if (status === CS_OK) {
        this.applyAutomation(layout);
        return;
      }
      // ESTATE = the structure changed: build a new graph below. Anything
      // else (EINVAL, ERANGE, …) means the preview can no longer match.
      if (status !== CS_ESTATE) {
        this.fail(`bus graph rejected the layout update (status ${status})`);
        return;
      }
    }
    const next = ex.bus_graph_create(sampleRate, 2, ...args, layout.flags);
    if (!next) {
      this.fail('bus graph rejected the layout');
      return;
    }
    if (this.graph) ex.bus_graph_destroy(this.graph);
    this.graph = next;
    // A new graph starts at frame 0 with no curves: give it both again.
    this.position = null;
    this.applyAutomation(layout);
    this.port.postMessage({ type: 'ready', latency: ex.bus_graph_latency(next) });
  }

  /** Hand the layout's curves to the graph (an empty set clears them). */
  applyAutomation(layout) {
    const ex = this.exports;
    const rows = layout.automationRows || new Float64Array(0);
    const keys = layout.automationKeys || new Float64Array(0);
    if (rows.length === 0 && !this.automated) return;
    if (typeof ex.bus_graph_set_automation !== 'function') {
      this.fail('this media_engine_fx build has no bus automation');
      return;
    }
    const bytes = (rows.length + Math.max(1, keys.length)) * 8 + 8;
    if (bytes > this.autoBytes) {
      if (this.autoPtr) ex.free(this.autoPtr);
      this.autoPtr = ex.malloc(bytes);
      this.autoBytes = this.autoPtr ? bytes : 0;
      if (!this.autoPtr) {
        this.fail('out of memory');
        return;
      }
    }
    const rowsPtr = (this.autoPtr + 7) & ~7;
    const keysPtr = rowsPtr + rows.length * 8;
    new Float64Array(ex.memory.buffer, rowsPtr, rows.length).set(rows);
    new Float64Array(ex.memory.buffer, keysPtr, keys.length).set(keys);
    const status = ex.bus_graph_set_automation(this.graph, rowsPtr, rows.length / AUTO_STRIDE, keysPtr, keys.length / KEY_STRIDE);
    if (status !== CS_OK) {
      this.fail(`bus graph rejected the automation (status ${status})`);
      return;
    }
    this.automated = rows.length > 0;
  }

  /** Move the graph's automation clock to where the transport says this quantum is. */
  syncPosition(frames) {
    if (!this.automated || !this.transport) return;
    const expected = this.transport.timelineFrame + (currentFrame - this.transport.contextFrame);
    if (this.position === null || Math.abs(expected - this.position) >= 1) {
      this.exports.bus_graph_set_position(this.graph, expected);
    }
    this.position = expected + frames;
  }

  onMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'layout') {
      this.applyLayout(message.layout);
    } else if (message.type === 'transport') {
      this.transport = { timelineFrame: message.timelineFrame, contextFrame: message.contextFrame };
      this.position = null;
    } else if (message.type === 'reset' && this.graph && !this.failed) {
      this.guarded('reset', () => this.exports.bus_graph_reset(this.graph));
    } else if (message.type === 'resetMeter' && this.graph && !this.failed) {
      this.guarded('resetMeter', () => this.exports.bus_graph_reset_meter(this.graph));
    }
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const frames = output[0].length;
    if (!this.graph || this.failed || frames > QUANTUM) {
      passThrough(inputs, output, frames);
      return true;
    }
    const wet = this.guarded('process', () => this.processWet(inputs, output, frames));
    // A trap or a refused block: dry this quantum (and every later one).
    if (wet !== true) passThrough(inputs, output, frames);
    return true;
  }

  /** True once `output` holds the graph's output; false when the graph refused the block. */
  processWet(inputs, output, frames) {
    const heap = this.views();
    const lanes = this.lanes;
    for (let l = 0; l <= lanes; l++) {
      const input = inputs[l];
      const base = (this.lanePtr >> 2) + l * frames * 2;
      if (!input || input.length === 0) {
        heap.fill(0, base, base + frames * 2);
        continue;
      }
      const left = input[0];
      const right = input.length > 1 ? input[1] : input[0];
      for (let i = 0; i < frames; i++) {
        heap[base + 2 * i] = left[i];
        heap[base + 2 * i + 1] = right[i];
      }
    }
    this.syncPosition(frames);
    const status = this.exports.bus_graph_process(this.graph, this.lanePtr, this.outPtr, frames);
    if (status !== CS_OK) {
      this.fail(`bus graph process failed (status ${status})`);
      return false;
    }
    const out = this.views();
    const o = this.outPtr >> 2;
    const left = output[0];
    const right = output.length > 1 ? output[1] : null;
    for (let i = 0; i < frames; i++) {
      left[i] = out[o + 2 * i];
      if (right) right[i] = out[o + 2 * i + 1];
    }
    this.sinceMeter += frames;
    if (this.sinceMeter >= METER_INTERVAL_FRAMES && this.layout && this.layout.flags & 1) {
      this.sinceMeter = 0;
      const capacity = METER_LANE_BASE + lanes;
      const n = this.exports.bus_graph_meters(this.graph, this.meterPtr, capacity);
      if (n > 0) {
        const values = new Float64Array(this.exports.memory.buffer, this.meterPtr, n).slice();
        this.port.postMessage({ type: 'meters', values }, [values.buffer]);
      }
    }
    return true;
  }
}

/** Sum every input into the output, dry. */
function passThrough(inputs, output, frames) {
  for (let c = 0; c < output.length; c++) output[c].fill(0);
  for (const input of inputs) {
    if (!input || input.length === 0) continue;
    for (let c = 0; c < output.length; c++) {
      const src = input[Math.min(c, input.length - 1)];
      const dst = output[c];
      for (let i = 0; i < frames; i++) dst[i] += src[i];
    }
  }
}

registerProcessor('clip-stacker-bus-fx', BusFxProcessor);
