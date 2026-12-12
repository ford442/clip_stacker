/**
 * Bus automation, preview vs export: the shipped worklet running the shipped
 * `media_engine_fx.wasm` against the export premix (`media_engine.wasm`),
 * with keyframed EQ gain, compressor threshold and duck depth — the null
 * test of #369's acceptance criteria — plus the worklet's transport clock.
 */

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Track } from '../types';
import type { Keyframe } from '../automation/curve';
import { automationKey } from '../automation/params';
import { createBusEffect, type BusEffect, type BusEqEffect } from '../audio/audioBus';
import { planBusGraph, type BusGraphPlan } from '../audio/fxGraph';
import { busLayoutMessage } from './audioFx';
import {
  _resetMediaEngineLoadStateForTests,
  loadMediaEngineModule,
  openTimelineMixStream,
  type ClipPcm,
} from './mediaEngine';
import {
  WORKLET_QUANTUM as QUANTUM,
  WORKLET_RATE as RATE,
  loadFxModule,
  loadProcessorClass,
  waitForReady,
  type Processor,
  type ProcessorClass,
} from './audioFxWorklet.test.helpers';

function withoutAutomation<T extends { automation?: unknown }>(track: T): Omit<T, 'automation'> {
  const { automation: _automation, ...rest } = track;
  return rest;
}

const WASM_BASE = pathToFileURL(path.resolve(process.cwd(), 'public/wasm') + path.sep).href;

let fxModule: WebAssembly.Module;
let Processor: ProcessorClass;
const scope = globalThis as { currentFrame?: number };

beforeAll(async () => {
  fxModule = await loadFxModule();
  Processor = loadProcessorClass();
});

beforeEach(() => {
  _resetMediaEngineLoadStateForTests();
  scope.currentFrame = 0;
});

async function startProcessor(plan: BusGraphPlan): Promise<{ proc: Processor; latency: number }> {
  const proc = new Processor({
    numberOfInputs: plan.laneTrackIds.length + 1,
    processorOptions: { module: fxModule, layout: busLayoutMessage(plan, false) },
  });
  return { proc, latency: await waitForReady(proc) };
}

/** Planar lanes through the processor in render quanta, `currentFrame` advancing from `contextStart`. */
function runProcessor(proc: Processor, lanes: Float32Array[][], frames: number, contextStart = 0): Float32Array[] {
  const out = [new Float32Array(frames), new Float32Array(frames)];
  for (let begin = 0; begin < frames; begin += QUANTUM) {
    const n = Math.min(QUANTUM, frames - begin);
    scope.currentFrame = contextStart + begin;
    const inputs = lanes.map((lane) => lane.map((plane) => plane.slice(begin, begin + n)));
    inputs.push([]);
    const outputs = [[new Float32Array(n), new Float32Array(n)]];
    expect(proc.process(inputs, outputs)).toBe(true);
    out[0]!.set(outputs[0]![0]!, begin);
    out[1]!.set(outputs[0]![1]!, begin);
  }
  return out;
}

function tone(seconds: number, freq: number, level: number, wobble = 0): Float32Array[] {
  const n = Math.round(seconds * RATE);
  const planes = [new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const env = 1 - wobble + wobble * Math.abs(Math.sin(2 * Math.PI * 0.7 * t));
    planes[0]![i] = level * env * Math.sin(2 * Math.PI * freq * t);
    planes[1]![i] = level * env * Math.sin(2 * Math.PI * (freq * 1.01) * t);
  }
  return planes;
}

async function exportMix(plan: BusGraphPlan, lanes: Float32Array[][], frames: number): Promise<Float32Array[]> {
  const pcm: Record<string, ClipPcm> = {};
  plan.laneTrackIds.forEach((id, i) => {
    pcm[id] = { sampleRate: RATE, channelData: lanes[i]! };
  });
  const entries = plan.laneTrackIds.map((id) => ({
    clipId: id,
    timelineStart: 0,
    duration: frames / RATE,
    bufferOffset: 0,
    volume: 1,
    audioFadeIn: 0,
    audioFadeOut: 0,
    bus: plan.laneIndex.get(id)!,
  }));
  const stream = await openTimelineMixStream(entries, pcm, {
    baseUrl: WASM_BASE,
    sampleRate: RATE,
    durationSec: frames / RATE,
    chunkFrames: 48000,
    bus: plan,
  });
  expect(stream).not.toBeNull();
  const out = [new Float32Array(frames), new Float32Array(frames)];
  try {
    for await (const chunk of stream!) {
      for (let i = 0; i < chunk.frameCount; i++) {
        out[0]![chunk.startFrame + i] = chunk.frames[i * 2]!;
        out[1]![chunk.startFrame + i] = chunk.frames[i * 2 + 1]!;
      }
    }
  } finally {
    stream!.close();
  }
  return out;
}

function pad(lanes: Float32Array[][], extra: number): Float32Array[][] {
  return lanes.map((lane) =>
    lane.map((plane) => {
      const p = new Float32Array(plane.length + extra);
      p.set(plane);
      return p;
    }),
  );
}

const keys = (...k: Keyframe[]): Keyframe[] => k;

function automatedProject(): { tracks: Track[]; eq: BusEqEffect; comp: BusEffect } {
  const eq: BusEqEffect = {
    ...(createBusEffect('eq') as BusEqEffect),
    bands: [
      { type: 'peaking', frequency: 1000, gainDb: 0, q: 1, enabled: true },
      { type: 'highShelf', frequency: 6000, gainDb: 2, q: 0.7071, enabled: true },
    ],
  };
  const comp = { ...createBusEffect('compressor'), thresholdDb: -20 } as BusEffect;
  const tracks: Track[] = [
    {
      id: 'dialogue',
      kind: 'video',
      items: [],
      audioFx: [eq, comp],
      automation: {
        // Every segment shape: value bezier with overshoot, hold, legacy ease, linear.
        [automationKey('bus.eq.0.gainDb', eq.id)]: keys(
          { t: 0, value: -12, interp: 'bezier', outT: 0.6, outV: 20, inT: -0.3, inV: -4 },
          { t: 2, value: 9, interp: 'hold' },
          { t: 3.1, value: -6, easing: { type: 'bezier', x1: 0.42, y1: 0, x2: 0.58, y2: 1 } },
          { t: 4.5, value: 3 },
        ),
        [automationKey('bus.compressor.thresholdDb', comp.id)]: keys({ t: 0.5, value: -30 }, { t: 5, value: -10 }),
      },
    },
    {
      id: 'music',
      kind: 'audio',
      items: [],
      duck: { sourceTrackId: 'dialogue', depthDb: 6, thresholdDb: -40, attack: 0.04, hold: 0.1, release: 0.3 },
      automation: { [automationKey('bus.duck.depthDb')]: keys({ t: 0, value: 3 }, { t: 6, value: 18 }) },
    },
  ];
  return { tracks, eq, comp };
}

describe('bus automation: AudioWorklet preview vs export premix', () => {
  it('automated EQ gain, compressor threshold and duck depth null below -90 dBFS', async () => {
    expect(await loadMediaEngineModule({ baseUrl: WASM_BASE })).not.toBeNull();
    const { tracks } = automatedProject();
    const plan = planBusGraph(tracks, undefined);
    expect(plan.automation.rows.length).toBe(3 * 6);
    const seconds = 6;
    const frames = seconds * RATE;
    const lanes = [tone(seconds, 1000, 0.5, 0.6), tone(seconds, 220, 0.4)];

    const exported = await exportMix(plan, lanes, frames);
    const { proc, latency } = await startProcessor(plan);
    const previewed = runProcessor(proc, pad(lanes, latency), frames + latency);
    let worst = 0;
    for (let c = 0; c < 2; c++) {
      for (let i = 0; i < frames; i++) worst = Math.max(worst, Math.abs(exported[c]![i]! - previewed[c]![i + latency]!));
    }
    expect(20 * Math.log10(Math.max(worst, 1e-30))).toBeLessThan(-90);

    // ...and the curves did something: the same project without them differs.
    const still = planBusGraph(
      tracks.map(({ automation: _a, ...t }) => t),
      undefined,
    );
    expect(still.automation.rows).toEqual([]);
    const dry = await exportMix(still, lanes, frames);
    let moved = 0;
    for (let i = 0; i < frames; i++) moved = Math.max(moved, Math.abs(dry[0]![i]! - exported[0]![i]!));
    expect(moved).toBeGreaterThan(0.05);
  }, 60_000);

  it('follows the transport: a playhead at 3 s hears the curve at 3 s', async () => {
    const eq: BusEqEffect = {
      ...(createBusEffect('eq') as BusEqEffect),
      bands: [{ type: 'peaking', frequency: 1000, gainDb: 0, q: 1, enabled: true }],
    };
    const tracks: Track[] = [
      {
        id: 'a',
        kind: 'audio',
        items: [],
        audioFx: [eq],
        automation: { [automationKey('bus.eq.0.gainDb', eq.id)]: keys({ t: 0, value: 0, interp: 'hold' }, { t: 2, value: -24 }) },
      },
    ];
    const plan = planBusGraph(tracks, undefined);
    const frames = RATE / 2;
    const lanes = [tone(0.5, 1000, 0.25)];
    const rms = (x: Float32Array) => {
      let sum = 0;
      for (let i = frames / 2; i < frames; i++) sum += x[i]! ** 2;
      return Math.sqrt(sum / (frames / 2));
    };
    const unity = 0.25 / Math.SQRT2;

    const { proc: atStart } = await startProcessor(plan);
    expect(20 * Math.log10(rms(runProcessor(atStart, lanes, frames)[0]!) / unity)).toBeCloseTo(0, 0);

    const { proc: seeked } = await startProcessor(plan);
    // Timeline frame 3 s enters the graph at context frame 10 000.
    seeked.port.onmessage!({ data: { type: 'transport', timelineFrame: 3 * RATE, contextFrame: 10_000 } });
    const late = runProcessor(seeked, lanes, frames, 10_000)[0]!;
    expect(20 * Math.log10(rms(late) / unity)).toBeLessThan(-20);

    // Clearing the curves (a layout without them) puts the layout value back.
    seeked.port.onmessage!({ data: { type: 'layout', layout: busLayoutMessage(planBusGraph([withoutAutomation(tracks[0]!)], undefined), false) } });
    const cleared = runProcessor(seeked, lanes, frames, 10_000 + frames)[0]!;
    expect(20 * Math.log10(rms(cleared) / unity)).toBeCloseTo(0, 0);
    expect(seeked.port.posted.some((m) => (m as { type?: string }).type === 'error')).toBe(false);
  }, 30_000);
});
