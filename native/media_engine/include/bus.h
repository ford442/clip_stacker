#pragma once

// Lane buses and the master bus: the stage after the per-clip mix. Internal
// C++ API behind `mix_bus_session_create` (export) and `bus_graph_*` (the
// preview's AudioWorklet), so both run this one implementation.
//
//   lane input -> lane chain -> delay compensation -> sidechain duck --+
//   lane input -> ...                                                  +-> sum
//   direct (unrouted) input -> delay compensation ---------------------+
//   sum -> master chain -> output gain -> final limiter -> [meter] -> out
//
// Lanes are processed in packed order, one frame at a time, so a ducker can
// key off any lane packed before it (already processed for that frame).
// Delay compensation pads every lane to the slowest lane chain, so lanes stay
// sample-aligned with each other and with their keys.
//
// Output taps (stems): a tapped lane's tap is what it adds to the sum, run
// through a delay line as long as the master chain + final stage look-ahead,
// so tap frame N and output frame N are the same timeline frame.

#include "curve.h"
#include "effects.h"
#include "loudness.h"
#include "restoration.h"

#include <limits>
#include <vector>

namespace media_engine {

/** An ordered chain of bus stages built from packed `MIX_FX_*` rows. */
class BusChain {
 public:
  /**
   * Build from `count` rows (disabled and unknown rows dropped). Ducker rows
   * are not stages: the first enabled one is returned through `ducker` (null
   * when none). `limiters_only` keeps nothing but limiters (the final stage).
   * `row_stage` (optional, `count` ints) receives each row's stage index, or
   * -1 for a row that is not one. False on OOM.
   */
  bool build(const double* rows, int count, double sample_rate, int channels, bool limiters_only,
             const double** ducker, int* row_stage = nullptr);

  /** True when `rows` would build the same stage sequence (and latency). Never allocates. */
  bool matches(const double* rows, int count, const double** ducker) const;

  /** Retune in place; false (nothing changed) when the rows' structure differs. */
  bool retune(const double* rows, int count, const double** ducker);

  /** Retune one stage from `row` (its kind unchanged), state kept: automation's per-control-block step. */
  void retune_stage(int stage, const double* row);

  bool empty() const { return order_.empty(); }
  int latency() const { return latency_; }
  void reset();

  /** One frame in place, delayed by `latency()` frames. */
  void process(float* frame);

  /**
   * Sum over the stages of each one's largest gain reduction since the last
   * `restart_peaks` (dB, >= 0). The stages track their peaks as they run;
   * this is the only place a limiter's gain is converted to dB.
   */
  double peak_reduction_db() const;
  void restart_peaks();

 private:
  // Below 8: a limiter's structure code packs its latency above the kind.
  enum Kind : int { kBiquad, kCompressor, kGate, kDeEsser, kLimiter, kDenoise, kDeHum, kDePlosive };
  struct Stage {
    Kind kind;
    int index;
  };
  /**
   * Visit the structure codes (kind, plus a limiter's latency) `rows` would
   * build, in order, as `visit(stage, code)`, then once more with code -1
   * after the last; stops (false) when `visit` returns false.
   */
  template <typename Visit>
  bool walk(const double* rows, int count, const double** ducker, Visit&& visit) const;
  /** Append the stage `row` builds (nothing for a limiter whose design fails); false on OOM. */
  bool build_stage(const double* row, double kind, double sample_rate, int channels);
  /** Kind sequence plus limiter look-aheads: what `retune` must match. */
  bool signature(const double* rows, int count, std::vector<long long>* out, const double** ducker) const;

  double sample_rate_ = 48000;
  int channels_ = 2;
  bool limiters_only_ = false;
  int latency_ = 0;
  std::vector<Stage> order_;
  std::vector<long long> signature_;
  std::vector<Biquad> biquads_;
  std::vector<Compressor> compressors_;
  std::vector<Gate> gates_;
  std::vector<DeEsser> deessers_;
  std::vector<Limiter> limiters_;
  std::vector<Denoiser> denoisers_;
  std::vector<DeHum> dehums_;
  std::vector<DePlosive> deplosives_;
};

struct BusLayout {
  const double* effects = nullptr;
  int effect_count = 0;
  const int* buses = nullptr;
  int bus_count = 0;
  int master_first = 0;
  int master_count = 0;
  double output_gain_db = 0;
  int final_first = 0;
  int final_count = 0;
};

class BusGraph {
 public:
  /** `cs_status`. */
  int build(double sample_rate, int channels, const BusLayout& layout, int flags);
  /** CS_OK, or CS_ESTATE when the structure changed (nothing was touched). */
  int retune(const BusLayout& layout);

  /** False when the graph would pass its input straight through (no stage, duck, gain, meter or tap). */
  bool active() const { return active_; }
  int latency() const { return latency_; }
  int lane_count() const { return static_cast<int>(lanes_.size()) - 1; }
  int channels() const { return channels_; }
  bool metering() const { return meter_on_; }
  int tap_count() const { return tap_count_; }

  /**
   * See `bus_graph_process_taps`: `bus_count + 1` lane-major interleaved
   * blocks in, one block out, and `tap_count()` tap blocks when `taps` is
   * non-null (a null `taps` still advances the taps' delay lines).
   */
  void process(const float* lanes, float* out, float* taps, int frames);
  void process(const float* lanes, float* out, int frames) { process(lanes, out, nullptr, frames); }

  /** See `bus_graph_set_automation`. */
  int set_automation(const double* rows, int row_count, const double* keys, int key_count);
  /** Timeline frame of the next input frame (automation's clock). */
  void set_position(double frame);
  bool automated() const { return !auto_.empty(); }

  /** `MIX_METER_*` layout; returns the count written. Gain-reduction peaks restart. */
  int meters(double* out, int capacity);
  void reset_meter();
  /** Clear processing state (a seek); the meter keeps its measurement. */
  void reset();

 private:
  struct Lane {
    BusChain chain;
    std::vector<float> pdc;
    int pdc_frames = 0;
    int pdc_pos = 0;
    bool has_duck = false;
    /** The duck keys on `key`'s voice probability (`MIX_DUCK_KEY_VOICE`), not its level alone. */
    bool duck_voice = false;
    Ducker duck;
    int key = -1;
    /** Index into `voices_` when a voice-keyed duck keys on this lane, else -1. */
    int voice = -1;
    /** `voice_delay_` interleaved frames: the look-ahead the voice detectors hear past. */
    std::vector<float> look;
    int look_pos = 0;
    /** Index of this lane's output tap, or -1. */
    int tap = -1;
  };
  /** Where an effect row ended up: a lane chain stage, a lane's duck, or a master / final stage. */
  enum class Where : unsigned char { kNone, kLane, kDuck, kMaster, kFinal };
  struct RowTarget {
    Where where = Where::kNone;
    int lane = 0;
    int stage = 0;
  };
  /** One automated field. `curve` reads `auto_keys_`. */
  struct AutoField {
    int row = 0;
    int field = 0;
    double min = 0;
    double max = 0;
    /**
     * Frames between the timeline frame entering the graph and the one this
     * stage hears: 0 on a lane, the lanes' delay compensation on the master,
     * and the master's look-ahead on top of that for the final stage.
     */
    long long delay = 0;
    /** The value last written (NaN until the first sample). */
    double value = std::numeric_limits<double>::quiet_NaN();
    Curve curve;
  };
  static bool valid_range(int first, int count, int effect_count);
  void restart_reduction_peaks();
  /** Redesign the stage `row` built from `rows_` (state kept). */
  void retune_row(int row);
  /** Sample every automated field at `pos_` and retune what moved. */
  void apply_automation();
  int validate(const BusLayout& layout) const;
  /** The per-frame loop; `Taps` = the graph has output taps (`taps` may still be null). */
  template <bool Taps>
  void run(const float* lanes, float* out, float* taps, int frames);

  double sample_rate_ = 48000;
  int channels_ = 2;
  bool active_ = false;
  bool meter_on_ = false;
  int lane_latency_ = 0;
  int latency_ = 0;
  long long processed_ = 0;
  float output_gain_ = 1.f;
  std::vector<Lane> lanes_;
  std::vector<float> lane_out_;
  /** RNNoise voice detectors on the lanes voice-keyed ducks listen to. */
  std::vector<VoiceDetector> voices_;
  /**
   * With a voice-keyed duck, every lane is delayed this much more after its
   * delay compensation; the detectors listen before that delay, so a duck
   * decides on a voice window centred on the frame it ducks. 0 otherwise.
   */
  int voice_delay_ = 0;
  BusChain master_;
  BusChain final_;
  LoudnessMeter meter_;
  int tap_count_ = 0;
  /** Tap delay (frames): the master chain's and final stage's look-ahead. */
  int tap_delay_ = 0;
  int tap_pos_ = 0;
  /** `tap_count_` delay lines of `tap_delay_` interleaved frames, tap-major. */
  std::vector<float> tap_ring_;
  /** The layout's effect rows, and the live copy automation writes into. */
  std::vector<double> base_rows_;
  std::vector<double> rows_;
  std::vector<RowTarget> targets_;
  std::vector<AutoField> auto_;
  std::vector<double> auto_keys_;
  /** Timeline frame of the next input frame. */
  long long pos_ = 0;
  /** Sample the automation on the next frame whatever its phase (a new curve, position or layout). */
  bool auto_pending_ = true;
};

}  // namespace media_engine
