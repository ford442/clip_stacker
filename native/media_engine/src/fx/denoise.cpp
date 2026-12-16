// RNNoise suppression and voice detection (restoration.h), over the bridge in
// native/third_party/rnnoise/bridge, plus the `voice_detector_*` C API.

#include "restoration.h"

#include "audio_mix.h"
#include "cs_status.h"
#include "rnnoise_bridge.h"

#include <algorithm>
#include <cmath>
#include <new>

namespace media_engine {

namespace {

// RNNoise works in 16-bit scale; both factors are powers of two, so the
// round trip is exact.
constexpr float kToRnnoise = 32768.f;
constexpr float kFromRnnoise = 1.f / 32768.f;

// Released states wait here for the next graph build. Zero-initialized
// storage (no static constructor), single-threaded like the rest of the module.
constexpr int kPoolSlots = 64;
CsRnnoise* g_pool[kPoolSlots];
int g_pooled = 0;

}  // namespace

// ---------------------------------------------------------------------------
// RnnoiseHandle

RnnoiseHandle& RnnoiseHandle::operator=(RnnoiseHandle&& other) noexcept {
  if (this != &other) {
    release();
    state_ = other.state_;
    other.state_ = nullptr;
  }
  return *this;
}

bool RnnoiseHandle::acquire() {
  release();
  // Builds upstream's shared tables (and their one FFT plan) the first time.
  if (cs_rnnoise_prepare() != 0) return false;
  CsRnnoise* state = nullptr;
  if (g_pooled > 0) {
    state = g_pool[--g_pooled];
  } else {
    state = static_cast<CsRnnoise*>(::operator new(cs_rnnoise_size(), std::nothrow));
    if (!state) return false;
  }
  cs_rnnoise_init(state);
  state_ = state;
  return true;
}

void RnnoiseHandle::release() {
  if (!state_) return;
  if (g_pooled < kPoolSlots) {
    g_pool[g_pooled++] = state_;
  } else {
    ::operator delete(state_);
  }
  state_ = nullptr;
}

void RnnoiseHandle::reset() {
  if (state_) cs_rnnoise_init(state_);
}

int RnnoiseHandle::pooled() { return g_pooled; }

// ---------------------------------------------------------------------------
// Denoiser

bool Denoiser::design(const double* row, int channels, bool keep_state) {
  if (row[MIX_FX_KIND] != MIX_FX_DENOISE) return false;
  amount_ = static_cast<float>(clamp_finite(row[MIX_FX_AMOUNT], 0.0, 1.0, 1.0));
  // 100 dB and beyond: no limit (RNNoise's own gains, down to zero).
  const double range = clamp_finite(row[MIX_FX_RANGE_DB], 0.0, 100.0, 30.0);
  floor_ = range >= 100.0 ? 0.f : static_cast<float>(db_to_gain(-range));
  if (keep_state && mid_) return true;
  channels_ = channels == 1 ? 1 : 2;
  side_.release();
  if (!mid_.acquire()) return false;
  if (channels_ > 1 && !side_.acquire()) {
    mid_.release();
    return false;
  }
  reset();
  return true;
}

void Denoiser::reset() {
  mid_.reset();
  side_.reset();
  pos_ = 0;
  std::fill(&in_[0][0], &in_[0][0] + 2 * kFrame, 0.f);
  std::fill(&out_[0][0], &out_[0][0] + 2 * kFrame, 0.f);
  std::fill(dry_, dry_ + 2 * kLatency, 0.f);
  dry_pos_ = 0;
  voice_ = 0.f;
  last_db_ = 0.0;
  peak_db_ = 0.0;
}

void Denoiser::run_hop() {
  voice_ = cs_rnnoise_process(mid_.get(), out_[0], in_[0], floor_, gains_);
  if (channels_ > 1) cs_rnnoise_apply_gains(side_.get(), out_[1], in_[1], gains_);
  // Broadband cut for the gain-reduction meter: mean power gain up to 20 kHz
  // (upstream zeroes the bins past it).
  constexpr int kBins = 400;
  double sum = 0.0;
  for (int i = 1; i <= kBins; ++i) sum += static_cast<double>(gains_[i]) * gains_[i];
  const double mean = sum / kBins;
  last_db_ = mean >= 1.0 ? 0.0 : (mean > 1e-12 ? -0.5 * amplitude_db(mean) : 120.0);
  if (last_db_ > peak_db_) peak_db_ = last_db_;
}

void Denoiser::process(float* frame) {
  const float l = restoration_input(frame[0]);
  const float r = channels_ > 1 ? restoration_input(frame[1]) : l;
  float* dry = dry_ + static_cast<size_t>(dry_pos_) * 2;
  const float dry_l = dry[0];
  const float dry_r = dry[1];
  dry[0] = l;
  dry[1] = r;
  if (++dry_pos_ == kLatency) dry_pos_ = 0;

  float wet_l = 0.f;
  float wet_r = 0.f;
  if (channels_ > 1) {
    const float m = out_[0][pos_];
    const float s = out_[1][pos_];
    wet_l = (m + s) * kFromRnnoise;
    wet_r = (m - s) * kFromRnnoise;
    in_[0][pos_] = (l + r) * 0.5f * kToRnnoise;
    in_[1][pos_] = (l - r) * 0.5f * kToRnnoise;
  } else {
    wet_l = out_[0][pos_] * kFromRnnoise;
    in_[0][pos_] = l * kToRnnoise;
  }
  if (++pos_ == kFrame) {
    run_hop();
    pos_ = 0;
  }
  if (amount_ >= 1.f) {
    frame[0] = flush_sample(wet_l);
    if (channels_ > 1) frame[1] = flush_sample(wet_r);
  } else {
    frame[0] = flush_sample(dry_l + amount_ * (wet_l - dry_l));
    if (channels_ > 1) frame[1] = flush_sample(dry_r + amount_ * (wet_r - dry_r));
  }
}

// ---------------------------------------------------------------------------
// VoiceDetector

bool VoiceDetector::init() {
  if (!state_.acquire()) return false;
  reset();
  return true;
}

void VoiceDetector::reset() {
  state_.reset();
  pos_ = 0;
  probability_ = 0.f;
  std::fill(in_, in_ + Denoiser::kFrame, 0.f);
  std::fill(history_, history_ + kMaxWindow, 0.f);
  history_pos_ = 0;
  windowed_ = 0.f;
}

void VoiceDetector::set_window(int hops) {
  window_ = std::max(1, std::min(kMaxWindow, hops));
  std::fill(history_, history_ + kMaxWindow, 0.f);
  history_pos_ = 0;
  windowed_ = 0.f;
}

bool VoiceDetector::push(const float* frame, int channels) {
  const float mono =
      channels > 1 ? (restoration_input(frame[0]) + restoration_input(frame[1])) * 0.5f : restoration_input(frame[0]);
  in_[pos_] = mono * kToRnnoise;
  if (++pos_ < Denoiser::kFrame) return false;
  pos_ = 0;
  probability_ = cs_rnnoise_process(state_.get(), scratch_, in_, 0.f, nullptr);
  history_[history_pos_] = probability_;
  if (++history_pos_ == window_) history_pos_ = 0;
  // Summed afresh each hop (at most 64 adds per 480 frames): no drift.
  float sum = 0.f;
  for (int i = 0; i < window_; ++i) sum += history_[i];
  windowed_ = sum / static_cast<float>(window_);
  return true;
}

}  // namespace media_engine

// ---------------------------------------------------------------------------
// C API

struct VoiceDetectorHandle {
  media_engine::VoiceDetector detector;
};

VoiceDetectorHandle* voice_detector_create(void) {
  VoiceDetectorHandle* handle = new (std::nothrow) VoiceDetectorHandle();
  if (!handle) return nullptr;
  if (!handle->detector.init()) {
    delete handle;
    return nullptr;
  }
  return handle;
}

int voice_detector_process(VoiceDetectorHandle* detector, const float* planar, int frames, int channels, float* out,
                           int capacity) {
  if (!detector || frames < 0 || (frames > 0 && !planar) || (channels != 1 && channels != 2) || capacity < 0 ||
      (capacity > 0 && !out)) {
    return CS_EINVAL;
  }
  int written = 0;
  for (int f = 0; f < frames; ++f) {
    float frame[2] = {planar[f], channels > 1 ? planar[static_cast<size_t>(frames) + f] : 0.f};
    if (detector->detector.push(frame, channels) && written < capacity) {
      out[written++] = detector->detector.probability();
    }
  }
  return written;
}

void voice_detector_destroy(VoiceDetectorHandle* detector) { delete detector; }
