/*
 * clip_stacker bridge over the vendored RNNoise (first-party code; see
 * rnnoise_bridge.h and ../README.md). Built in place of denoise.c, which it
 * includes: upstream's static helpers stay static, and its one global gets a
 * name that cannot collide with anything else in the media engine.
 *
 * Copyright (c) 2026 clip_stacker contributors. Same BSD-3 terms as ../COPYING.
 */
#define common cs_rnnoise_common
#include "../src/denoise.c"
#undef common

#include "rnnoise_bridge.h"

struct CsRnnoise {
  DenoiseState st;
  /* Upstream callocs these three in rnnoise_init; here they live in the state. */
  float vad_gru[MAX_NEURONS];
  float noise_gru[MAX_NEURONS];
  float denoise_gru[MAX_NEURONS];
};

size_t cs_rnnoise_size(void) { return sizeof(CsRnnoise); }

int cs_rnnoise_prepare(void) {
  check_init();
  return cs_rnnoise_common.kfft ? 0 : -1;
}

void cs_rnnoise_init(CsRnnoise* s) {
  memset(s, 0, sizeof(*s));
  s->st.rnn.model = &rnnoise_model_orig;
  s->st.rnn.vad_gru_state = s->vad_gru;
  s->st.rnn.noise_gru_state = s->noise_gru;
  s->st.rnn.denoise_gru_state = s->denoise_gru;
}

/* The high-pass rnnoise_process_frame runs its input through. */
static const float cs_a_hp[2] = {-1.99599f, 0.99600f};
static const float cs_b_hp[2] = {-2.f, 1.f};

/*
 * RNNoise squares and multiplies its input (energies, pitch correlation), so
 * a sample of 1e-20 already makes subnormal products, which WASM (no FTZ /
 * DAZ) runs many times slower; and a high-Q notch upstream, or the input
 * high-pass itself, decays through that range for seconds. Anything below
 * 1e-10 in 16-bit scale (-290 dBFS) is zeroed, so silence reaches exact
 * zeros and RNNoise's own silence branch, and products stay normal.
 */
static void cs_flush_tiny(float* v, int n) {
  int i;
  for (i = 0; i < n; i++) {
    if (v[i] < 1e-10f && v[i] > -1e-10f) v[i] = 0.f;
  }
}

static void cs_high_pass(DenoiseState* st, float* x, const float* in) {
  biquad(x, st->mem_hp_x, in, cs_b_hp, cs_a_hp, FRAME_SIZE);
  cs_flush_tiny(x, FRAME_SIZE);
  cs_flush_tiny(st->mem_hp_x, 2);
}

float cs_rnnoise_process(CsRnnoise* s, float* out, const float* in, float gain_floor, float* gains_out) {
  /* rnnoise_process_frame, with the floor and the gains' export added. */
  DenoiseState* st = &s->st;
  int i;
  kiss_fft_cpx X[FREQ_SIZE];
  kiss_fft_cpx P[WINDOW_SIZE];
  float x[FRAME_SIZE];
  float Ex[NB_BANDS], Ep[NB_BANDS];
  float Exp[NB_BANDS];
  float features[NB_FEATURES];
  float g[NB_BANDS];
  float gf[FREQ_SIZE] = {1};
  float vad_prob = 0;
  int silence;
  cs_high_pass(st, x, in);
  silence = compute_frame_features(st, X, P, Ex, Ep, Exp, features, x);
  if (!silence) {
    compute_rnn(&st->rnn, g, &vad_prob, features);
    pitch_filter(X, P, Ex, Ep, Exp, g);
    for (i = 0; i < NB_BANDS; i++) {
      float alpha = .6f;
      g[i] = MAX16(g[i], alpha * st->lastg[i]);
      st->lastg[i] = g[i];
    }
    interp_band_gain(gf, g);
    if (gain_floor > 0.f) {
      for (i = 0; i < FREQ_SIZE; i++) gf[i] = MAX16(gf[i], gain_floor);
    }
    for (i = 0; i < FREQ_SIZE; i++) {
      X[i].r *= gf[i];
      X[i].i *= gf[i];
    }
    if (gains_out) RNN_COPY(gains_out, gf, FREQ_SIZE);
  } else if (gains_out) {
    for (i = 0; i < FREQ_SIZE; i++) gains_out[i] = 1.f;
  }
  frame_synthesis(st, out, X);
  return vad_prob;
}

void cs_rnnoise_apply_gains(CsRnnoise* s, float* out, const float* in, const float* gains) {
  DenoiseState* st = &s->st;
  int i;
  kiss_fft_cpx X[FREQ_SIZE];
  float x[FRAME_SIZE];
  float Ex[NB_BANDS];
  cs_high_pass(st, x, in);
  frame_analysis(st, X, Ex, x);
  for (i = 0; i < FREQ_SIZE; i++) {
    X[i].r *= gains[i];
    X[i].i *= gains[i];
  }
  frame_synthesis(st, out, X);
}

struct CsFftPlan {
  kiss_fft_state* state;
  int nfft;
};

static int cs_fft_factors_ok(int n) {
  if (n < 2) return 0;
  while (n % 2 == 0) n /= 2;
  while (n % 3 == 0) n /= 3;
  while (n % 5 == 0) n /= 5;
  return n == 1;
}

CsFftPlan* cs_fft_plan_create(int nfft) {
  CsFftPlan* plan;
  /* kiss_fft keeps its bit-reversal table in 16-bit ints: 32768 points at most. */
  if (!cs_fft_factors_ok(nfft) || nfft > CS_FFT_MAX_POINTS) return NULL;
  plan = (CsFftPlan*)malloc(sizeof(CsFftPlan));
  if (!plan) return NULL;
  plan->state = rnn_fft_alloc(nfft, NULL, NULL, 0);
  plan->nfft = nfft;
  if (!plan->state) {
    free(plan);
    return NULL;
  }
  return plan;
}

void cs_fft_plan_destroy(CsFftPlan* plan) {
  if (!plan) return;
  rnn_fft_free(plan->state, 0);
  free(plan);
}

int cs_fft_plan_size(const CsFftPlan* plan) { return plan ? plan->nfft : 0; }

void cs_fft_power(const CsFftPlan* plan, const float* in, double* power_out, float* scratch) {
  const int n = plan->nfft;
  kiss_fft_cpx* fin = (kiss_fft_cpx*)scratch;
  kiss_fft_cpx* fout = fin + n;
  /* The forward transform scales by 1 / n; undo it in double. */
  const double scale = (double)n;
  int i;
  for (i = 0; i < n; i++) {
    fin[i].r = in[i];
    fin[i].i = 0.f;
  }
  rnn_fft(plan->state, fin, fout, 0);
  for (i = 0; i <= n / 2; i++) {
    const double re = (double)fout[i].r * scale;
    const double im = (double)fout[i].i * scale;
    power_out[i] = re * re + im * im;
  }
}
