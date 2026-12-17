// Dynamic de-plosive low cut with an adaptive corner (restoration.h).

#include "restoration.h"

#include "audio_mix.h"

#include <algorithm>
#include <cmath>

namespace media_engine {

namespace {

// 4th-order Butterworth: Q of the two sections 1 / (2 cos(pi/8)), 1 / (2 cos(3 pi/8)).
constexpr double kSectionQ[2] = {0.54119610014619698, 1.3065629648763766};

void butterworth4(Biquad* sections, int kind, double freq, double sample_rate, bool keep_state) {
  double row[MIX_FX_STRIDE] = {};
  row[MIX_FX_KIND] = kind;
  row[MIX_FX_ENABLED] = 1;
  row[MIX_FX_FREQ] = freq;
  for (int s = 0; s < 2; ++s) {
    row[MIX_FX_Q] = kSectionQ[s];
    sections[s].design(row, sample_rate, keep_state);
  }
}

}  // namespace

bool DePlosive::design(const double* row, double sample_rate, bool keep_state) {
  if (row[MIX_FX_KIND] != MIX_FX_DEPLOSIVE) return false;
  if (!(sample_rate > 0) || !std::isfinite(sample_rate)) return false;
  sample_rate_ = sample_rate;
  limit_ = std::min(clamp_finite(row[MIX_FX_FREQ], 40.0, 300.0, 150.0), 0.45 * sample_rate);
  butterworth4(low_, MIX_FX_LOW_PASS, limit_, sample_rate, keep_state);
  butterworth4(high_, MIX_FX_HIGH_PASS, limit_, sample_rate, keep_state);
  threshold_db_ = clamp_finite(row[MIX_FX_THRESHOLD_DB], -60.0, 0.0, -24.0);
  slope_ = 1.0 - 1.0 / clamp_finite(row[MIX_FX_RATIO], 1.0, 20.0, 4.0);
  range_db_ = clamp_finite(row[MIX_FX_RANGE_DB], 0.0, 40.0, 18.0);
  // One control step covers kControlFrames frames of the one-pole smoother.
  attack_coef_ = std::pow(time_coef(clamp_finite(row[MIX_FX_ATTACK], 0.0, 0.1, 0.002), sample_rate), kControlFrames);
  release_coef_ = std::pow(time_coef(clamp_finite(row[MIX_FX_RELEASE], 0.0, 1.0, 0.08), sample_rate), kControlFrames);
  // Peak envelopes: instant attack, 30 ms release.
  env_release_ = time_coef(0.03, sample_rate);
  if (!keep_state) {
    corner_ = limit_;
    tune_cut(limit_, false);
    reset();
  } else {
    cut_db_ = std::min(cut_db_, range_db_);
    tune_cut(std::min(corner_, limit_), true);
  }
  return true;
}

void DePlosive::tune_cut(double corner, bool keep_state) {
  corner_ = corner;
  butterworth4(cut_, MIX_FX_HIGH_PASS, corner, sample_rate_, keep_state);
}

void DePlosive::reset() {
  for (int s = 0; s < 2; ++s) {
    low_[s].reset();
    high_[s].reset();
    cut_[s].reset();
  }
  env_lf_ = 0.0;
  env_hf_ = 0.0;
  cut_db_ = 0.0;
  peak_db_ = 0.0;
  half_period_ = 0.0;
  half_peak_ = 0.0;
  since_cross_ = 0;
  low_positive_ = true;
  armed_ = false;
  from_ = 1.0;
  to_ = 1.0;
  pos_ = 0;
}

void DePlosive::control() {
  double target = 0.0;
  if (env_lf_ > 1e-6) {
    const double lf_db = amplitude_db(env_lf_);
    const double hf_db = env_hf_ > 1e-9 ? amplitude_db(env_hf_) : -180.0;
    const double over = lf_db - threshold_db_;
    if (over > 0.0 && lf_db - hf_db >= kDominanceDb) target = std::min(range_db_, over * slope_);
  }
  const double coef = target > cut_db_ ? attack_coef_ : release_coef_;
  cut_db_ = target + flush_denormal((cut_db_ - target) * coef);
  // Snap the release's tail to exactly no cut, so the stage goes back to
  // passing its input bit for bit.
  if (cut_db_ < 1e-3) cut_db_ = 0.0;
  if (cut_db_ > peak_db_) peak_db_ = cut_db_;
  // While a pop is detected, the corner follows its frequency (retuned only
  // when it moves by more than 2 %, so a steady pop costs no redesign).
  if (target > 0.0 && half_period_ > 0.0) {
    const double pop_hz = 0.5 * sample_rate_ / half_period_;
    const double corner = std::max(kMinCornerHz, std::min(limit_, kCornerRatio * pop_hz));
    if (std::fabs(corner - corner_) > 0.02 * corner_) tune_cut(corner, true);
  }
  from_ = to_;
  to_ = cut_db_ == 0.0 ? 1.0 : db_to_gain(-cut_db_);
  pos_ = 0;
}

void DePlosive::process(float* frame, int channels) {
  float high[2] = {0.f, 0.f};
  float x[2] = {0.f, 0.f};
  double lf = 0.0;
  double hf = 0.0;
  double low_sum = 0.0;
  for (int c = 0; c < channels; ++c) {
    x[c] = restoration_input(frame[c]);
    const float low = low_[1].process(c, low_[0].process(c, x[c]));
    const float band = high_[1].process(c, high_[0].process(c, x[c]));
    high[c] = cut_[1].process(c, cut_[0].process(c, x[c]));
    low_sum += low;
    lf = std::max(lf, std::fabs(static_cast<double>(low)));
    hf = std::max(hf, std::fabs(static_cast<double>(band)));
  }
  env_lf_ = std::max(lf, flush_denormal(env_lf_ * env_release_));
  env_hf_ = std::max(hf, flush_denormal(env_hf_ * env_release_));
  // The low band's zero crossings give the pop's frequency: half periods
  // between two crossings that each closed a half wave reaching a quarter of
  // the envelope, smoothed (a pop's onset from silence, its decaying tail or
  // silence keep the last estimate).
  const double low_mono = low_sum / channels;
  const int longest = static_cast<int>(0.05 * sample_rate_);
  if (since_cross_ < longest) ++since_cross_;
  half_peak_ = std::max(half_peak_, std::fabs(low_mono));
  if ((low_mono >= 0.0) != low_positive_) {
    low_positive_ = !low_positive_;
    const bool live = half_peak_ >= 0.25 * env_lf_ && since_cross_ < longest;
    if (live && armed_) {
      half_period_ = half_period_ > 0.0 ? 0.5 * (half_period_ + since_cross_) : static_cast<double>(since_cross_);
    }
    armed_ = live;
    since_cross_ = 0;
    half_peak_ = 0.0;
  }
  const double g = from_ == to_ ? to_ : from_ + (to_ - from_) * (static_cast<double>(pos_) * (1.0 / kControlFrames));
  if (g != 1.0) {
    const float keep = static_cast<float>(g);
    const float cut = static_cast<float>(1.0 - g);
    for (int c = 0; c < channels; ++c) frame[c] = flush_sample(keep * x[c] + cut * high[c]);
  }
  if (++pos_ == kControlFrames) control();
}

}  // namespace media_engine
