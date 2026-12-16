/*
 * clip_stacker bridge over the vendored RNNoise (first-party code; BSD-3 like
 * the rest of this directory). The upstream files in ../src stay byte for
 * byte as released: this translation unit #includes denoise.c, so it can
 * reach upstream's static helpers without patching them. See ../README.md.
 *
 * What it adds over `rnnoise_process_frame`:
 *  - no allocation after `cs_rnnoise_prepare`: the caller owns a state's
 *    memory (`cs_rnnoise_size` bytes) and the GRU state lives inside it;
 *  - a gain floor (the attenuation limit) and the per-bin gains a frame
 *    applied, so a second channel can follow them (`cs_rnnoise_apply_gains`);
 *  - one-shot forward FFTs over upstream's kiss_fft, for hum detection and
 *    the spectrogram's reference values.
 *
 * Samples are in RNNoise's native scale: 16-bit integer range as float.
 */
#ifndef CS_RNNOISE_BRIDGE_H
#define CS_RNNOISE_BRIDGE_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Samples per RNNoise frame (10 ms at 48 kHz). */
#define CS_RNNOISE_FRAME 480
/** Frequency bins of one frame's transform (`CS_RNNOISE_FRAME + 1`). */
#define CS_RNNOISE_BINS 481

typedef struct CsRnnoise CsRnnoise;

/** Bytes one state needs (the caller allocates; any 16-byte-aligned block). */
size_t cs_rnnoise_size(void);

/**
 * Build upstream's shared tables (window, DCT, the 960-point FFT plan) once
 * per process. Allocates the first time only; call it outside real-time
 * code, before the first frame. 0 on success, -1 when the plan cannot be
 * allocated.
 */
int cs_rnnoise_prepare(void);

/** Reset `st` to the start state (upstream's built-in model). Never allocates. */
void cs_rnnoise_init(CsRnnoise* st);

/**
 * Denoise one frame (`CS_RNNOISE_FRAME` samples in, the same out, delayed by
 * one frame by the overlap-add). Every band gain is raised to at least
 * `gain_floor` (1 = no suppression) before it is applied; the network's own
 * state never sees the floor. `gains_out`, when not null, receives the
 * `CS_RNNOISE_BINS` per-bin gains the frame applied (all 1 on a frame
 * RNNoise treats as silence, which it passes through). With a floor of 0 the
 * output is bit for bit `rnnoise_process_frame`'s. Returns the frame's voice
 * probability (0 on silence).
 */
float cs_rnnoise_process(CsRnnoise* st, float* out, const float* in, float gain_floor, float* gains_out);

/**
 * Run `in` through `st`'s high-pass, analysis window, transform and
 * overlap-add with `gains` (`CS_RNNOISE_BINS`) applied: a second channel
 * following another state's gains, with the same delay. Uses only `st`'s
 * analysis / synthesis / high-pass memory, never its network.
 */
void cs_rnnoise_apply_gains(CsRnnoise* st, float* out, const float* in, const float* gains);

/** Largest plan: kiss_fft stores its bit-reversal table as 16-bit ints. */
#define CS_FFT_MAX_POINTS 32768

/**
 * Forward-transform plans for one-shot analyses (allocates; not real time).
 * `nfft` must factor into 2, 3 and 5 and be at most `CS_FFT_MAX_POINTS`;
 * null otherwise or on OOM.
 */
typedef struct CsFftPlan CsFftPlan;
CsFftPlan* cs_fft_plan_create(int nfft);
void cs_fft_plan_destroy(CsFftPlan* plan);
int cs_fft_plan_size(const CsFftPlan* plan);

/**
 * Power spectrum |X[k]|^2 of `nfft` real samples, unscaled (the transform's
 * 1/N is undone), for bins 0 .. nfft / 2. `scratch` holds `2 * nfft`
 * complex values (4 * nfft floats).
 */
void cs_fft_power(const CsFftPlan* plan, const float* in, double* power_out, float* scratch);

#ifdef __cplusplus
}
#endif

#endif
