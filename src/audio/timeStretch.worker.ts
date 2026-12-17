/**
 * Offline clip DSP worker: the time stretch's chunked WASM session
 * (`wasmRemapPlanar`) and the clip restoration pass (`applyRestorationToPcm`),
 * off the main thread. Main transfers the planar buffers in and gets them back
 * by transfer (no copies). Protocol below, served through the worker RPC
 * (`src/workers/workerRpc.ts`).
 */

import { loadMediaEngineModule } from '../wasm/mediaEngine';
import { analyzeClipAudio, applyRestorationToPcm, type ClipAudioAnalysis } from '../wasm/mediaEngineRestoration';
import { wasmRemapPlanar } from '../wasm/timeStretch';
import { exposeWorker, withTransfer, type WorkerHandlers } from '../workers/workerRpc';

export interface TimeStretchRequest {
  input: Float32Array;
  inFrames: number;
  channels: number;
  offsets: Float64Array;
  outFrames: number;
  hop: number;
  /** Main's `public/wasm/` base (a worker's own location is its script URL). */
  baseUrl: string;
}

export interface TimeStretchResponse {
  /** Planar output; null = use the JS fallback (module unavailable or failed). */
  output: Float32Array | null;
  /** The request's input, handed back. */
  input: Float32Array;
  error?: string;
}

export interface RestoreRequest {
  /** Planar channels (1 or 2), restored in place and handed back. */
  planes: Float32Array[];
  sampleRate: number;
  /** `packRestorationRows` output. */
  rows: number[];
  baseUrl: string;
}

export interface RestoreResponse {
  planes: Float32Array[];
  /** False = the module could not run (the planes are as sent). */
  applied: boolean;
  error?: string;
}

export interface AnalyzeRequest {
  /** Planar channels (1 or 2), consumed. */
  planes: Float32Array[];
  sampleRate: number;
  /** Restoration rows applied before analysing (empty = none). */
  rows: number[];
  dialogueOnly: boolean;
  hum: boolean;
  baseUrl: string;
}

export interface AnalyzeResponse {
  /** Null = the module could not run. */
  analysis: ClipAudioAnalysis | null;
  error?: string;
}

export type TimeStretchProtocol = {
  remap: { req: TimeStretchRequest; res: TimeStretchResponse };
  restore: { req: RestoreRequest; res: RestoreResponse };
  analyze: { req: AnalyzeRequest; res: AnalyzeResponse };
};

async function analyze(req: AnalyzeRequest): Promise<AnalyzeResponse> {
  try {
    if (!(await loadMediaEngineModule({ baseUrl: req.baseUrl }))) return { analysis: null };
    if (req.rows.length > 0 && !applyRestorationToPcm(req.planes, req.sampleRate, req.rows)) return { analysis: null };
    return { analysis: analyzeClipAudio(req.planes, req.sampleRate, { dialogueOnly: req.dialogueOnly, hum: req.hum }) };
  } catch (err) {
    return { analysis: null, error: err instanceof Error ? err.message : String(err) };
  }
}

async function restore(req: RestoreRequest): Promise<RestoreResponse> {
  try {
    if (!(await loadMediaEngineModule({ baseUrl: req.baseUrl }))) return { planes: req.planes, applied: false };
    return { planes: req.planes, applied: applyRestorationToPcm(req.planes, req.sampleRate, req.rows) };
  } catch (err) {
    return { planes: req.planes, applied: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function remap(req: TimeStretchRequest): Promise<TimeStretchResponse> {
  try {
    const output = await wasmRemapPlanar(req.input, req.inFrames, req.channels, req.offsets, req.outFrames, {
      hop: req.hop,
      baseUrl: req.baseUrl,
    });
    return { output, input: req.input };
  } catch (err) {
    return { output: null, input: req.input, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The worker's whole job, exported so tests can serve it in-process. */
export const timeStretchHandlers: WorkerHandlers<TimeStretchProtocol> = {
  remap: async (req) => {
    const res = await remap(req);
    const transfer: Transferable[] = [res.input.buffer];
    if (res.output) transfer.push(res.output.buffer);
    return withTransfer(res, transfer);
  },
  analyze: (req) => analyze(req),
  restore: async (req) => {
    const res = await restore(req);
    return withTransfer(
      res,
      res.planes.map((plane) => plane.buffer),
    );
  },
};

exposeWorker<TimeStretchProtocol>(timeStretchHandlers);
