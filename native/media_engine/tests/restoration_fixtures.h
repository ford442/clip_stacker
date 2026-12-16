// Synthetic fixtures for the restoration tests: voiced "speech" (a glottal
// pulse train through moving formants, with syllables, words and pauses),
// pink noise, mains hum, clicks and low-frequency bursts. Deterministic
// (seeded xorshift), so the measured numbers are reproducible.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <vector>

namespace restoration_fixtures {

constexpr int kRate = 48000;
constexpr double kPi = 3.14159265358979323846;

struct Rng {
  uint64_t s;
  explicit Rng(uint64_t seed) : s(seed * 0x9E3779B97F4A7C15ULL + 1) {}
  uint64_t next() {
    s ^= s >> 12;
    s ^= s << 25;
    s ^= s >> 27;
    return s * 0x2545F4914F6CDD1DULL;
  }
  /** Uniform in [0, 1). */
  double uniform() { return static_cast<double>(next() >> 11) * (1.0 / 9007199254740992.0); }
  /** Uniform in [-1, 1). */
  double bipolar() { return 2.0 * uniform() - 1.0; }
  /** Standard normal (Box-Muller). */
  double normal() {
    const double u = std::max(uniform(), 1e-300);
    return std::sqrt(-2.0 * std::log(u)) * std::cos(2.0 * kPi * uniform());
  }
};

/** Two-pole resonator at `freq` with bandwidth `bw` (unit peak gain, roughly). */
struct Resonator {
  double y1 = 0, y2 = 0;
  double step(double x, double freq, double bw) {
    const double r = std::exp(-kPi * bw / kRate);
    const double c = 2.0 * r * std::cos(2.0 * kPi * freq / kRate);
    const double y = (1.0 - r) * x + c * y1 - r * r * y2;
    y2 = y1;
    y1 = y;
    return y;
  }
};

/**
 * Mono voiced speech of `seconds`, RMS about 0.1 (-20 dBFS) while talking.
 * `active` (optional) receives one flag per sample: true inside a syllable.
 */
inline std::vector<float> speech(double seconds, uint64_t seed, std::vector<unsigned char>* active = nullptr) {
  static const double kVowels[5][3] = {
      {730, 1090, 2440}, {270, 2290, 3010}, {300, 870, 2240}, {530, 1840, 2480}, {570, 840, 2410}};
  Rng rng(seed);
  const size_t n = static_cast<size_t>(seconds * kRate);
  std::vector<double> y(n, 0.0);
  if (active) active->assign(n, 0);
  Resonator f1, f2, f3, fric;
  double phase = 0.0;
  double glottal = 0.0;
  size_t at = static_cast<size_t>(0.25 * kRate);  // a short lead-in of silence
  int vowel = 0;
  double formants[3] = {kVowels[0][0], kVowels[0][1], kVowels[0][2]};
  while (at < n) {
    const int syllables = 2 + static_cast<int>(rng.uniform() * 3);
    for (int s = 0; s < syllables && at < n; ++s) {
      const size_t len = static_cast<size_t>((0.12 + 0.13 * rng.uniform()) * kRate);
      const int next_vowel = static_cast<int>(rng.uniform() * 5) % 5;
      const bool fricative = rng.uniform() < 0.35;
      const size_t fric_len = fricative ? static_cast<size_t>(0.07 * kRate) : 0;
      const double f0_base = 105.0 + 60.0 * rng.uniform();
      for (size_t i = 0; i < len + fric_len && at + i < n; ++i) {
        const size_t t = at + i;
        double v = 0.0;
        if (i < fric_len) {
          // A sibilant: band-limited noise around 6 kHz.
          const double env = std::sin(kPi * static_cast<double>(i) / static_cast<double>(fric_len));
          v = 0.6 * env * fric.step(rng.normal(), 6000.0, 2500.0);
        } else {
          const size_t k = i - fric_len;
          const double u = static_cast<double>(k) / static_cast<double>(len);
          // Coarticulation: formants glide to the next vowel over the first 40%.
          const double glide = std::min(1.0, u / 0.4);
          for (int f = 0; f < 3; ++f) {
            const double target = kVowels[next_vowel][f];
            formants[f] = kVowels[vowel][f] + (target - kVowels[vowel][f]) * glide;
          }
          const double f0 = f0_base * (1.0 + 0.08 * std::sin(2.0 * kPi * 3.0 * u)) * (1.0 + 0.004 * rng.bipolar());
          phase += f0 / kRate;
          if (phase >= 1.0) phase -= 1.0;
          // Rosenberg glottal flow (opening 40 %, closing 16 % of the
          // period); its derivative, plus a little aspiration, excites the
          // vocal tract, as in a real voice (not a full-band impulse train).
          constexpr double kOpen = 0.4;
          constexpr double kClose = 0.16;
          double flow = 0.0;
          if (phase < kOpen) {
            flow = 0.5 - 0.5 * std::cos(kPi * phase / kOpen);
          } else if (phase < kOpen + kClose) {
            flow = std::cos(0.5 * kPi * (phase - kOpen) / kClose);
          }
          const double excitation = (flow - glottal) * 20.0 + 0.02 * rng.normal();
          glottal = flow;
          double env = 1.0;
          const double attack = 0.15;
          if (u < attack) env = 0.5 - 0.5 * std::cos(kPi * u / attack);
          if (u > 0.75) env = 0.5 + 0.5 * std::cos(kPi * (u - 0.75) / 0.25);
          v = env * (f1.step(excitation, formants[0], 90.0) + 0.6 * f2.step(excitation, formants[1], 120.0) +
                     0.35 * f3.step(excitation, formants[2], 170.0));
        }
        y[t] = v;
        if (active) (*active)[t] = 1;
      }
      at += len + fric_len;
      vowel = next_vowel;
    }
    at += static_cast<size_t>((0.18 + 0.25 * rng.uniform()) * kRate);  // a pause between words
  }
  double energy = 0.0;
  size_t talking = 0;
  for (size_t i = 0; i < n; ++i) {
    if (y[i] != 0.0) {
      energy += y[i] * y[i];
      ++talking;
    }
  }
  const double scale = talking > 0 && energy > 0 ? 0.1 / std::sqrt(energy / static_cast<double>(talking)) : 0.0;
  std::vector<float> out(n);
  for (size_t i = 0; i < n; ++i) out[i] = static_cast<float>(y[i] * scale);
  return out;
}

/** Pink noise (Paul Kellet's filter), RMS `rms`. */
inline std::vector<float> pink(double seconds, uint64_t seed, double rms) {
  Rng rng(seed);
  const size_t n = static_cast<size_t>(seconds * kRate);
  std::vector<double> y(n);
  double b0 = 0, b1 = 0, b2 = 0;
  double energy = 0.0;
  for (size_t i = 0; i < n; ++i) {
    const double w = rng.normal();
    b0 = 0.99765 * b0 + w * 0.0990460;
    b1 = 0.96300 * b1 + w * 0.2965164;
    b2 = 0.57000 * b2 + w * 1.0526913;
    y[i] = b0 + b1 + b2 + w * 0.1848;
    energy += y[i] * y[i];
  }
  const double scale = rms / std::sqrt(energy / static_cast<double>(n));
  std::vector<float> out(n);
  for (size_t i = 0; i < n; ++i) out[i] = static_cast<float>(y[i] * scale);
  return out;
}

/** Mains hum at `f0` with `harmonics` partials (amplitude `amp`, the k-th at amp / k^0.7). */
inline std::vector<float> hum(double seconds, double f0, int harmonics, double amp) {
  const size_t n = static_cast<size_t>(seconds * kRate);
  std::vector<float> out(n);
  for (size_t i = 0; i < n; ++i) {
    double v = 0.0;
    for (int k = 1; k <= harmonics; ++k) {
      v += amp / std::pow(k, 0.7) * std::sin(2.0 * kPi * f0 * k * static_cast<double>(i) / kRate + 0.3 * k);
    }
    out[i] = static_cast<float>(v);
  }
  return out;
}

inline std::vector<float> mix(const std::vector<float>& a, const std::vector<float>& b) {
  std::vector<float> out(std::min(a.size(), b.size()));
  for (size_t i = 0; i < out.size(); ++i) out[i] = a[i] + b[i];
  return out;
}

inline std::vector<float> stereo(const std::vector<float>& l, const std::vector<float>& r) {
  std::vector<float> out(std::min(l.size(), r.size()) * 2);
  for (size_t i = 0; i < out.size() / 2; ++i) {
    out[2 * i] = l[i];
    out[2 * i + 1] = r[i];
  }
  return out;
}

inline double power(const float* x, size_t n) {
  double e = 0.0;
  for (size_t i = 0; i < n; ++i) e += static_cast<double>(x[i]) * x[i];
  return n > 0 ? e / static_cast<double>(n) : 0.0;
}

inline double power_db(const float* x, size_t n) { return 10.0 * std::log10(std::max(power(x, n), 1e-30)); }

/** Amplitude of the `freq` component of `x[0, n)` (a single-bin DFT, Hann window). */
inline double tone_amplitude(const float* x, size_t n, double freq) {
  double re = 0.0;
  double im = 0.0;
  double wsum = 0.0;
  for (size_t i = 0; i < n; ++i) {
    const double w = 0.5 - 0.5 * std::cos(2.0 * kPi * static_cast<double>(i) / static_cast<double>(n));
    const double a = 2.0 * kPi * freq * static_cast<double>(i) / kRate;
    re += w * x[i] * std::cos(a);
    im -= w * x[i] * std::sin(a);
    wsum += w;
  }
  return 2.0 * std::sqrt(re * re + im * im) / wsum;
}

}  // namespace restoration_fixtures
