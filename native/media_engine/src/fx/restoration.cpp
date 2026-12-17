// The clip restoration chain (restoration.h) and its C API.

#include "restoration.h"

#include "audio_mix.h"
#include "cs_alloc.h"
#include "cs_status.h"

#include <new>

namespace media_engine {

bool RestorationChain::build(const double* rows, int count, double sample_rate, int channels) {
  channels_ = channels == 1 ? 1 : 2;
  latency_ = 0;
  order_.clear();
  declicks_.clear();
  dehums_.clear();
  deplosives_.clear();
  denoisers_.clear();
  if (count < 0 || (count > 0 && !rows)) return false;
  int counts[4] = {0, 0, 0, 0};
  for (int i = 0; i < count; ++i) {
    const double* row = rows + static_cast<size_t>(i) * MIX_FX_STRIDE;
    if (row[MIX_FX_ENABLED] == 0.0) continue;
    const double kind = row[MIX_FX_KIND];
    if (kind == MIX_FX_DECLICK) ++counts[kDeClick];
    if (kind == MIX_FX_DEHUM) ++counts[kDeHum];
    if (kind == MIX_FX_DEPLOSIVE) ++counts[kDePlosive];
    if (kind == MIX_FX_DENOISE) ++counts[kDenoise];
  }
  size_t stages = 0;
  for (const int c : counts) stages += static_cast<size_t>(c);
  if (!cs::try_reserve(order_, stages) || !cs::try_reserve(declicks_, static_cast<size_t>(counts[kDeClick])) ||
      !cs::try_reserve(dehums_, static_cast<size_t>(counts[kDeHum])) ||
      !cs::try_reserve(deplosives_, static_cast<size_t>(counts[kDePlosive])) ||
      !cs::try_reserve(denoisers_, static_cast<size_t>(counts[kDenoise]))) {
    return false;
  }
  for (int i = 0; i < count; ++i) {
    const double* row = rows + static_cast<size_t>(i) * MIX_FX_STRIDE;
    if (row[MIX_FX_ENABLED] == 0.0) continue;
    const double kind = row[MIX_FX_KIND];
    if (kind == MIX_FX_DECLICK) {
      declicks_.emplace_back();
      if (!declicks_.back().design(row, sample_rate, channels_)) return false;
      latency_ += declicks_.back().latency();
      order_.push_back({kDeClick, static_cast<int>(declicks_.size()) - 1});
    } else if (kind == MIX_FX_DEHUM) {
      dehums_.emplace_back();
      if (!dehums_.back().design(row, sample_rate)) return false;
      order_.push_back({kDeHum, static_cast<int>(dehums_.size()) - 1});
    } else if (kind == MIX_FX_DEPLOSIVE) {
      deplosives_.emplace_back();
      if (!deplosives_.back().design(row, sample_rate)) return false;
      order_.push_back({kDePlosive, static_cast<int>(deplosives_.size()) - 1});
    } else if (kind == MIX_FX_DENOISE) {
      denoisers_.emplace_back();
      if (!denoisers_.back().design(row, channels_)) return false;
      latency_ += Denoiser::kLatency;
      order_.push_back({kDenoise, static_cast<int>(denoisers_.size()) - 1});
    }
  }
  return true;
}

void RestorationChain::process(float* frame) {
  for (const Stage& stage : order_) {
    const size_t i = static_cast<size_t>(stage.index);
    switch (stage.kind) {
      case kDeClick:
        declicks_[i].process(frame);
        break;
      case kDeHum:
        dehums_[i].process(frame, channels_);
        break;
      case kDePlosive:
        deplosives_[i].process(frame, channels_);
        break;
      case kDenoise:
        denoisers_[i].process(frame);
        break;
    }
    // As between bus stages: no subnormal tail, NaN or inf reaches the next one.
    for (int c = 0; c < channels_; ++c) frame[c] = flush_sample(frame[c]);
  }
}

}  // namespace media_engine

// ---------------------------------------------------------------------------
// C API

struct RestorationSession {
  media_engine::RestorationChain chain;
  int channels = 2;
};

RestorationSession* restoration_session_create(double sample_rate, int channels, const double* effects,
                                               int effect_count) {
  if (channels != 1 && channels != 2) return nullptr;
  if (effect_count < 0 || (effect_count > 0 && !effects)) return nullptr;
  RestorationSession* session = new (std::nothrow) RestorationSession();
  if (!session) return nullptr;
  session->channels = channels;
  if (!session->chain.build(effects, effect_count, sample_rate, channels)) {
    delete session;
    return nullptr;
  }
  return session;
}

int restoration_session_latency(const RestorationSession* session) { return session ? session->chain.latency() : 0; }

int restoration_session_process(RestorationSession* session, float* planar, int frames, int channels) {
  if (!session || frames < 0 || (frames > 0 && !planar) || channels != session->channels) return CS_EINVAL;
  if (session->chain.empty()) return CS_OK;
  const size_t stride = static_cast<size_t>(frames);
  float frame[2] = {0.f, 0.f};
  for (size_t i = 0; i < stride; ++i) {
    for (int c = 0; c < channels; ++c) frame[c] = planar[static_cast<size_t>(c) * stride + i];
    session->chain.process(frame);
    for (int c = 0; c < channels; ++c) planar[static_cast<size_t>(c) * stride + i] = frame[c];
  }
  return CS_OK;
}

void restoration_session_destroy(RestorationSession* session) { delete session; }
