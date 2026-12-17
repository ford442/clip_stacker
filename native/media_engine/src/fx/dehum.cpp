// Mains de-hum (notch cascade), hum detection, and kiss_fft reference spectra
// (`hum_detect`, `spectrum_power_db`). See restoration.h.

#include "restoration.h"

#include "audio_mix.h"
#include "cs_alloc.h"
#include "cs_math.h"
#include "cs_status.h"
#include "rnnoise_bridge.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <limits>
#include <vector>

namespace media_engine {

// ---------------------------------------------------------------------------
// DeHum

bool DeHum::design(const double* row, double sample_rate, bool keep_state) {
  if (row[MIX_FX_KIND] != MIX_FX_DEHUM) return false;
  if (!(sample_rate > 0) || !std::isfinite(sample_rate)) return false;
  const double f0 = clamp_finite(row[MIX_FX_FREQ], 40.0, 70.0, 50.0);
  const double q = clamp_finite(row[MIX_FX_Q], 1.0, 100.0, 30.0);
  const int harmonics = static_cast<int>(std::lround(clamp_finite(row[MIX_FX_MODE], 1.0, kMaxHarmonics, 4.0)));
  const int previous = count_;
  count_ = 0;
  for (int k = 1; k <= harmonics; ++k) {
    const double freq = f0 * k;
    if (freq >= 0.45 * sample_rate) break;
    // RBJ notch: unit gain away from `freq`, a zero on the unit circle at it.
    const double w = 2.0 * cs::kPi * freq / sample_rate;
    const double cw = std::cos(w);
    const double alpha = std::sin(w) / (2.0 * q);
    const double a0 = 1.0 + alpha;
    const double c[5] = {1.0 / a0, -2.0 * cw / a0, 1.0 / a0, -2.0 * cw / a0, (1.0 - alpha) / a0};
    Biquad& notch = notch_[count_];
    if (keep_state && count_ < previous) {
      notch.assign(c);
    } else {
      notch.set(c[0], c[1], c[2], c[3], c[4]);
    }
    ++count_;
  }
  return true;
}

void DeHum::reset() {
  for (Biquad& b : notch_) b.reset();
}

void DeHum::process(float* frame, int channels) {
  for (int k = 0; k < count_; ++k) {
    Biquad& notch = notch_[k];
    for (int c = 0; c < channels; ++c) frame[c] = notch.process(c, frame[c]);
  }
}

// ---------------------------------------------------------------------------
// Hum detection

namespace {

/** 10 log10 for power ratios. */
double power_db(double ratio) { return ratio > 0.0 ? 0.5 * amplitude_db(ratio) : -400.0; }

/** Seconds of signal the fundamental is refined over. */
constexpr int kRefineSeconds = 4;
/** Prominence (dB) of a harmonic counted as a line. */
constexpr double kLineDb = 10.0;

struct HumFamily {
  /** Summed prominence (dB, each capped at 40) of the harmonics. */
  double score = 0;
  /** The strongest harmonic's prominence. */
  double best = 0;
  /** Prominence-weighted fundamental from the parabolic peaks. */
  double weighted = 0;
  double weight = 0;
  /** Per harmonic: prominence >= kLineDb. */
  bool line[DeHum::kMaxHarmonics] = {};
};

/** Prominence (dB over the local median, capped at 40) and the interpolated peak (bins) near `freq`. */
double line_prominence(const double* power, int bins, double freq, double bin_hz, std::vector<double>& scratch,
                       double* peak_bin) {
  // Mains drifts by a fraction of a percent; the peak is searched within 1 %.
  const int lo = std::max(1, static_cast<int>(std::floor(freq * 0.99 / bin_hz)) - 1);
  const int hi = std::min(bins - 2, static_cast<int>(std::ceil(freq * 1.01 / bin_hz)) + 1);
  if (lo > hi) return 0.0;
  int peak = lo;
  for (int b = lo + 1; b <= hi; ++b) {
    if (power[b] > power[peak]) peak = b;
  }
  // Local floor: the median of +-20 Hz around it, the peak's own bins left out.
  const int span = std::max(6, static_cast<int>(std::ceil(20.0 / bin_hz)));
  scratch.clear();
  for (int b = std::max(1, peak - span); b <= std::min(bins - 1, peak + span); ++b) {
    if (std::abs(b - peak) > 2) scratch.push_back(power[b]);
  }
  if (scratch.empty()) return 0.0;
  const auto mid = scratch.begin() + static_cast<std::ptrdiff_t>(scratch.size() / 2);
  std::nth_element(scratch.begin(), mid, scratch.end());
  const double floor = *mid;
  if (!(floor > 0.0)) return 0.0;
  // Parabolic interpolation of the log-power peak.
  const double a = power_db(power[peak - 1]);
  const double b = power_db(power[peak]);
  const double c = power_db(power[peak + 1]);
  const double den = a - 2.0 * b + c;
  *peak_bin = peak + (den < 0.0 ? std::max(-0.5, std::min(0.5, 0.5 * (a - c) / den)) : 0.0);
  return std::max(0.0, std::min(40.0, power_db(power[peak] / floor)));
}

HumFamily score_family(const std::vector<double>& power, double f0, double bin_hz, std::vector<double>& scratch) {
  HumFamily family;
  const int bins = static_cast<int>(power.size());
  const double nyquist = bin_hz * (bins - 1);
  for (int k = 1; k <= DeHum::kMaxHarmonics; ++k) {
    const double freq = f0 * k;
    if (freq > 0.9 * nyquist) break;
    double bin = 0.0;
    const double p = line_prominence(power.data(), bins, freq, bin_hz, scratch, &bin);
    family.score += p;
    family.best = std::max(family.best, p);
    if (p >= kLineDb) {
      family.line[k - 1] = true;
      family.weighted += p * (bin * bin_hz / k);
      family.weight += p;
    }
  }
  return family;
}

/**
 * Summed power of the detected harmonics of `f0` over the Hann-windowed
 * signal `xw`: a DFT at exactly k * f0, so the peak over f0 is far sharper
 * than an FFT bin.
 */
double harmonic_energy(const std::vector<double>& xw, double f0, double sample_rate, const bool* line, int max_k) {
  double total = 0.0;
  for (int k = 1; k <= max_k; ++k) {
    if (!line[k - 1]) continue;
    const double w = 2.0 * cs::kPi * f0 * k / sample_rate;
    const double cr = std::cos(w);
    const double ci = -std::sin(w);
    double zr = 1.0;
    double zi = 0.0;
    double re = 0.0;
    double im = 0.0;
    const size_t n = xw.size();
    for (size_t i = 0; i < n; ++i) {
      re += xw[i] * zr;
      im += xw[i] * zi;
      const double nr = zr * cr - zi * ci;
      zi = zr * ci + zi * cr;
      zr = nr;
      if ((i & 4095) == 4095) {
        // Keep the rotating phasor on the unit circle.
        const double m = 1.0 / std::sqrt(zr * zr + zi * zi);
        zr *= m;
        zi *= m;
      }
    }
    total += re * re + im * im;
  }
  return total;
}

/** Grid search of `harmonic_energy` over [lo, hi] in `steps` steps, then a parabola through the best three. */
double refine(const std::vector<double>& xw, double lo, double hi, int steps, double sample_rate, const bool* line,
              int max_k) {
  double best_f = lo;
  double best_e = -1.0;
  double prev_e = 0.0;
  double best_prev = 0.0;
  double best_next = 0.0;
  bool fill_next = false;
  const double step = (hi - lo) / steps;
  for (int i = 0; i <= steps; ++i) {
    const double f = lo + step * i;
    const double e = harmonic_energy(xw, f, sample_rate, line, max_k);
    if (fill_next) {
      best_next = e;
      fill_next = false;
    }
    if (e > best_e) {
      best_e = e;
      best_f = f;
      best_prev = i > 0 ? prev_e : e;
      best_next = e;
      fill_next = true;
    }
    prev_e = e;
  }
  const double den = best_prev - 2.0 * best_e + best_next;
  const double delta = den < 0.0 ? std::max(-0.5, std::min(0.5, 0.5 * (best_prev - best_next) / den)) : 0.0;
  return best_f + delta * step;
}

}  // namespace

bool detect_mains_hum(const float* samples, int frames, double sample_rate, double* fundamental,
                      double* prominence) {
  *fundamental = 0.0;
  *prominence = 0.0;
  if (!samples || frames <= 0 || !(sample_rate >= 8000.0) || !std::isfinite(sample_rate)) return false;
  // Segments of about a third of a second (3 Hz bins): long enough to split
  // 50 from 60 Hz families, short enough that a clip yields many of them.
  int n = 4096;
  while (n * 2 <= CS_FFT_MAX_POINTS && n * 2 <= sample_rate / 2.5) n *= 2;
  while (n > frames && n > 4096) n /= 2;
  if (n > frames) return true;
  CsFftPlan* plan = cs_fft_plan_create(n);
  if (!plan) return false;
  const size_t bins = static_cast<size_t>(n / 2) + 1;
  std::vector<float> window;
  std::vector<float> segment;
  std::vector<float> scratch;
  std::vector<double> power;
  std::vector<double> floor_power;
  std::vector<double> floor_scratch;
  if (!cs::try_reserve(window, static_cast<size_t>(n)) || !cs::try_reserve(segment, static_cast<size_t>(n)) ||
      !cs::try_reserve(scratch, static_cast<size_t>(4) * n) || !cs::try_reserve(power, bins) ||
      !cs::try_reserve(floor_power, bins) || !cs::try_reserve(floor_scratch, 1024)) {
    cs_fft_plan_destroy(plan);
    return false;
  }
  window.resize(static_cast<size_t>(n));
  segment.resize(static_cast<size_t>(n));
  scratch.resize(static_cast<size_t>(4) * n);
  power.assign(bins, 0.0);
  floor_power.assign(bins, std::numeric_limits<double>::infinity());
  for (int i = 0; i < n; ++i) {
    window[static_cast<size_t>(i)] = static_cast<float>(0.5 - 0.5 * std::cos(2.0 * cs::kPi * i / n));
  }
  // Minimum statistics: per bin, the least power over half-overlapped
  // segments (at most 64, spread over the whole input). Mains hum is the
  // same in every segment; speech, music and their harmonics come and go,
  // so only the hum keeps its peak in the minimum.
  const int hop = n / 2;
  const int available = 1 + (frames - n) / hop;
  const int segments = std::min(available, 64);
  for (int s = 0; s < segments; ++s) {
    const long long start = segments > 1 ? static_cast<long long>(s) * (frames - n) / (segments - 1) : 0LL;
    for (int i = 0; i < n; ++i) {
      segment[static_cast<size_t>(i)] = samples[start + i] * window[static_cast<size_t>(i)];
    }
    cs_fft_power(plan, segment.data(), power.data(), scratch.data());
    for (size_t b = 0; b < bins; ++b) floor_power[b] = std::min(floor_power[b], power[b]);
  }
  cs_fft_plan_destroy(plan);

  const double bin_hz = sample_rate / n;
  const HumFamily fifty = score_family(floor_power, 50.0, bin_hz, floor_scratch);
  const HumFamily sixty = score_family(floor_power, 60.0, bin_hz, floor_scratch);
  const bool is_fifty = fifty.score >= sixty.score;
  const HumFamily& best = is_fifty ? fifty : sixty;
  const double nominal = is_fifty ? 50.0 : 60.0;
  // A real hum is a steady line at several harmonics, in every group.
  int lines = 0;
  for (bool l : best.line) lines += l ? 1 : 0;
  if (lines < 2 || best.score < 50.0 || best.best < 15.0 || best.weight <= 0.0) return true;
  const double coarse = std::max(nominal - 1.0, std::min(nominal + 1.0, best.weighted / best.weight));

  // Refine against the signal itself: a few seconds from the middle, Hann
  // windowed, the summed harmonic power maximised over f0 — first on the
  // lowest two lines (wide lobes), then on all of them.
  const int span = std::min(frames, kRefineSeconds * static_cast<int>(sample_rate));
  const int offset = (frames - span) / 2;
  std::vector<double> xw;
  if (!cs::try_reserve(xw, static_cast<size_t>(span))) return false;
  xw.resize(static_cast<size_t>(span));
  for (int i = 0; i < span; ++i) {
    const double w = 0.5 - 0.5 * std::cos(2.0 * cs::kPi * i / span);
    xw[static_cast<size_t>(i)] = w * samples[offset + i];
  }
  int low_k = 0;
  bool low_lines[DeHum::kMaxHarmonics] = {};
  for (int k = 0; k < DeHum::kMaxHarmonics && low_k < 2; ++k) {
    if (best.line[k]) {
      low_lines[k] = true;
      ++low_k;
    }
  }
  // The window's main lobe on harmonic k is 2 * rate / (span * k) Hz of f0 wide.
  const double lobe = 2.0 * sample_rate / span;
  double f0 = refine(xw, coarse - 0.5, coarse + 0.5, 40, sample_rate, low_lines, DeHum::kMaxHarmonics);
  f0 = refine(xw, f0 - 0.25 * lobe, f0 + 0.25 * lobe, 24, sample_rate, best.line, DeHum::kMaxHarmonics);
  *fundamental = std::max(nominal - 1.0, std::min(nominal + 1.0, f0));
  *prominence = best.best;
  return true;
}

}  // namespace media_engine

// ---------------------------------------------------------------------------
// C API

int hum_detect(const float* samples, int frames, double sample_rate, double* out, int capacity) {
  if (frames < 0 || (frames > 0 && !samples) || capacity < 0 || (capacity > 0 && !out)) return CS_EINVAL;
  double fundamental = 0.0;
  double prominence = 0.0;
  if (frames > 0 && !media_engine::detect_mains_hum(samples, frames, sample_rate, &fundamental, &prominence)) {
    return std::isfinite(sample_rate) && sample_rate >= 8000.0 ? CS_ENOMEM : CS_EINVAL;
  }
  const double values[] = {fundamental, prominence};
  const int n = std::min(capacity, 2);
  for (int i = 0; i < n; ++i) out[i] = values[i];
  return n;
}

int spectrum_power_db(const float* samples, int frames, int fft_size, int hop, float* out, int capacity) {
  if (frames < 0 || (frames > 0 && !samples) || fft_size < 2 || hop < 1 || capacity < 0 || (capacity > 0 && !out)) {
    return CS_EINVAL;
  }
  if (frames < fft_size) return 0;
  CsFftPlan* plan = cs_fft_plan_create(fft_size);
  if (!plan) return CS_EINVAL;
  const size_t n = static_cast<size_t>(fft_size);
  const size_t bins = n / 2 + 1;
  std::vector<float> window;
  std::vector<float> segment;
  std::vector<float> scratch;
  std::vector<double> power;
  if (!cs::try_reserve(window, n) || !cs::try_reserve(segment, n) || !cs::try_reserve(scratch, 4 * n) ||
      !cs::try_reserve(power, bins)) {
    cs_fft_plan_destroy(plan);
    return CS_ENOMEM;
  }
  window.resize(n);
  segment.resize(n);
  scratch.resize(4 * n);
  power.resize(bins);
  // Periodic Hann, as the spectrogram shader.
  for (size_t i = 0; i < n; ++i) {
    window[i] = static_cast<float>(0.5 - 0.5 * std::cos(2.0 * cs::kPi * static_cast<double>(i) / fft_size));
  }
  int written = 0;
  for (long long start = 0; start + fft_size <= frames; start += hop) {
    if (static_cast<long long>(written + 1) * static_cast<long long>(bins) > capacity) break;
    for (size_t i = 0; i < n; ++i) segment[i] = samples[start + static_cast<long long>(i)] * window[i];
    cs_fft_power(plan, segment.data(), power.data(), scratch.data());
    float* dst = out + static_cast<size_t>(written) * bins;
    for (size_t b = 0; b < bins; ++b) {
      dst[b] = static_cast<float>(power[b] > 1e-20 ? 10.0 * std::log10(power[b]) : -200.0);
    }
    ++written;
  }
  cs_fft_plan_destroy(plan);
  return written;
}
