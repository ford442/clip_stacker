#pragma once

// Audio restoration for the media engine: RNNoise noise suppression, a voice
// detector, mains de-hum, a dynamic de-plosive low cut and an LPC de-clicker.
// Internal C++ API; the packed rows they are built from are documented in
// audio_mix.h (`MIX_FX_DENOISE` .. `MIX_FX_DECLICK`).
//
// Denoiser, de-hum and de-plosive are real-time stages: lane / master bus
// chains (bus.h) and the clip restoration chain run them. The de-clicker
// buffers 2.5k frames and fits an AR model per block, so it runs only in the
// clip restoration chain, offline over decoded PCM.

#include "effects.h"

#include <vector>

struct CsRnnoise;

namespace media_engine {

/**
 * A restoration stage's view of an input sample: NaN, inf and subnormals
 * zeroed (`flush_sample`) and the rest held to +-1e4 (+80 dBFS), so nothing
 * overflows on the way into RNNoise's 16-bit scale or a stage's envelopes,
 * and one bad sample cannot poison their state. The identity on real audio.
 */
inline float restoration_input(float v) {
  v = flush_sample(v);
  return v > 1e4f ? 1e4f : (v < -1e4f ? -1e4f : v);
}

/**
 * An RNNoise state from a process-wide pool. States are allocated (and
 * RNNoise's shared tables built) at graph build, never while processing;
 * a released state goes back to the pool, so rebuilding a graph reuses them.
 */
class RnnoiseHandle {
 public:
  RnnoiseHandle() = default;
  RnnoiseHandle(const RnnoiseHandle&) = delete;
  RnnoiseHandle& operator=(const RnnoiseHandle&) = delete;
  RnnoiseHandle(RnnoiseHandle&& other) noexcept : state_(other.state_) { other.state_ = nullptr; }
  RnnoiseHandle& operator=(RnnoiseHandle&& other) noexcept;
  ~RnnoiseHandle() { release(); }

  /** Take a fresh (reset) state; false on OOM. Allocates only when the pool is empty. */
  bool acquire();
  void release();
  /** Back to the start state; never allocates. */
  void reset();
  CsRnnoise* get() const { return state_; }
  explicit operator bool() const { return state_ != nullptr; }

  /** States currently parked in the pool (tests). */
  static int pooled();

 private:
  CsRnnoise* state_ = nullptr;
};

/**
 * RNNoise suppression. Stereo runs the network on mid ((L + R) / 2) and
 * applies the same per-bin gains to side, so the image does not wobble.
 * A FIFO bridges any block size to RNNoise's 480-frame hop, which with the
 * hop's own overlap-add delays the output by `kLatency` frames.
 *
 * Row fields: AMOUNT (0..1, the wet share mixed with the delayed dry signal)
 * and RANGE_DB (attenuation limit: no bin is cut by more, so the result is
 * never gated to silence). RNNoise is trained at 48 kHz; at another rate its
 * bands land at scaled frequencies.
 */
class Denoiser {
 public:
  static constexpr int kFrame = 480;
  static constexpr int kLatency = 2 * kFrame;

  /**
   * Design from a `MIX_FX_DENOISE` row. Acquires the states unless
   * `keep_state` (a retune: amount and range change in place). False for
   * another kind or on OOM.
   */
  bool design(const double* row, int channels, bool keep_state = false);
  void reset();

  /** One frame in place (`channels` samples), `kLatency` frames late. */
  void process(float* frame);

  /** Voice probability of the last completed hop (0 before the first). */
  float voice_probability() const { return voice_; }
  /** Largest broadband cut (dB, >= 0) since the last `restart_peak`. */
  double peak_reduction_db() const { return peak_db_; }
  void restart_peak() { peak_db_ = last_db_; }

 private:
  void run_hop();

  int channels_ = 2;
  float amount_ = 1.f;
  float floor_ = 0.f;
  RnnoiseHandle mid_;
  RnnoiseHandle side_;
  int pos_ = 0;
  float in_[2][kFrame] = {};
  float out_[2][kFrame] = {};
  float gains_[kFrame + 1] = {};
  /** Dry delay line for the amount mix: `kLatency` interleaved frames. */
  float dry_[kLatency * 2] = {};
  int dry_pos_ = 0;
  float voice_ = 0.f;
  double last_db_ = 0;
  double peak_db_ = 0;
};

/**
 * RNNoise's voice probability of a lane, for the voice-keyed ducker (no
 * output). Besides the last hop's probability it keeps the mean over the
 * last `window` hops: RNNoise also scores a knock or a beep as voice for the
 * ~0.1 s it lasts, so the ducker asks whether most of a longer stretch was.
 */
class VoiceDetector {
 public:
  /** The probability (and windowed mean) a voice-keyed duck counts as speech. */
  static constexpr float kVoiced = 0.5f;
  static constexpr int kMaxWindow = 64;
  bool init();
  void reset();
  /** Hops the windowed mean covers (1..kMaxWindow); history restarts. */
  void set_window(int hops);
  /** Push one frame (its channels are averaged); true when it completed a hop (a new probability). */
  bool push(const float* frame, int channels);
  float probability() const { return probability_; }
  /** Mean probability over the last `window` hops (hops before the first count as 0). */
  float windowed() const { return windowed_; }

 private:
  RnnoiseHandle state_;
  int pos_ = 0;
  float in_[Denoiser::kFrame] = {};
  float scratch_[Denoiser::kFrame] = {};
  float probability_ = 0.f;
  float history_[kMaxWindow] = {};
  int window_ = 1;
  int history_pos_ = 0;
  float windowed_ = 0.f;
};

/**
 * Mains de-hum: a cascade of RBJ notches at the fundamental (FREQ, 40-70 Hz;
 * a detected value such as 49.97 is kept) and its harmonics (MODE: 1-8;
 * harmonics past 0.45 of the rate are skipped), each `Q` wide. Zero latency.
 */
class DeHum {
 public:
  static constexpr int kMaxHarmonics = 8;
  bool design(const double* row, double sample_rate, bool keep_state = false);
  void reset();
  void process(float* frame, int channels);
  int notches() const { return count_; }

 private:
  Biquad notch_[kMaxHarmonics];
  int count_ = 0;
};

/**
 * Dynamic low cut for plosive pops. Detection: 4th-order Butterworth low- and
 * high-pass bands at FREQ (the frequency limit). While the low band's peak
 * envelope is over THRESHOLD_DB and dominates the high band by `kDominanceDb`
 * (a pop; a voice's fundamental sits under its formants), the cut engages:
 * `over * (1 - 1 / RATIO)` dB, at most RANGE_DB, smoothed by ATTACK /
 * RELEASE, as a cross-fade to a 4th-order high-pass:
 * out = g * x + (1 - g) * highpass(x). The high-pass corner adapts to the pop:
 * `kCornerRatio` times its frequency (from the low band's zero crossings),
 * between `kMinCornerHz` and FREQ, so a deep thump spares the voice's
 * fundamental. Idle (g = 1) the output is the input bit for bit. The gain runs
 * at control rate (`kControlFrames`) and ramps in between, like the de-esser.
 */
class DePlosive {
 public:
  static constexpr double kDominanceDb = 6.0;
  /** The cut's corner sits this far above the pop's own frequency. */
  static constexpr double kCornerRatio = 2.0;
  static constexpr double kMinCornerHz = 40.0;
  bool design(const double* row, double sample_rate, bool keep_state = false);
  void reset();
  void process(float* frame, int channels);
  double peak_reduction_db() const { return peak_db_; }
  void restart_peak() { peak_db_ = cut_db_; }
  /** The high-pass corner the cut uses now (Hz). */
  double corner_hz() const { return corner_; }

 private:
  void control();
  void tune_cut(double corner, bool keep_state);

  /** Detection bands: 4th-order Butterworth low- and high-pass at FREQ. */
  Biquad low_[2];
  Biquad high_[2];
  /** The cut: a 4th-order Butterworth high-pass at the adaptive corner. */
  Biquad cut_[2];
  double sample_rate_ = 48000;
  double limit_ = 150;
  double corner_ = 150;
  double threshold_db_ = -24;
  double slope_ = 0.75;
  double range_db_ = 18;
  double attack_coef_ = 0;
  double release_coef_ = 0;
  double env_release_ = 0;
  double env_lf_ = 0;
  double env_hf_ = 0;
  double cut_db_ = 0;
  double peak_db_ = 0;
  /** The low band's half period (frames, smoothed) and the frames since its last zero crossing. */
  double half_period_ = 0;
  double half_peak_ = 0;
  int since_cross_ = 0;
  bool low_positive_ = true;
  /** The last crossing closed a live half wave: the next one measures a half period. */
  bool armed_ = false;
  /** Linear gain of the low band at the start and end of the current ramp. */
  double from_ = 1;
  double to_ = 1;
  int pos_ = 0;
};

/**
 * De-click: per block of `kBlock` frames (with `kContext` frames either
 * side), Burg's method fits an order-`kOrder` AR model; the two-sided
 * prediction error (the forward residual filtered by the time-reversed
 * predictor) peaks where an impulse breaks the model. Samples over
 * THRESHOLD_DB above the error's robust level (median / 0.6745) are merged
 * into gaps (both channels' detections united), and each gap of at most
 * HOLD seconds (capped at `kMaxGap` frames) is replaced by the
 * least-squares AR interpolation of its neighbours; a second pass refits on
 * the repaired block. Offline only: it buffers `latency()` frames.
 */
class DeClick {
 public:
  static constexpr int kBlock = 2048;
  static constexpr int kContext = 512;
  static constexpr int kOrder = 32;
  static constexpr int kMaxGap = 192;

  /** Allocates its buffers; false for another kind or on OOM. */
  bool design(const double* row, double sample_rate, int channels);
  void reset();
  int latency() const { return kBlock + kContext - 1; }
  void process(float* frame);
  /** Gaps repaired since the last reset. */
  long long repaired() const { return repaired_; }

 private:
  static constexpr int kWindow = kContext + kBlock + kContext;
  void run_block();
  /** Burg AR fit of `x[0, n)` into `a` (kOrder + 1 taps, a[0] = 1); false for a silent or degenerate window. */
  bool fit(const double* x, int n, double* a);
  /** Mark samples of the block whose two-sided error under predictor `a` is an outlier. */
  void detect(const double* x, const double* a);
  /** Replace `x[start, start + length)` by its least-squares AR interpolation. */
  void repair(double* x, int start, int length, const double* a);
  /** Repair the masked gaps of the block; true when any was repaired. */
  bool repair_gaps(const bool* fitted);

  int channels_ = 2;
  double threshold_ = 8;
  int max_gap_ = 48;
  int fill_ = kContext;
  int out_pos_ = kBlock;
  long long repaired_ = 0;
  std::vector<double> window_[2];
  std::vector<float> out_[2];
  /** One predictor per channel, kOrder + 1 taps each. */
  std::vector<double> a_;
  std::vector<double> f_;
  std::vector<double> b_;
  std::vector<double> err_;
  std::vector<double> two_sided_;
  std::vector<double> magnitudes_;
  std::vector<unsigned char> mask_;
  std::vector<double> lhs_;
  std::vector<double> rhs_;
};

/**
 * The clip restoration chain: the rows' de-click, de-hum, de-plosive and
 * denoise stages in row order (other kinds are ignored), with the summed
 * latency. Offline (it buffers), over a clip's decoded PCM.
 */
class RestorationChain {
 public:
  bool build(const double* rows, int count, double sample_rate, int channels);
  int latency() const { return latency_; }
  bool empty() const { return order_.empty(); }
  void process(float* frame);

 private:
  enum Kind : int { kDeClick, kDeHum, kDePlosive, kDenoise };
  struct Stage {
    Kind kind;
    int index;
  };
  int channels_ = 2;
  int latency_ = 0;
  std::vector<Stage> order_;
  std::vector<DeClick> declicks_;
  std::vector<DeHum> dehums_;
  std::vector<DePlosive> deplosives_;
  std::vector<Denoiser> denoisers_;
};

/**
 * Mains-hum detection over mono `samples`: Welch-averaged power spectrum,
 * then for 50 and 60 Hz the summed prominence (dB over the local median) of
 * the first eight harmonics. Writes {fundamental (Hz, refined from the
 * peaks; 0 = no hum), prominence (dB, the strongest harmonic's)}.
 */
bool detect_mains_hum(const float* samples, int frames, double sample_rate, double* fundamental, double* prominence);

}  // namespace media_engine
