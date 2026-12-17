// Host tests for audio restoration (restoration.h): the RNNoise bridge, the
// denoiser as a bus stage and in the clip chain, de-hum and mains detection,
// the de-clicker, the de-plosive, the voice-keyed duck, and the spectrum
// reference the spectrogram is checked against. Measured on the synthetic
// fixtures in restoration_fixtures.h.
//
//   restoration_tests --list

#include "audio_mix.h"
#include "bus.h"
#include "host_test.h"
#include "restoration.h"
#include "restoration_fixtures.h"
#include "rnnoise.h"
#include "rnnoise_bridge.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <vector>

using namespace restoration_fixtures;
using media_engine::DeClick;
using media_engine::DeHum;
using media_engine::DePlosive;
using media_engine::Denoiser;

namespace {

using Fx = std::vector<double>;

Fx row(int kind) {
  Fx r(MIX_FX_STRIDE, 0.0);
  r[MIX_FX_KIND] = kind;
  r[MIX_FX_ENABLED] = 1;
  return r;
}

Fx denoise_row(double amount = 1.0, double range_db = 30.0) {
  Fx r = row(MIX_FX_DENOISE);
  r[MIX_FX_AMOUNT] = amount;
  r[MIX_FX_RANGE_DB] = range_db;
  return r;
}

Fx dehum_row(double f0, int harmonics = 8, double q = 30.0) {
  Fx r = row(MIX_FX_DEHUM);
  r[MIX_FX_FREQ] = f0;
  r[MIX_FX_Q] = q;
  r[MIX_FX_MODE] = harmonics;
  return r;
}

Fx deplosive_row(double freq = 150, double threshold_db = -24, double ratio = 4, double range_db = 18) {
  Fx r = row(MIX_FX_DEPLOSIVE);
  r[MIX_FX_FREQ] = freq;
  r[MIX_FX_THRESHOLD_DB] = threshold_db;
  r[MIX_FX_RATIO] = ratio;
  r[MIX_FX_RANGE_DB] = range_db;
  r[MIX_FX_ATTACK] = 0.002;
  r[MIX_FX_RELEASE] = 0.08;
  return r;
}

Fx declick_row(double threshold_db = 18, double longest = 0.002) {
  Fx r = row(MIX_FX_DECLICK);
  r[MIX_FX_THRESHOLD_DB] = threshold_db;
  r[MIX_FX_HOLD] = longest;
  return r;
}

Fx ducker(int key, double depth_db, double threshold_db, int mode) {
  Fx r = row(MIX_FX_DUCKER);
  r[MIX_FX_KEY] = key;
  r[MIX_FX_RANGE_DB] = depth_db;
  r[MIX_FX_THRESHOLD_DB] = threshold_db;
  r[MIX_FX_ATTACK] = 0.01;
  r[MIX_FX_HOLD] = 0.1;
  r[MIX_FX_RELEASE] = 0.2;
  r[MIX_FX_MODE] = mode;
  return r;
}

Fx join(std::initializer_list<Fx> rows) {
  Fx out;
  for (const Fx& r : rows) out.insert(out.end(), r.begin(), r.end());
  return out;
}

int count_rows(const Fx& rows) { return static_cast<int>(rows.size() / MIX_FX_STRIDE); }

/** Run mono `x` through a restoration session (one call per `block` frames); output delayed by its latency. */
std::vector<float> restore(const Fx& rows, std::vector<float> x, int block = 1 << 30, int* latency = nullptr) {
  RestorationSession* s = restoration_session_create(kRate, 1, rows.data(), count_rows(rows));
  CHECK(s != nullptr);
  if (!s) return x;
  if (latency) *latency = restoration_session_latency(s);
  const int frames = static_cast<int>(x.size());
  for (int begin = 0; begin < frames; begin += block) {
    const int n = std::min(block, frames - begin);
    CHECK(restoration_session_process(s, x.data() + begin, n, 1) == CS_OK);
  }
  restoration_session_destroy(s);
  return x;
}

/** One bus lane holding `rows`, mono `x` duplicated to stereo, processed in `quantum` blocks; returns left. */
std::vector<float> through_lane(const Fx& rows, const std::vector<float>& x, int quantum = 128,
                                double* gr_peak = nullptr) {
  const int bus[] = {0, count_rows(rows), 0};
  BusGraphHandle* g =
      bus_graph_create(kRate, 2, rows.data(), count_rows(rows), bus, 1, 0, 0, 0.0, 0, 0, MIX_BUS_FLAG_METER);
  CHECK(g != nullptr);
  if (!g) return x;
  const int frames = static_cast<int>(x.size());
  std::vector<float> out(x.size());
  std::vector<float> in(static_cast<size_t>(quantum) * 4);
  std::vector<float> y(static_cast<size_t>(quantum) * 2);
  double meters[16];
  double peak = 0.0;
  for (int begin = 0; begin < frames; begin += quantum) {
    const int n = std::min(quantum, frames - begin);
    std::fill(in.begin(), in.end(), 0.f);
    for (int i = 0; i < n; ++i) in[2 * i] = in[2 * i + 1] = x[static_cast<size_t>(begin + i)];
    bus_graph_process(g, in.data(), y.data(), n);
    for (int i = 0; i < n; ++i) out[static_cast<size_t>(begin + i)] = y[2 * static_cast<size_t>(i)];
    if (bus_graph_meters(g, meters, 16) > MIX_METER_LANE_GR) peak = std::max(peak, meters[MIX_METER_LANE_GR]);
  }
  if (gr_peak) *gr_peak = peak;
  bus_graph_destroy(g);
  return out;
}

/** `x` shifted later by `delay` frames (zeros in front), same length. */
std::vector<float> delayed(const std::vector<float>& x, int delay) {
  std::vector<float> out(x.size(), 0.f);
  for (size_t i = static_cast<size_t>(delay); i < x.size(); ++i) out[i] = x[i - static_cast<size_t>(delay)];
  return out;
}

/** RMS of a - b over [begin, end) in dB relative to b's RMS there. */
double residual_db(const std::vector<float>& a, const std::vector<float>& b, size_t begin, size_t end) {
  double e = 0.0;
  double r = 0.0;
  for (size_t i = begin; i < end; ++i) {
    const double d = static_cast<double>(a[i]) - b[i];
    e += d * d;
    r += static_cast<double>(b[i]) * b[i];
  }
  return 10.0 * std::log10(std::max(e, 1e-30) / std::max(r, 1e-30));
}

}  // namespace

// ---------------------------------------------------------------------------
// RNNoise bridge

TEST_CASE(bridge_without_a_floor_is_upstream_rnnoise_bit_for_bit) {
  const auto x = mix(speech(3.0, 11), pink(3.0, 12, 0.02));
  DenoiseState* upstream = rnnoise_create(nullptr);
  CHECK(cs_rnnoise_prepare() == 0);
  auto* ours = static_cast<CsRnnoise*>(std::malloc(cs_rnnoise_size()));
  cs_rnnoise_init(ours);
  int mismatches = 0;
  int vad_mismatches = 0;
  for (size_t at = 0; at + CS_RNNOISE_FRAME <= x.size(); at += CS_RNNOISE_FRAME) {
    float in[CS_RNNOISE_FRAME];
    float a[CS_RNNOISE_FRAME];
    float b[CS_RNNOISE_FRAME];
    for (int i = 0; i < CS_RNNOISE_FRAME; ++i) in[i] = x[at + static_cast<size_t>(i)] * 32768.f;
    const float va = rnnoise_process_frame(upstream, a, in);
    const float vb = cs_rnnoise_process(ours, b, in, 0.f, nullptr);
    mismatches += std::memcmp(a, b, sizeof(a)) != 0;
    vad_mismatches += va != vb;
  }
  CHECK(mismatches == 0);
  CHECK(vad_mismatches == 0);
  rnnoise_destroy(upstream);
  std::free(ours);
}

TEST_CASE(fft_plans_stop_at_the_bit_reversal_limit) {
  CsFftPlan* ok = cs_fft_plan_create(CS_FFT_MAX_POINTS);
  CHECK(ok != nullptr);
  cs_fft_plan_destroy(ok);
  CHECK(cs_fft_plan_create(2 * CS_FFT_MAX_POINTS) == nullptr);
  CHECK(cs_fft_plan_create(7 * 64) == nullptr);
  CHECK(cs_fft_plan_create(1) == nullptr);
}

// ---------------------------------------------------------------------------
// Denoiser

TEST_CASE(denoiser_cuts_pink_noise_and_keeps_speech) {
  // Shadow measurement: the network runs on speech + noise; its per-bin
  // gains are applied to the speech and the noise separately (the bridge's
  // second-channel path), so what was removed from each is measured exactly.
  std::vector<unsigned char> talking;
  const auto voice = speech(12.0, 1, &talking);
  const auto noise = pink(12.0, 2, 0.03);  // 8.7 dB SNR
  const auto noisy = mix(voice, noise);
  auto* net = static_cast<CsRnnoise*>(std::malloc(cs_rnnoise_size()));
  auto* sv = static_cast<CsRnnoise*>(std::malloc(cs_rnnoise_size()));
  auto* sn = static_cast<CsRnnoise*>(std::malloc(cs_rnnoise_size()));
  cs_rnnoise_init(net);
  cs_rnnoise_init(sv);
  cs_rnnoise_init(sn);
  const size_t n = noisy.size() / CS_RNNOISE_FRAME * CS_RNNOISE_FRAME;
  std::vector<float> out_voice(n);
  std::vector<float> out_noise(n);
  float gains[CS_RNNOISE_BINS];
  const float floor = static_cast<float>(std::pow(10.0, -30.0 / 20.0));
  double vad_talking = 0.0;
  double vad_pause = 0.0;
  int hops_talking = 0;
  int hops_pause = 0;
  for (size_t at = 0; at < n; at += CS_RNNOISE_FRAME) {
    float in[CS_RNNOISE_FRAME];
    float in_v[CS_RNNOISE_FRAME];
    float in_n[CS_RNNOISE_FRAME];
    float scratch[CS_RNNOISE_FRAME];
    int active = 0;
    for (int i = 0; i < CS_RNNOISE_FRAME; ++i) {
      const size_t t = at + static_cast<size_t>(i);
      in[i] = noisy[t] * 32768.f;
      in_v[i] = voice[t] * 32768.f;
      in_n[i] = noise[t] * 32768.f;
      active += talking[t];
    }
    const float vad = cs_rnnoise_process(net, scratch, in, floor, gains);
    cs_rnnoise_apply_gains(sv, &out_voice[at], in_v, gains);
    cs_rnnoise_apply_gains(sn, &out_noise[at], in_n, gains);
    if (active > CS_RNNOISE_FRAME / 2) {
      vad_talking += vad;
      ++hops_talking;
    } else if (active == 0) {
      vad_pause += vad;
      ++hops_pause;
    }
  }
  // Output is one hop late; skip the first half second (the network settling).
  const size_t begin = kRate / 2;
  const size_t len = n - CS_RNNOISE_FRAME - begin;
  double in_v = 0, out_v = 0, in_n = 0, out_n = 0, in_np = 0, out_np = 0;
  for (size_t i = 0; i < len; ++i) {
    const size_t t = begin + i;
    const double ov = out_voice[t + CS_RNNOISE_FRAME] / 32768.0;
    const double on = out_noise[t + CS_RNNOISE_FRAME] / 32768.0;
    in_v += static_cast<double>(voice[t]) * voice[t];
    out_v += ov * ov;
    in_n += static_cast<double>(noise[t]) * noise[t];
    out_n += on * on;
    if (!talking[t]) {
      in_np += static_cast<double>(noise[t]) * noise[t];
      out_np += on * on;
    }
  }
  const double noise_reduction = 10.0 * std::log10(in_n / out_n);
  const double pause_reduction = 10.0 * std::log10(in_np / out_np);
  const double speech_loss = 10.0 * std::log10(in_v / out_v);
  const double snr_gain = 10.0 * std::log10(out_v / out_n) - 10.0 * std::log10(in_v / in_n);
  std::printf("    noise -%.1f dB (pauses -%.1f dB), speech -%.2f dB, SNR +%.1f dB, VAD %.2f talking / %.2f pauses\n",
              noise_reduction, pause_reduction, speech_loss, snr_gain, vad_talking / hops_talking,
              vad_pause / hops_pause);
  CHECK_GE(pause_reduction, 15.0);
  CHECK_GE(noise_reduction, 6.0);
  CHECK_GE(snr_gain, 5.0);
  CHECK_LE(speech_loss, 2.0);
  CHECK_GE(vad_talking / hops_talking, 0.7);
  CHECK_LE(vad_pause / hops_pause, 0.2);
  std::free(net);
  std::free(sv);
  std::free(sn);
}

TEST_CASE(denoiser_stage_quiets_the_pauses_by_10_db) {
  // The bus stage end to end: speech + pink noise through a lane, the noise
  // floor in the pauses measured before and after (latency removed).
  std::vector<unsigned char> talking;
  const auto voice = speech(10.0, 21, &talking);
  const auto noisy = mix(voice, pink(10.0, 22, 0.02));
  double gr = 0.0;
  const auto out = through_lane(denoise_row(), noisy, 128, &gr);
  double in_p = 0.0;
  double out_p = 0.0;
  for (size_t t = kRate; t + Denoiser::kLatency < noisy.size(); ++t) {
    // Well inside a pause: no speech within 30 ms either side.
    bool quiet = true;
    for (size_t k = t - 1440; k < t + 1440 && quiet && k < talking.size(); k += 120) quiet = !talking[k];
    if (!quiet) continue;
    in_p += static_cast<double>(noisy[t]) * noisy[t];
    const double o = out[t + Denoiser::kLatency];
    out_p += o * o;
  }
  const double reduction = 10.0 * std::log10(in_p / out_p);
  std::printf("    pause floor -%.1f dB, lane gain-reduction peak %.1f dB\n", reduction, gr);
  CHECK_GE(reduction, 10.0);
  CHECK_LE(reduction, 31.0);  // the 30 dB attenuation limit holds
  CHECK_GE(gr, 6.0);
}

TEST_CASE(denoiser_latency_is_two_hops_and_amount_zero_is_the_delayed_input) {
  const auto x = mix(speech(2.0, 31), pink(2.0, 32, 0.01));
  const auto dry = through_lane(denoise_row(0.0), x, 100);
  CHECK(dry == delayed(x, Denoiser::kLatency));
  // Wet: the speech comes out aligned at kLatency (cross-correlation peak).
  const auto wet = through_lane(denoise_row(1.0), x, 128);
  int best = 0;
  double best_c = -1.0;
  for (int lag = Denoiser::kLatency - 64; lag <= Denoiser::kLatency + 64; ++lag) {
    double c = 0.0;
    for (size_t i = kRate / 2; i + static_cast<size_t>(lag) < x.size(); ++i) c += x[i] * wet[i + static_cast<size_t>(lag)];
    if (c > best_c) {
      best_c = c;
      best = lag;
    }
  }
  CHECK(best == Denoiser::kLatency);
  RestorationSession* s = restoration_session_create(kRate, 2, denoise_row().data(), 1);
  CHECK(restoration_session_latency(s) == Denoiser::kLatency);
  restoration_session_destroy(s);
}

TEST_CASE(denoiser_output_does_not_depend_on_blocking) {
  const auto x = mix(speech(3.0, 41), pink(3.0, 42, 0.02));
  const Fx rows = join({dehum_row(50.0, 4), denoise_row(0.8, 24), deplosive_row()});
  CHECK(through_lane(rows, x, 128) == through_lane(rows, x, 1000));
  CHECK(through_lane(rows, x, 128) == through_lane(rows, x, 77));
  const Fx clip = join({declick_row(), dehum_row(50.0, 4), deplosive_row(), denoise_row(0.8, 24)});
  CHECK(restore(clip, x, 4096) == restore(clip, x, 333));
}

TEST_CASE(rnnoise_states_are_pooled_across_graph_builds) {
  const Fx rows = denoise_row();
  const int bus[] = {0, 1, 0};
  BusGraphHandle* g = bus_graph_create(kRate, 2, rows.data(), 1, bus, 1, 0, 0, 0.0, 0, 0, 0);
  CHECK(g != nullptr);
  const int before = media_engine::RnnoiseHandle::pooled();
  bus_graph_destroy(g);
  // Stereo: mid and side states go back to the pool, and the next build takes them.
  CHECK(media_engine::RnnoiseHandle::pooled() == before + 2);
  g = bus_graph_create(kRate, 2, rows.data(), 1, bus, 1, 0, 0, 0.0, 0, 0, 0);
  CHECK(media_engine::RnnoiseHandle::pooled() == before);
  bus_graph_destroy(g);
}

TEST_CASE(retune_changes_amount_in_place_and_refuses_structure_changes) {
  Fx rows = join({denoise_row(1.0), ducker(0, 9, -40, MIX_DUCK_KEY_LEVEL)});
  const int bus[] = {0, 1, 0, 1, 1, 0};
  BusGraphHandle* g = bus_graph_create(kRate, 2, rows.data(), 2, bus, 2, 0, 0, 0.0, 0, 0, 0);
  CHECK(g != nullptr);
  CHECK(bus_graph_latency(g) == Denoiser::kLatency);
  rows[MIX_FX_AMOUNT] = 0.5;
  rows[MIX_FX_RANGE_DB] = 12;
  CHECK(bus_graph_update(g, rows.data(), 2, bus, 2, 0, 0, 0.0, 0, 0) == CS_OK);
  // The duck's key mode decides which lanes carry a voice detector: structure.
  rows[MIX_FX_STRIDE + MIX_FX_MODE] = MIX_DUCK_KEY_VOICE;
  CHECK(bus_graph_update(g, rows.data(), 2, bus, 2, 0, 0, 0.0, 0, 0) == CS_ESTATE);
  rows[MIX_FX_STRIDE + MIX_FX_MODE] = MIX_DUCK_KEY_LEVEL;
  // A de-hum in the denoiser's place is a new stage sequence.
  Fx swapped = rows;
  std::copy_n(dehum_row(50).begin(), MIX_FX_STRIDE, swapped.begin());
  CHECK(bus_graph_update(g, swapped.data(), 2, bus, 2, 0, 0, 0.0, 0, 0) == CS_ESTATE);
  bus_graph_destroy(g);

  // De-hum: frequency and harmonic count retune in place.
  Fx hum_rows = dehum_row(50, 4);
  const int one[] = {0, 1, 0};
  g = bus_graph_create(kRate, 2, hum_rows.data(), 1, one, 1, 0, 0, 0.0, 0, 0, 0);
  hum_rows[MIX_FX_FREQ] = 60;
  hum_rows[MIX_FX_MODE] = 8;
  CHECK(bus_graph_update(g, hum_rows.data(), 1, one, 1, 0, 0, 0.0, 0, 0) == CS_OK);
  bus_graph_destroy(g);
}

TEST_CASE(denoise_amount_is_automatable) {
  const Fx rows = denoise_row(1.0);
  const int bus[] = {0, 1, 0};
  BusGraphHandle* g = bus_graph_create(kRate, 2, rows.data(), 1, bus, 1, 0, 0, 0.0, 0, 0, 0);
  const double auto_rows[] = {0, MIX_FX_AMOUNT, 0, 2, 0, 1};
  const double keys[] = {0, 1, MIX_EASING_LINEAR, 0, 0, 1, 1, 1, 0, MIX_EASING_LINEAR, 0, 0, 1, 1};
  CHECK(bus_graph_set_automation(g, auto_rows, 1, keys, 2) == CS_OK);
  bus_graph_destroy(g);
}

// ---------------------------------------------------------------------------
// De-hum

TEST_CASE(dehum_removes_mains_hum_by_30_db_and_leaves_the_rest) {
  for (const double f0 : {50.0, 60.0}) {
    const auto clean = mix(speech(8.0, 51), pink(8.0, 52, 0.005));
    const auto buzz = hum(8.0, f0, 8, 0.02);
    const Fx rows = dehum_row(f0, 8, 30);
    const auto out_hum = through_lane(rows, buzz);
    const auto out_clean = through_lane(rows, clean);
    const size_t begin = 2 * kRate;
    const size_t n = buzz.size() - begin;
    double worst = 1e9;
    for (int k = 1; k <= 8; ++k) {
      const double cut = 20.0 * std::log10(tone_amplitude(&buzz[begin], n, f0 * k) /
                                           std::max(tone_amplitude(&out_hum[begin], n, f0 * k), 1e-12));
      worst = std::min(worst, cut);
    }
    const double change = power_db(&out_clean[begin], n) - power_db(&clean[begin], n);
    std::printf("    %.0f Hz: worst harmonic -%.1f dB, programme %.2f dB\n", f0, worst, change);
    CHECK_GE(worst, 30.0);
    // Eight constant-Q notches up to 400 Hz take their bandwidth (about 60 Hz
    // in all) out of a voice whose energy sits in the same octaves.
    CHECK_LE(std::fabs(change), 1.5);
  }
}

TEST_CASE(mains_detection_finds_50_and_60_hz_and_no_false_hum) {
  struct Case {
    double f0;
    uint64_t seed;
  };
  for (const Case c : {Case{50.0, 61}, Case{60.0, 62}, Case{49.9, 63}, Case{60.2, 64}, Case{50.15, 65}}) {
    const auto x = mix(mix(speech(6.0, c.seed), pink(6.0, c.seed + 100, 0.005)), hum(6.0, c.f0, 8, 0.02));
    double out[2] = {0, 0};
    CHECK(hum_detect(x.data(), static_cast<int>(x.size()), kRate, out, 2) == 2);
    std::printf("    %.2f Hz -> %.4f Hz (%.1f dB)\n", c.f0, out[0], out[1]);
    CHECK_NEAR(out[0], c.f0, 0.01);
    // Notches tuned to the detected value still take 30 dB off every harmonic.
    const auto buzz = hum(6.0, c.f0, 8, 0.02);
    const auto cleaned = through_lane(dehum_row(out[0], 8, 30), buzz);
    const size_t begin = 2 * kRate;
    for (int k = 1; k <= 8; ++k) {
      const double cut = 20.0 * std::log10(tone_amplitude(&buzz[begin], buzz.size() - begin, c.f0 * k) /
                                           tone_amplitude(&cleaned[begin], buzz.size() - begin, c.f0 * k));
      CHECK_GE(cut, 30.0);
    }
  }
  for (uint64_t seed : {71, 72, 73}) {
    const auto x = mix(speech(6.0, seed), pink(6.0, seed + 100, 0.01));
    double out[2] = {-1, -1};
    CHECK(hum_detect(x.data(), static_cast<int>(x.size()), kRate, out, 2) == 2);
    CHECK(out[0] == 0.0);
  }
  // Too short to analyse: no hum, no error.
  const auto tiny = hum(0.05, 50, 2, 0.1);
  double out[2] = {-1, -1};
  CHECK(hum_detect(tiny.data(), static_cast<int>(tiny.size()), kRate, out, 2) == 2);
  CHECK(out[0] == 0.0);
  CHECK(hum_detect(nullptr, 10, kRate, out, 2) == CS_EINVAL);
}

// ---------------------------------------------------------------------------
// De-click

TEST_CASE(declick_removes_clicks_and_leaves_the_rest) {
  const auto clean = mix(speech(6.0, 81), pink(6.0, 82, 0.003));
  auto crackly = clean;
  Rng rng(83);
  std::vector<size_t> at;
  for (int i = 0; i < 40; ++i) {
    const size_t t = static_cast<size_t>((0.3 + 5.4 * i / 40.0) * kRate) + static_cast<size_t>(rng.uniform() * 2000);
    const int width = 1 + static_cast<int>(rng.uniform() * 6);
    const double amp = (rng.uniform() < 0.5 ? -1 : 1) * (0.2 + 0.4 * rng.uniform());
    for (int k = 0; k < width; ++k) crackly[t + static_cast<size_t>(k)] += static_cast<float>(amp * (k % 2 ? 0.6 : 1.0));
    at.push_back(t);
  }
  int latency = 0;
  const auto out = restore(declick_row(), crackly, 1024, &latency);
  CHECK(latency == DeClick::kBlock + DeClick::kContext - 1);
  const auto aligned = delayed(clean, latency);
  const auto aligned_in = delayed(crackly, latency);
  // Click count: samples off the clean signal by more than 0.1 (every click
  // is at least 0.2; an interpolated stretch of voice misses by up to ~0.06).
  auto clicks = [&](const std::vector<float>& y) {
    int n = 0;
    for (size_t i = static_cast<size_t>(latency); i < y.size(); ++i) n += std::fabs(y[i] - aligned[i]) > 0.1f;
    return n;
  };
  const size_t begin = static_cast<size_t>(latency) + kRate / 4;
  const double before = residual_db(aligned_in, aligned, begin, out.size());
  const double after = residual_db(out, aligned, begin, out.size());
  std::printf("    click samples %d -> %d, residual %.1f -> %.1f dB\n", clicks(aligned_in), clicks(out), before,
              after);
  CHECK(clicks(aligned_in) > 100);
  CHECK(clicks(out) == 0);
  CHECK_LE(after, before - 20.0);
  CHECK_LE(after, -30.0);
  // The same programme without clicks is left all but untouched.
  const auto untouched = restore(declick_row(), clean, 1024);
  const double change = residual_db(untouched, aligned, begin, out.size());
  std::printf("    clean programme residual %.1f dB\n", change);
  CHECK_LE(change, -50.0);
}

// ---------------------------------------------------------------------------
// De-plosive

TEST_CASE(deplosive_passes_programme_without_pops_bit_for_bit) {
  const auto x = mix(speech(4.0, 91), pink(4.0, 92, 0.003));
  CHECK(through_lane(deplosive_row(), x) == x);
}

TEST_CASE(deplosive_cuts_a_low_frequency_pop) {
  auto x = mix(speech(3.0, 93), pink(3.0, 94, 0.003));
  // A plosive: a 40 ms low thump (~70 Hz) at 1.5 s, much louder than the voice.
  const size_t at = static_cast<size_t>(1.5 * kRate);
  const size_t len = static_cast<size_t>(0.04 * kRate);
  std::vector<float> pop(x.size(), 0.f);
  for (size_t i = 0; i < len; ++i) {
    const double u = static_cast<double>(i) / len;
    pop[at + i] = static_cast<float>(0.6 * std::sin(kPi * u) * std::sin(2.0 * kPi * 70.0 * i / kRate));
  }
  const auto popped = mix(x, pop);
  double gr = 0.0;
  const auto out = through_lane(deplosive_row(150, -24, 4, 18), popped, 128, &gr);
  const double before = power_db(&popped[at], len);
  const double after = power_db(&out[at], len);
  std::printf("    pop %.1f -> %.1f dB, gain reduction peak %.1f dB\n", before, after, gr);
  CHECK_GE(before - after, 6.0);
  CHECK_GE(gr, 6.0);
  // Away from the pop (after the release), the programme is the input again.
  const size_t later = at + static_cast<size_t>(1.0 * kRate);
  CHECK(std::equal(out.begin() + static_cast<std::ptrdiff_t>(later), out.end(),
                   popped.begin() + static_cast<std::ptrdiff_t>(later)));
}

TEST_CASE(deplosive_corner_follows_the_pop) {
  // A 35 Hz thump moves the cut's corner down to about 70 Hz, so a voice's
  // fundamental above it is spared; a 70 Hz pop takes it to the 150 Hz limit.
  for (const double pop_hz : {35.0, 70.0}) {
    DePlosive d;
    CHECK(d.design(deplosive_row(150, -24, 4, 18).data(), kRate));
    const size_t len = static_cast<size_t>(0.08 * kRate);
    double lowest = 1e9;
    for (size_t i = 0; i < len; ++i) {
      const double u = static_cast<double>(i) / len;
      float frame[2];
      frame[0] = frame[1] = static_cast<float>(0.6 * std::sin(kPi * u) * std::sin(2.0 * kPi * pop_hz * i / kRate));
      d.process(frame, 2);
      if (u > 0.25 && u < 0.9) lowest = std::min(lowest, d.corner_hz());
    }
    std::printf("    %.0f Hz pop: corner %.1f Hz, cut %.1f dB\n", pop_hz, lowest, d.peak_reduction_db());
    CHECK_GE(d.peak_reduction_db(), 6.0);
    CHECK_NEAR(lowest, std::min(150.0, DePlosive::kCornerRatio * pop_hz), 10.0);
  }
}

// ---------------------------------------------------------------------------
// Voice-keyed duck

namespace {

/** Bed level (dB) through a lane ducked under a key lane, measured over the key's active stretch. */
double ducked_bed_db(const std::vector<float>& key, int mode, double* gr) {
  const Fx rows = join({ducker(0, 12, -40, mode)});
  const int bus[] = {0, 0, 0, 0, 1, 0};
  BusGraphHandle* g = bus_graph_create(kRate, 2, rows.data(), 1, bus, 2, 0, 0, 0.0, 0, 0, MIX_BUS_FLAG_METER);
  CHECK(g != nullptr);
  const auto bed = hum(key.size() / static_cast<double>(kRate), 220.0, 1, 0.1);
  const int frames = static_cast<int>(key.size());
  // A voice key listens ahead: the lanes come out that much later.
  const size_t latency = static_cast<size_t>(bus_graph_latency(g));
  CHECK(latency == (mode == MIX_DUCK_KEY_VOICE ? static_cast<size_t>(0.2 * kRate) : 0));
  constexpr int q = 128;
  std::vector<float> in(static_cast<size_t>(3) * q * 2);
  std::vector<float> y(static_cast<size_t>(q) * 2);
  std::vector<float> out(key.size());
  double meters[16];
  double peak = 0.0;
  for (int begin = 0; begin < frames; begin += q) {
    const int n = std::min(q, frames - begin);
    std::fill(in.begin(), in.end(), 0.f);
    for (int i = 0; i < n; ++i) {
      const size_t t = static_cast<size_t>(begin + i);
      in[2 * i] = in[2 * i + 1] = key[t];
      in[static_cast<size_t>(n) * 2 + 2 * i] = in[static_cast<size_t>(n) * 2 + 2 * i + 1] = bed[t];
    }
    bus_graph_process(g, in.data(), y.data(), n);
    for (int i = 0; i < n; ++i) {
      const size_t t = static_cast<size_t>(begin + i);
      out[t] = y[2 * static_cast<size_t>(i)] - (t >= latency ? key[t - latency] : 0.f);
    }
    if (bus_graph_meters(g, meters, 16) > MIX_METER_LANE_GR + 1) peak = std::max(peak, meters[MIX_METER_LANE_GR + 1]);
  }
  bus_graph_destroy(g);
  *gr = peak;
  const size_t begin = kRate;
  return power_db(&out[begin], out.size() - begin) - power_db(&bed[begin - latency], bed.size() - begin);
}

/** Door knocks, claps and a beep: loud, short, not speech. */
std::vector<float> transients(double seconds, uint64_t seed) {
  Rng rng(seed);
  std::vector<float> x(static_cast<size_t>(seconds * kRate), 0.f);
  for (double t = 0.3; t + 0.2 < seconds; t += 0.45 + 0.2 * rng.uniform()) {
    const size_t at = static_cast<size_t>(t * kRate);
    const int kind = static_cast<int>(rng.uniform() * 3);
    for (size_t i = 0; i < static_cast<size_t>(0.12 * kRate); ++i) {
      const double u = static_cast<double>(i) / kRate;
      double v = 0.0;
      if (kind == 0) v = 0.7 * std::exp(-u / 0.015) * rng.normal() * 0.5;                 // clap
      if (kind == 1) v = 0.8 * std::exp(-u / 0.03) * std::sin(2.0 * kPi * 90.0 * u);     // knock
      if (kind == 2) v = 0.3 * (u < 0.08 ? 1.0 : 0.0) * std::sin(2.0 * kPi * 1000.0 * u);  // beep
      x[at + i] += static_cast<float>(v);
    }
  }
  return x;
}

}  // namespace

TEST_CASE(voice_keyed_duck_ignores_non_speech_transients) {
  const auto knocks = transients(8.0, 101);
  double gr_level = 0.0;
  double gr_voice = 0.0;
  const double level = ducked_bed_db(knocks, MIX_DUCK_KEY_LEVEL, &gr_level);
  const double voice = ducked_bed_db(knocks, MIX_DUCK_KEY_VOICE, &gr_voice);
  std::printf("    transient key: level mode %.1f dB (GR %.1f), voice mode %.1f dB (GR %.1f)\n", level, gr_level,
              voice, gr_voice);
  CHECK_GE(gr_level, 6.0);   // the level key ducks on every knock
  CHECK_LE(gr_voice, 1.0);   // the voice key does not
  CHECK_GE(voice, -0.5);

  double gr_speech = 0.0;
  const double talking = ducked_bed_db(speech(8.0, 102), MIX_DUCK_KEY_VOICE, &gr_speech);
  std::printf("    speech key: voice mode %.1f dB (GR %.1f)\n", talking, gr_speech);
  CHECK_GE(gr_speech, 9.0);
  CHECK_LE(talking, -4.0);
}

// ---------------------------------------------------------------------------
// Robustness

TEST_CASE(restoration_stages_recover_from_nan_and_inf_input) {
  auto x = mix(speech(3.0, 111), pink(3.0, 112, 0.01));
  x[kRate / 2] = std::numeric_limits<float>::quiet_NaN();
  x[kRate / 2 + 7] = std::numeric_limits<float>::infinity();
  x[kRate] = -std::numeric_limits<float>::max();
  const Fx rows = join({dehum_row(50, 8), deplosive_row(), denoise_row()});
  const auto out = through_lane(rows, x);
  for (float v : out) CHECK(std::isfinite(v));
  // A second after the bad samples the stages are producing audio again.
  CHECK_GE(power_db(&out[2 * kRate], kRate / 2), -45.0);
  const auto restored = restore(join({declick_row(), dehum_row(50, 8), deplosive_row(), denoise_row()}), x);
  for (float v : restored) CHECK(std::isfinite(v));
  CHECK_GE(power_db(&restored[static_cast<size_t>(2.5 * kRate)], kRate / 4), -45.0);
}

LONG_TEST_CASE(restoration_stages_stay_out_of_subnormals_in_silence) {
  // A tone, then a long silence: every recursive path (RNNoise's input
  // high-pass, notches, the de-plosive's split and envelopes) must decay to
  // exact zeros, not subnormals, and the silence must not get slower.
  std::vector<float> x(static_cast<size_t>(25 * kRate), 0.f);
  for (size_t i = 0; i < static_cast<size_t>(2 * kRate); ++i) {
    x[i] = static_cast<float>(0.5 * std::sin(2.0 * kPi * 440.0 * i / kRate) + 0.3 * std::sin(2.0 * kPi * 60.0 * i / kRate));
  }
  const Fx rows = join({dehum_row(60, 8), deplosive_row(150, -40), denoise_row()});
  const int bus[] = {0, 3, 0};
  BusGraphHandle* g = bus_graph_create(kRate, 2, rows.data(), 3, bus, 1, 0, 0, 0.0, 0, 0, 0);
  std::vector<double> cost;
  std::vector<float> in(static_cast<size_t>(kRate) * 4);
  std::vector<float> y(static_cast<size_t>(kRate) * 2);
  for (size_t s = 0; s * kRate < x.size(); ++s) {
    std::fill(in.begin(), in.end(), 0.f);
    for (int i = 0; i < kRate; ++i) in[2 * i] = in[2 * i + 1] = x[s * kRate + static_cast<size_t>(i)];
    const auto t0 = std::chrono::steady_clock::now();
    bus_graph_process(g, in.data(), y.data(), kRate);
    cost.push_back(std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count());
    if (s >= 3) {
      for (float v : y) CHECK(std::fpclassify(v) != FP_SUBNORMAL);
    }
  }
  bus_graph_destroy(g);
  const double early = *std::min_element(cost.begin() + 3, cost.begin() + 6);
  const double late = *std::min_element(cost.end() - 3, cost.end());
  CHECK_LE(late, early * 2.0);
}

TEST_CASE(restoration_api_rejects_bad_arguments) {
  const Fx rows = denoise_row();
  CHECK(restoration_session_create(kRate, 3, rows.data(), 1) == nullptr);
  CHECK(restoration_session_create(kRate, 2, nullptr, 1) == nullptr);
  CHECK(restoration_session_create(kRate, 2, rows.data(), -1) == nullptr);
  RestorationSession* s = restoration_session_create(kRate, 2, rows.data(), 1);
  float buf[8] = {};
  CHECK(restoration_session_process(s, buf, 4, 1) == CS_EINVAL);  // wrong channel count
  CHECK(restoration_session_process(s, nullptr, 4, 2) == CS_EINVAL);
  CHECK(restoration_session_process(s, buf, 4, 2) == CS_OK);
  CHECK(restoration_session_process(nullptr, buf, 4, 2) == CS_EINVAL);
  restoration_session_destroy(s);
  restoration_session_destroy(nullptr);
  // An empty chain is an identity with no latency.
  RestorationSession* empty = restoration_session_create(kRate, 1, nullptr, 0);
  CHECK(empty != nullptr);
  CHECK(restoration_session_latency(empty) == 0);
  float one[4] = {0.1f, -0.2f, 0.3f, 0.f};
  CHECK(restoration_session_process(empty, one, 4, 1) == CS_OK);
  CHECK(one[1] == -0.2f);
  restoration_session_destroy(empty);
  // The voice detector writes one reading per completed hop.
  VoiceDetectorHandle* v = voice_detector_create();
  const auto talk = speech(1.0, 121);
  std::vector<float> probs(200);
  const int hops = voice_detector_process(v, talk.data(), static_cast<int>(talk.size()), 1, probs.data(), 200);
  CHECK(hops == static_cast<int>(talk.size()) / MIX_VOICE_HOP_FRAMES);
  CHECK(voice_detector_process(v, talk.data(), 10, 3, probs.data(), 200) == CS_EINVAL);
  voice_detector_destroy(v);
}

// ---------------------------------------------------------------------------
// Spectrum reference (the spectrogram's golden)

TEST_CASE(spectrum_matches_a_direct_dft_within_a_thousandth_of_a_db) {
  const int n = 2048;
  const int hop = 512;
  const auto x = mix(mix(speech(1.0, 131), pink(1.0, 132, 0.01)), hum(1.0, 50, 4, 0.05));
  const int frames = static_cast<int>(x.size());
  const int spectra = 1 + (frames - n) / hop;
  const int bins = n / 2 + 1;
  std::vector<float> out(static_cast<size_t>(spectra) * bins);
  CHECK(spectrum_power_db(x.data(), frames, n, hop, out.data(), static_cast<int>(out.size())) == spectra);
  int checked = 0;
  double worst = 0.0;
  for (int s = 0; s < spectra; s += 9) {
    std::vector<double> ref(static_cast<size_t>(bins));
    double top = -1e9;
    for (int k = 0; k < bins; ++k) {
      double re = 0.0;
      double im = 0.0;
      for (int i = 0; i < n; ++i) {
        const double w = 0.5 - 0.5 * std::cos(2.0 * kPi * i / n);
        const double v = static_cast<double>(x[static_cast<size_t>(s * hop + i)]) * w;
        const double a = 2.0 * kPi * static_cast<double>(k) * i / n;
        re += v * std::cos(a);
        im -= v * std::sin(a);
      }
      ref[static_cast<size_t>(k)] = 10.0 * std::log10(std::max(re * re + im * im, 1e-20));
      top = std::max(top, ref[static_cast<size_t>(k)]);
    }
    for (int k = 0; k < bins; ++k) {
      // Within 60 dB of the frame's peak (below that a float FFT's rounding is the floor).
      if (ref[static_cast<size_t>(k)] < top - 60.0) continue;
      worst = std::max(worst, std::fabs(out[static_cast<size_t>(s) * bins + k] - ref[static_cast<size_t>(k)]));
      ++checked;
    }
  }
  std::printf("    %d bins, worst %.5f dB\n", checked, worst);
  CHECK(checked > 1000);
  CHECK_LE(worst, 1e-3);
  CHECK(spectrum_power_db(x.data(), frames, 7 * 64, hop, out.data(), 10) == CS_EINVAL);
  CHECK(spectrum_power_db(x.data(), frames, 2 * CS_FFT_MAX_POINTS, hop, out.data(), 10) == 0);  // longer than the input
}
