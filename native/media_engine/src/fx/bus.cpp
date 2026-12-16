// Lane buses, master bus and their C API (`bus_graph_*`, `loudness_meter_*`).
// See bus.h for the signal flow.

#include "bus.h"

#include "audio_mix.h"
#include "cs_alloc.h"
#include "cs_status.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <new>

namespace media_engine {

namespace {

bool is_eq_kind(double kind) {
  return kind == MIX_FX_PEAKING || kind == MIX_FX_LOW_SHELF || kind == MIX_FX_HIGH_SHELF ||
         kind == MIX_FX_HIGH_PASS || kind == MIX_FX_LOW_PASS;
}

/** Kinds that build a chain stage (the ducker is the lane's, the de-clicker offline only). */
bool is_stage_kind(double kind) {
  return is_eq_kind(kind) || kind == MIX_FX_COMPRESSOR || kind == MIX_FX_GATE || kind == MIX_FX_DEESSER ||
         kind == MIX_FX_LIMITER || kind == MIX_FX_DENOISE || kind == MIX_FX_DEHUM || kind == MIX_FX_DEPLOSIVE;
}

float frame_peak(const float* frame, int channels) {
  float peak = std::fabs(frame[0]);
  if (channels > 1) peak = std::max(peak, std::fabs(frame[1]));
  return peak;
}

/** Seconds a voice-keyed duck's detector hears ahead of the lanes (half its voice window). */
constexpr double kVoiceLookahead = 0.2;

double gain_to_reduction_db(float gain) {
  return gain < 1.f && gain > 0.f ? -20.0 * std::log10(static_cast<double>(gain)) : 0.0;
}

}  // namespace

// ---------------------------------------------------------------------------
// BusChain

template <typename Visit>
bool BusChain::walk(const double* rows, int count, const double** ducker, Visit&& visit) const {
  if (ducker) *ducker = nullptr;
  int stages = 0;
  for (int i = 0; i < count; ++i) {
    const double* row = rows + static_cast<size_t>(i) * MIX_FX_STRIDE;
    if (row[MIX_FX_ENABLED] == 0.0) continue;
    const double kind = row[MIX_FX_KIND];
    if (kind == MIX_FX_DUCKER) {
      if (!limiters_only_ && ducker && !*ducker) *ducker = row;
      continue;
    }
    if (limiters_only_ && kind != MIX_FX_LIMITER) continue;
    long long code = -1;
    if (is_eq_kind(kind)) {
      code = kBiquad;
    } else if (kind == MIX_FX_COMPRESSOR) {
      code = kCompressor;
    } else if (kind == MIX_FX_GATE) {
      code = kGate;
    } else if (kind == MIX_FX_DEESSER) {
      code = kDeEsser;
    } else if (kind == MIX_FX_LIMITER) {
      // The look-ahead is structure: it sets the chain's latency.
      code = kLimiter + 8LL * Limiter::latency_for(row, sample_rate_);
    } else if (kind == MIX_FX_DENOISE) {
      code = kDenoise;
    } else if (kind == MIX_FX_DEHUM) {
      code = kDeHum;
    } else if (kind == MIX_FX_DEPLOSIVE) {
      code = kDePlosive;
    }
    if (code < 0) continue;
    if (stages >= MIX_BUS_MAX_STAGES) break;
    if (!visit(stages, code)) return false;
    ++stages;
  }
  return visit(stages, -1);
}

bool BusChain::signature(const double* rows, int count, std::vector<long long>* out,
                         const double** ducker) const {
  out->clear();
  return walk(rows, count, ducker, [&](int, long long code) { return code < 0 || cs::try_push_back(*out, code); });
}

bool BusChain::build(const double* rows, int count, double sample_rate, int channels, bool limiters_only,
                     const double** ducker, int* row_stage) {
  if (row_stage) std::fill(row_stage, row_stage + count, -1);
  sample_rate_ = sample_rate;
  channels_ = channels;
  limiters_only_ = limiters_only;
  order_.clear();
  biquads_.clear();
  compressors_.clear();
  gates_.clear();
  deessers_.clear();
  limiters_.clear();
  denoisers_.clear();
  dehums_.clear();
  deplosives_.clear();
  latency_ = 0;
  if (!signature(rows, count, &signature_, ducker)) return false;
  const size_t stages = signature_.size();
  // Exactly as many of each kind as the chain holds: a denoiser carries its
  // FIFOs inline, so reserving `stages` of every kind would waste a lot.
  size_t of_kind[8] = {0, 0, 0, 0, 0, 0, 0, 0};
  for (const long long code : signature_) ++of_kind[static_cast<size_t>(code % 8)];
  if (!cs::try_reserve(order_, stages) || !cs::try_reserve(biquads_, of_kind[kBiquad]) ||
      !cs::try_reserve(compressors_, of_kind[kCompressor]) || !cs::try_reserve(gates_, of_kind[kGate]) ||
      !cs::try_reserve(deessers_, of_kind[kDeEsser]) || !cs::try_reserve(limiters_, of_kind[kLimiter]) ||
      !cs::try_reserve(denoisers_, of_kind[kDenoise]) || !cs::try_reserve(dehums_, of_kind[kDeHum]) ||
      !cs::try_reserve(deplosives_, of_kind[kDePlosive])) {
    return false;
  }
  for (int i = 0; i < count && order_.size() < stages; ++i) {
    const double* row = rows + static_cast<size_t>(i) * MIX_FX_STRIDE;
    if (row[MIX_FX_ENABLED] == 0.0) continue;
    const double kind = row[MIX_FX_KIND];
    if (limiters_only && kind != MIX_FX_LIMITER) continue;
    const size_t before = order_.size();
    if (!build_stage(row, kind, sample_rate, channels)) return false;
    if (row_stage && order_.size() > before) row_stage[i] = static_cast<int>(before);
  }
  return true;
}

bool BusChain::build_stage(const double* row, double kind, double sample_rate, int channels) {
  if (is_eq_kind(kind)) {
    biquads_.emplace_back();
    biquads_.back().design(row, sample_rate);
    order_.push_back({kBiquad, static_cast<int>(biquads_.size()) - 1});
  } else if (kind == MIX_FX_COMPRESSOR) {
    compressors_.emplace_back();
    compressors_.back().design(row, sample_rate);
    order_.push_back({kCompressor, static_cast<int>(compressors_.size()) - 1});
  } else if (kind == MIX_FX_GATE) {
    gates_.emplace_back();
    gates_.back().design(row, sample_rate);
    order_.push_back({kGate, static_cast<int>(gates_.size()) - 1});
  } else if (kind == MIX_FX_DEESSER) {
    deessers_.emplace_back();
    deessers_.back().design(row, sample_rate);
    order_.push_back({kDeEsser, static_cast<int>(deessers_.size()) - 1});
  } else if (kind == MIX_FX_LIMITER) {
    limiters_.emplace_back();
    if (!limiters_.back().design(row, sample_rate, channels)) {
      limiters_.pop_back();
      return true;
    }
    latency_ += limiters_.back().latency();
    order_.push_back({kLimiter, static_cast<int>(limiters_.size()) - 1});
  } else if (kind == MIX_FX_DENOISE) {
    // RNNoise states come from the pool (allocated here, at build, never while processing).
    denoisers_.emplace_back();
    if (!denoisers_.back().design(row, channels)) {
      denoisers_.pop_back();
      return false;
    }
    latency_ += Denoiser::kLatency;
    order_.push_back({kDenoise, static_cast<int>(denoisers_.size()) - 1});
  } else if (kind == MIX_FX_DEHUM) {
    dehums_.emplace_back();
    dehums_.back().design(row, sample_rate);
    order_.push_back({kDeHum, static_cast<int>(dehums_.size()) - 1});
  } else if (kind == MIX_FX_DEPLOSIVE) {
    deplosives_.emplace_back();
    deplosives_.back().design(row, sample_rate);
    order_.push_back({kDePlosive, static_cast<int>(deplosives_.size()) - 1});
  }
  return true;
}

bool BusChain::matches(const double* rows, int count, const double** ducker) const {
  // In place, against the stored signature: this runs on the audio thread
  // for every retune message (every slider drag), so it must not allocate.
  const size_t n = signature_.size();
  return walk(rows, count, ducker, [&](int stage, long long code) {
    const size_t i = static_cast<size_t>(stage);
    return code < 0 ? i == n : i < n && signature_[i] == code;
  });
}

bool BusChain::retune(const double* rows, int count, const double** ducker) {
  if (!matches(rows, count, ducker)) return false;
  size_t stage = 0;
  for (int i = 0; i < count && stage < order_.size(); ++i) {
    const double* row = rows + static_cast<size_t>(i) * MIX_FX_STRIDE;
    if (row[MIX_FX_ENABLED] == 0.0) continue;
    const double kind = row[MIX_FX_KIND];
    if (kind == MIX_FX_DUCKER || (limiters_only_ && kind != MIX_FX_LIMITER)) continue;
    if (!is_stage_kind(kind)) continue;
    retune_stage(static_cast<int>(stage++), row);
  }
  return true;
}

void BusChain::retune_stage(int stage, const double* row) {
  if (stage < 0 || stage >= static_cast<int>(order_.size())) return;
  const Stage& s = order_[static_cast<size_t>(stage)];
  switch (s.kind) {
    case kBiquad:
      biquads_[s.index].design(row, sample_rate_, true);
      break;
    case kCompressor:
      compressors_[s.index].design(row, sample_rate_, true);
      break;
    case kGate:
      gates_[s.index].design(row, sample_rate_, true);
      break;
    case kDeEsser:
      deessers_[s.index].design(row, sample_rate_, true);
      break;
    case kLimiter:
      limiters_[s.index].retune(row, sample_rate_);
      break;
    case kDenoise:
      denoisers_[s.index].design(row, channels_, true);
      break;
    case kDeHum:
      dehums_[s.index].design(row, sample_rate_, true);
      break;
    case kDePlosive:
      deplosives_[s.index].design(row, sample_rate_, true);
      break;
  }
}

void BusChain::reset() {
  for (Biquad& b : biquads_) b.reset();
  for (Compressor& c : compressors_) c.reset();
  for (Gate& g : gates_) g.reset();
  for (DeEsser& d : deessers_) d.reset();
  for (Limiter& l : limiters_) l.reset();
  for (Denoiser& d : denoisers_) d.reset();
  for (DeHum& d : dehums_) d.reset();
  for (DePlosive& d : deplosives_) d.reset();
}

void BusChain::process(float* frame) {
  for (const Stage& s : order_) {
    switch (s.kind) {
      case kBiquad: {
        Biquad& b = biquads_[s.index];
        for (int c = 0; c < channels_; ++c) frame[c] = b.process(c, frame[c]);
        break;
      }
      case kCompressor: {
        const float g = compressors_[s.index].gain(frame_peak(frame, channels_));
        for (int c = 0; c < channels_; ++c) frame[c] *= g;
        break;
      }
      case kGate: {
        const float g = gates_[s.index].gain(frame_peak(frame, channels_));
        for (int c = 0; c < channels_; ++c) frame[c] *= g;
        break;
      }
      case kDeEsser:
        deessers_[s.index].process(frame, channels_);
        break;
      case kLimiter:
        limiters_[s.index].process(frame, frame);
        break;
      case kDenoise:
        denoisers_[s.index].process(frame);
        break;
      case kDeHum:
        dehums_[s.index].process(frame, channels_);
        break;
      case kDePlosive:
        deplosives_[s.index].process(frame, channels_);
        break;
    }
    for (int c = 0; c < channels_; ++c) frame[c] = flush_sample(frame[c]);
  }
}

double BusChain::peak_reduction_db() const {
  double db = 0.0;
  for (const Compressor& c : compressors_) db += c.peak_reduction_db();
  for (const Gate& g : gates_) db += g.peak_reduction_db();
  for (const DeEsser& d : deessers_) db += d.peak_reduction_db();
  for (const Limiter& l : limiters_) db += gain_to_reduction_db(l.min_gain());
  for (const Denoiser& d : denoisers_) db += d.peak_reduction_db();
  for (const DePlosive& d : deplosives_) db += d.peak_reduction_db();
  return db;
}

void BusChain::restart_peaks() {
  for (Compressor& c : compressors_) c.restart_peak();
  for (Gate& g : gates_) g.restart_peak();
  for (DeEsser& d : deessers_) d.restart_peak();
  for (Limiter& l : limiters_) l.restart_peak();
  for (Denoiser& d : denoisers_) d.restart_peak();
  for (DePlosive& d : deplosives_) d.restart_peak();
}

// ---------------------------------------------------------------------------
// BusGraph

bool BusGraph::valid_range(int first, int count, int effect_count) {
  return cs_span_ok(first, count, effect_count);
}

int BusGraph::validate(const BusLayout& l) const {
  if (l.effect_count < 0 || (l.effect_count > 0 && !l.effects)) return CS_EINVAL;
  if (l.bus_count < 0 || l.bus_count > MIX_BUS_MAX_LANES || (l.bus_count > 0 && !l.buses)) return CS_EINVAL;
  if (!std::isfinite(l.output_gain_db)) return CS_EINVAL;
  for (int b = 0; b < l.bus_count; ++b) {
    const int* bus = l.buses + b * MIX_BUS_STRIDE;
    if (!valid_range(bus[MIX_BUS_FX_FIRST], bus[MIX_BUS_FX_COUNT], l.effect_count)) return CS_ERANGE;
  }
  if (!valid_range(l.master_first, l.master_count, l.effect_count) ||
      !valid_range(l.final_first, l.final_count, l.effect_count)) {
    return CS_ERANGE;
  }
  return CS_OK;
}

int BusGraph::build(double sample_rate, int channels, const BusLayout& l, int flags) {
  if (!(sample_rate > 0) || !std::isfinite(sample_rate) || (channels != 1 && channels != 2)) return CS_EINVAL;
  sample_rate_ = sample_rate;
  channels_ = channels;
  const int rc = validate(l);
  if (rc != CS_OK) return rc;

  lanes_.clear();
  if (!cs::try_reserve(lanes_, static_cast<size_t>(l.bus_count) + 1)) return CS_ENOMEM;
  lanes_.resize(static_cast<size_t>(l.bus_count) + 1);
  // The effect rows, kept: automation redesigns a stage from its row.
  const size_t row_doubles = static_cast<size_t>(l.effect_count) * MIX_FX_STRIDE;
  if (!cs::try_reserve(base_rows_, row_doubles) || !cs::try_reserve(rows_, row_doubles) ||
      !cs::try_reserve(targets_, static_cast<size_t>(l.effect_count))) {
    return CS_ENOMEM;
  }
  base_rows_.assign(l.effects, l.effects + row_doubles);
  rows_.assign(l.effects, l.effects + row_doubles);
  targets_.assign(static_cast<size_t>(l.effect_count), RowTarget{});
  std::vector<int> stage_of;
  if (!cs::try_reserve(stage_of, static_cast<size_t>(l.effect_count))) return CS_ENOMEM;
  auto record = [&](Where where, int lane, int first, int count) {
    for (int i = 0; i < count; ++i) {
      if (stage_of[static_cast<size_t>(i)] >= 0) {
        targets_[static_cast<size_t>(first) + static_cast<size_t>(i)] = {where, lane, stage_of[static_cast<size_t>(i)]};
      }
    }
  };
  auto_.clear();
  auto_keys_.clear();
  pos_ = 0;
  auto_pending_ = true;
  lane_latency_ = 0;
  tap_count_ = 0;
  bool any = false;
  for (int b = 0; b < l.bus_count; ++b) {
    const int* bus = l.buses + b * MIX_BUS_STRIDE;
    Lane& lane = lanes_[b];
    if ((bus[MIX_BUS_FLAGS] & MIX_BUS_TAP) != 0) lane.tap = tap_count_++;
    const double* duck_row = nullptr;
    stage_of.assign(static_cast<size_t>(bus[MIX_BUS_FX_COUNT]), -1);
    if (!lane.chain.build(l.effects + static_cast<size_t>(bus[MIX_BUS_FX_FIRST]) * MIX_FX_STRIDE,
                          bus[MIX_BUS_FX_COUNT], sample_rate, channels, false, &duck_row, stage_of.data())) {
      return CS_ENOMEM;
    }
    record(Where::kLane, b, bus[MIX_BUS_FX_FIRST], bus[MIX_BUS_FX_COUNT]);
    if (duck_row) {
      // A key must already be processed this frame: packed before this lane.
      const double key = duck_row[MIX_FX_KEY];
      if (key >= 0.0 && key < static_cast<double>(b)) {
        lane.key = static_cast<int>(key);
        lane.has_duck = lane.duck.design(duck_row, sample_rate);
        lane.duck_voice = lane.has_duck && duck_row[MIX_FX_MODE] == MIX_DUCK_KEY_VOICE;
        if (lane.has_duck) {
          targets_[static_cast<size_t>((duck_row - l.effects) / MIX_FX_STRIDE)] = {Where::kDuck, b, 0};
        }
      }
    }
    any = any || !lane.chain.empty() || lane.has_duck;
    lane_latency_ = std::max(lane_latency_, lane.chain.latency());
  }
  if ((flags & MIX_BUS_FLAG_TAP_DIRECT) != 0) lanes_.back().tap = tap_count_++;
  // One voice detector per lane a voice-keyed duck listens to, hearing
  // kVoiceLookahead seconds ahead of the (delayed) lanes it is mixed with:
  // the duck then asks whether the key was speech for most of the window
  // centred on the frame, which a knock or a beep never is.
  voices_.clear();
  size_t voiced = 0;
  for (const Lane& lane : lanes_) voiced += lane.duck_voice ? 1 : 0;
  if (!cs::try_reserve(voices_, voiced)) return CS_ENOMEM;
  voice_delay_ = voiced > 0 ? static_cast<int>(std::lround(kVoiceLookahead * sample_rate)) : 0;
  const int window = std::max(1, static_cast<int>(std::lround(2.0 * voice_delay_ / MIX_VOICE_HOP_FRAMES)));
  for (Lane& lane : lanes_) {
    if (!lane.duck_voice) continue;
    Lane& key = lanes_[static_cast<size_t>(lane.key)];
    if (key.voice >= 0) continue;
    voices_.emplace_back();
    if (!voices_.back().init()) return CS_ENOMEM;
    voices_.back().set_window(window);
    key.voice = static_cast<int>(voices_.size()) - 1;
  }
  for (Lane& lane : lanes_) {
    lane.pdc_frames = lane_latency_ - lane.chain.latency();
    const size_t pdc = static_cast<size_t>(lane.pdc_frames) * channels;
    if (!cs::try_reserve(lane.pdc, pdc)) return CS_ENOMEM;
    lane.pdc.assign(pdc, 0.f);
    lane.pdc_pos = 0;
    const size_t look = static_cast<size_t>(voice_delay_) * channels;
    if (!cs::try_reserve(lane.look, look)) return CS_ENOMEM;
    lane.look.assign(look, 0.f);
    lane.look_pos = 0;
  }
  stage_of.assign(static_cast<size_t>(l.master_count), -1);
  if (!master_.build(l.effects + static_cast<size_t>(l.master_first) * MIX_FX_STRIDE, l.master_count, sample_rate,
                     channels, false, nullptr, stage_of.data())) {
    return CS_ENOMEM;
  }
  record(Where::kMaster, 0, l.master_first, l.master_count);
  stage_of.assign(static_cast<size_t>(l.final_count), -1);
  if (!final_.build(l.effects + static_cast<size_t>(l.final_first) * MIX_FX_STRIDE, l.final_count, sample_rate,
                    channels, true, nullptr, stage_of.data())) {
    return CS_ENOMEM;
  }
  record(Where::kFinal, 0, l.final_first, l.final_count);
  const double gain_db = std::max(-60.0, std::min(60.0, l.output_gain_db));
  output_gain_ = gain_db == 0.0 ? 1.f : static_cast<float>(db_to_gain(gain_db));
  meter_on_ = (flags & MIX_BUS_FLAG_METER) != 0;
  if (meter_on_ && !meter_.init(sample_rate, channels)) return CS_EINVAL;
  if (!cs::try_reserve(lane_out_, lanes_.size() * channels)) return CS_ENOMEM;
  lane_out_.assign(lanes_.size() * channels, 0.f);
  // A tap leaves before the master chain and the final stage, so it waits
  // out their look-ahead to stay frame-aligned with the output.
  tap_delay_ = master_.latency() + final_.latency();
  const size_t ring = static_cast<size_t>(tap_count_) * static_cast<size_t>(tap_delay_) * channels;
  if (!cs::try_reserve(tap_ring_, ring)) return CS_ENOMEM;
  tap_ring_.assign(ring, 0.f);
  tap_pos_ = 0;
  latency_ = lane_latency_ + voice_delay_ + master_.latency() + final_.latency();
  active_ = any || !master_.empty() || !final_.empty() || output_gain_ != 1.f || meter_on_ || tap_count_ > 0;
  processed_ = 0;
  return CS_OK;
}

int BusGraph::retune(const BusLayout& l) {
  const int rc = validate(l);
  if (rc != CS_OK) return rc;
  if (l.bus_count != lane_count()) return CS_ESTATE;
  // Automation addresses rows by index, so the row count is structure too.
  if (static_cast<size_t>(l.effect_count) != targets_.size()) return CS_ESTATE;
  auto lane_rows = [&](int b) {
    const int* bus = l.buses + b * MIX_BUS_STRIDE;
    return l.effects + static_cast<size_t>(bus[MIX_BUS_FX_FIRST]) * MIX_FX_STRIDE;
  };
  auto lane_count_of = [&](int b) { return l.buses[b * MIX_BUS_STRIDE + MIX_BUS_FX_COUNT]; };
  const double* master_rows = l.effects + static_cast<size_t>(l.master_first) * MIX_FX_STRIDE;
  const double* final_rows = l.effects + static_cast<size_t>(l.final_first) * MIX_FX_STRIDE;

  // Check everything first, so a mismatch leaves the graph untouched.
  for (int b = 0; b < l.bus_count; ++b) {
    const Lane& lane = lanes_[b];
    const double* duck_row = nullptr;
    if (!lane.chain.matches(lane_rows(b), lane_count_of(b), &duck_row)) return CS_ESTATE;
    const bool duck = duck_row && duck_row[MIX_FX_KEY] >= 0.0 && duck_row[MIX_FX_KEY] < static_cast<double>(b);
    if (duck != lane.has_duck || (duck && static_cast<int>(duck_row[MIX_FX_KEY]) != lane.key)) return CS_ESTATE;
    // The key mode decides which lanes carry a voice detector: structure.
    if (duck && (duck_row[MIX_FX_MODE] == MIX_DUCK_KEY_VOICE) != lane.duck_voice) return CS_ESTATE;
    const bool tapped = (l.buses[b * MIX_BUS_STRIDE + MIX_BUS_FLAGS] & MIX_BUS_TAP) != 0;
    if (tapped != (lane.tap >= 0)) return CS_ESTATE;
  }
  if (!master_.matches(master_rows, l.master_count, nullptr) || !final_.matches(final_rows, l.final_count, nullptr)) {
    return CS_ESTATE;
  }

  // Same size, so this copies into the vectors' storage (no allocation).
  std::copy(l.effects, l.effects + base_rows_.size(), base_rows_.begin());
  std::copy(l.effects, l.effects + rows_.size(), rows_.begin());
  // Automated fields keep the value their curve last gave them, so a retune
  // (another field's slider) does not jump them back to the layout's value.
  for (const AutoField& a : auto_) {
    if (std::isfinite(a.value)) rows_[static_cast<size_t>(a.row) * MIX_FX_STRIDE + static_cast<size_t>(a.field)] = a.value;
  }
  auto live = [&](const double* layout_row) { return rows_.data() + (layout_row - l.effects); };
  for (int b = 0; b < l.bus_count; ++b) {
    Lane& lane = lanes_[b];
    const double* duck_row = nullptr;
    lane.chain.retune(live(lane_rows(b)), lane_count_of(b), &duck_row);
    if (lane.has_duck) lane.duck.design(duck_row, sample_rate_, true);
  }
  master_.retune(live(master_rows), l.master_count, nullptr);
  final_.retune(live(final_rows), l.final_count, nullptr);
  const double gain_db = std::max(-60.0, std::min(60.0, l.output_gain_db));
  output_gain_ = gain_db == 0.0 ? 1.f : static_cast<float>(db_to_gain(gain_db));
  auto_pending_ = true;
  return CS_OK;
}

namespace {

/** Fields a curve may drive; a limiter's look-ahead (ATTACK) is structure and is refused separately. */
bool automatable_field(double field) {
  return field == MIX_FX_FREQ || field == MIX_FX_GAIN_DB || field == MIX_FX_Q || field == MIX_FX_THRESHOLD_DB ||
         field == MIX_FX_RATIO || field == MIX_FX_ATTACK || field == MIX_FX_RELEASE || field == MIX_FX_KNEE_DB ||
         field == MIX_FX_HOLD || field == MIX_FX_RANGE_DB || field == MIX_FX_AMOUNT;
}

bool whole(double v) { return std::isfinite(v) && v == std::floor(v); }

}  // namespace

int BusGraph::set_automation(const double* rows, int row_count, const double* keys, int key_count) {
  if (row_count < 0 || row_count > MIX_AUTO_MAX_ROWS || key_count < 0 || (row_count > 0 && !rows) ||
      (key_count > 0 && !keys)) {
    return CS_EINVAL;
  }
  // Validate everything first: a refused call leaves the old automation running.
  const double effect_count = static_cast<double>(targets_.size());
  for (int r = 0; r < row_count; ++r) {
    const double* a = rows + static_cast<size_t>(r) * MIX_AUTO_STRIDE;
    const double row = a[MIX_AUTO_ROW];
    const double first = a[MIX_AUTO_KEY_FIRST];
    const double count = a[MIX_AUTO_KEY_COUNT];
    if (!whole(row) || row < 0 || row >= effect_count) return CS_EINVAL;
    if (!automatable_field(a[MIX_AUTO_FIELD])) return CS_EINVAL;
    if (!whole(first) || !whole(count) || first < 0 || count < 1 || first + count > static_cast<double>(key_count)) {
      return CS_EINVAL;
    }
    if (!std::isfinite(a[MIX_AUTO_MIN]) || !std::isfinite(a[MIX_AUTO_MAX]) || a[MIX_AUTO_MIN] > a[MIX_AUTO_MAX]) {
      return CS_EINVAL;
    }
    const double* base = base_rows_.data() + static_cast<size_t>(row) * MIX_FX_STRIDE;
    if (base[MIX_FX_KIND] == MIX_FX_LIMITER && a[MIX_AUTO_FIELD] == MIX_FX_ATTACK) return CS_EINVAL;
    double previous = -std::numeric_limits<double>::infinity();
    for (int k = 0; k < static_cast<int>(count); ++k) {
      const double* key = keys + (static_cast<size_t>(first) + static_cast<size_t>(k)) * MIX_KEY_STRIDE;
      if (!std::isfinite(key[MIX_KEY_TIME]) || !std::isfinite(key[MIX_KEY_VALUE]) || key[MIX_KEY_TIME] < previous) {
        return CS_EINVAL;
      }
      previous = key[MIX_KEY_TIME];
    }
  }
  const size_t key_doubles = static_cast<size_t>(key_count) * MIX_KEY_STRIDE;
  if (!cs::try_reserve(auto_keys_, key_doubles) || !cs::try_reserve(auto_, static_cast<size_t>(row_count))) {
    return CS_ENOMEM;
  }
  // Fields that lose their curve go back to the layout's value.
  for (const AutoField& a : auto_) {
    const size_t at = static_cast<size_t>(a.row) * MIX_FX_STRIDE + static_cast<size_t>(a.field);
    if (rows_[at] != base_rows_[at]) {
      rows_[at] = base_rows_[at];
      retune_row(a.row);
    }
  }
  auto_.clear();
  auto_keys_.assign(keys, keys + key_doubles);
  for (int r = 0; r < row_count; ++r) {
    const double* a = rows + static_cast<size_t>(r) * MIX_AUTO_STRIDE;
    const int row = static_cast<int>(a[MIX_AUTO_ROW]);
    const RowTarget& target = targets_[static_cast<size_t>(row)];
    if (target.where == Where::kNone) continue;
    AutoField field;
    field.row = row;
    field.field = static_cast<int>(a[MIX_AUTO_FIELD]);
    field.min = a[MIX_AUTO_MIN];
    field.max = a[MIX_AUTO_MAX];
    // A voice duck's look-ahead delays the lanes' sum (and so the master) too.
    const long long lanes = static_cast<long long>(lane_latency_) + voice_delay_;
    field.delay = target.where == Where::kMaster  ? lanes
                  : target.where == Where::kFinal ? lanes + master_.latency()
                                                  : 0;
    field.curve = Curve(auto_keys_.data() + static_cast<size_t>(a[MIX_AUTO_KEY_FIRST]) * MIX_KEY_STRIDE,
                        static_cast<int>(a[MIX_AUTO_KEY_COUNT]));
    auto_.push_back(field);
  }
  std::sort(auto_.begin(), auto_.end(), [](const AutoField& a, const AutoField& b) { return a.row < b.row; });
  auto_pending_ = true;
  return CS_OK;
}

void BusGraph::set_position(double frame) {
  if (!std::isfinite(frame)) return;
  pos_ = std::llround(frame);
  auto_pending_ = true;
}

void BusGraph::retune_row(int row) {
  const RowTarget& t = targets_[static_cast<size_t>(row)];
  const double* data = rows_.data() + static_cast<size_t>(row) * MIX_FX_STRIDE;
  switch (t.where) {
    case Where::kLane:
      lanes_[static_cast<size_t>(t.lane)].chain.retune_stage(t.stage, data);
      break;
    case Where::kDuck:
      lanes_[static_cast<size_t>(t.lane)].duck.design(data, sample_rate_, true);
      break;
    case Where::kMaster:
      master_.retune_stage(t.stage, data);
      break;
    case Where::kFinal:
      final_.retune_stage(t.stage, data);
      break;
    case Where::kNone:
      break;
  }
}

void BusGraph::apply_automation() {
  // Lane stages hear timeline frame `pos_`; the master hears the lanes' sum
  // after their delay compensation, and the final stage the master's output
  // (`AutoField::delay`).
  // `auto_` is sorted by row: one redesign per row, however many of its fields moved.
  size_t i = 0;
  while (i < auto_.size()) {
    const int row = auto_[i].row;
    bool moved = false;
    for (; i < auto_.size() && auto_[i].row == row; ++i) {
      AutoField& a = auto_[i];
      double v = a.curve.sample(static_cast<double>(pos_ - a.delay) / sample_rate_);
      v = v < a.min ? a.min : (v > a.max ? a.max : v);
      double& slot = rows_[static_cast<size_t>(row) * MIX_FX_STRIDE + static_cast<size_t>(a.field)];
      a.value = v;
      if (v != slot) {
        slot = v;
        moved = true;
      }
    }
    if (moved) retune_row(row);
  }
  auto_pending_ = false;
}

void BusGraph::process(const float* lanes, float* out, float* taps, int frames) {
  // Untapped graphs (the preview's, always) run the loop without a tap in it.
  if (tap_count_ > 0) {
    run<true>(lanes, out, taps, frames);
  } else {
    run<false>(lanes, out, nullptr, frames);
  }
}

template <bool Taps>
void BusGraph::run(const float* lanes, float* out, float* taps, int frames) {
  const int ch = channels_;
  const size_t block = static_cast<size_t>(frames) * ch;
  const int lane_total = static_cast<int>(lanes_.size());
  for (int f = 0; f < frames; ++f) {
    // Automation at control rate, on the timeline's frame grid, so any
    // blocking (worklet quanta, export chunks) retunes on the same frames.
    if (!auto_.empty() && (auto_pending_ || pos_ % kControlFrames == 0)) apply_automation();
    ++pos_;
    float sum[2] = {0.f, 0.f};
    for (int l = 0; l < lane_total; ++l) {
      Lane& lane = lanes_[l];
      const float* in = lanes + l * block + static_cast<size_t>(f) * ch;
      float x[2] = {in[0], ch > 1 ? in[1] : 0.f};
      if (!lane.chain.empty()) lane.chain.process(x);
      if (lane.pdc_frames > 0) {
        float* slot = lane.pdc.data() + static_cast<size_t>(lane.pdc_pos) * ch;
        for (int c = 0; c < ch; ++c) std::swap(slot[c], x[c]);
        if (++lane.pdc_pos == lane.pdc_frames) lane.pdc_pos = 0;
      }
      if (lane.voice >= 0) voices_[static_cast<size_t>(lane.voice)].push(x, ch);
      if (voice_delay_ > 0) {
        float* slot = lane.look.data() + static_cast<size_t>(lane.look_pos) * ch;
        for (int c = 0; c < ch; ++c) std::swap(slot[c], x[c]);
        if (++lane.look_pos == voice_delay_) lane.look_pos = 0;
      }
      if (lane.has_duck) {
        float key_peak = frame_peak(lane_out_.data() + static_cast<size_t>(lane.key) * ch, ch);
        // Voice-keyed: the key counts only while RNNoise hears speech in it
        // for most of the window around this frame.
        if (lane.duck_voice &&
            voices_[static_cast<size_t>(lanes_[static_cast<size_t>(lane.key)].voice)].windowed() <
                VoiceDetector::kVoiced) {
          key_peak = 0.f;
        }
        const float g = lane.duck.gain(key_peak);
        if (g != 1.f) {
          for (int c = 0; c < ch; ++c) x[c] *= g;
        }
      }
      float* keep = lane_out_.data() + static_cast<size_t>(l) * ch;
      for (int c = 0; c < ch; ++c) {
        keep[c] = x[c];
        sum[c] += x[c];
      }
      if constexpr (Taps) {
        if (lane.tap >= 0) {
          // Exactly what this lane added to `sum`, `tap_delay_` frames late.
          float y[2] = {x[0], x[1]};
          if (tap_delay_ > 0) {
            const size_t frame = static_cast<size_t>(lane.tap) * static_cast<size_t>(tap_delay_) +
                                 static_cast<size_t>(tap_pos_);
            float* slot = tap_ring_.data() + frame * ch;
            for (int c = 0; c < ch; ++c) std::swap(slot[c], y[c]);
          }
          if (taps) {
            float* t = taps + static_cast<size_t>(lane.tap) * block + static_cast<size_t>(f) * ch;
            for (int c = 0; c < ch; ++c) t[c] = y[c];
          }
        }
      }
    }
    if constexpr (Taps) {
      if (tap_delay_ > 0 && ++tap_pos_ == tap_delay_) tap_pos_ = 0;
    }
    if (!master_.empty()) master_.process(sum);
    if (output_gain_ != 1.f) {
      for (int c = 0; c < ch; ++c) sum[c] *= output_gain_;
    }
    if (!final_.empty()) final_.process(sum);
    for (int c = 0; c < ch; ++c) sum[c] = flush_sample(sum[c]);
    // The first `latency` frames are look-ahead priming, not programme.
    if (meter_on_ && processed_ >= latency_) meter_.push(sum);
    ++processed_;
    float* o = out + static_cast<size_t>(f) * ch;
    for (int c = 0; c < ch; ++c) o[c] = sum[c];
  }
}

int BusGraph::meters(double* out, int capacity) {
  if (!meter_on_ || !out || capacity <= 0) return 0;
  const int lanes = lane_count();
  const int total = MIX_METER_LANE_GR + lanes;
  const int n = std::min(capacity, total);
  for (int i = 0; i < n; ++i) {
    double v = 0.0;
    switch (i) {
      case MIX_METER_MOMENTARY:
        v = meter_.momentary();
        break;
      case MIX_METER_SHORT_TERM:
        v = meter_.short_term();
        break;
      case MIX_METER_INTEGRATED:
        v = meter_.integrated();
        break;
      case MIX_METER_RANGE:
        v = meter_.range();
        break;
      case MIX_METER_TRUE_PEAK:
        v = meter_.true_peak_db();
        break;
      case MIX_METER_SAMPLE_PEAK:
        v = meter_.sample_peak_db();
        break;
      case MIX_METER_MASTER_GR:
        v = master_.peak_reduction_db() + final_.peak_reduction_db();
        break;
      default: {
        const Lane& lane = lanes_[i - MIX_METER_LANE_GR];
        v = lane.chain.peak_reduction_db() + (lane.has_duck ? lane.duck.peak_reduction_db() : 0.0);
        break;
      }
    }
    out[i] = v;
  }
  restart_reduction_peaks();
  return n;
}

void BusGraph::restart_reduction_peaks() {
  // Each stage tracks its own peak reduction as it runs (a compare per
  // frame); the dB conversion happens here, at the meter's read rate.
  master_.restart_peaks();
  final_.restart_peaks();
  for (Lane& lane : lanes_) {
    lane.chain.restart_peaks();
    lane.duck.restart_peak();
  }
}

void BusGraph::reset_meter() {
  if (meter_on_) meter_.reset();
  restart_reduction_peaks();
}

void BusGraph::reset() {
  for (Lane& lane : lanes_) {
    lane.chain.reset();
    std::fill(lane.pdc.begin(), lane.pdc.end(), 0.f);
    lane.pdc_pos = 0;
    std::fill(lane.look.begin(), lane.look.end(), 0.f);
    lane.look_pos = 0;
    lane.duck.reset();
  }
  std::fill(lane_out_.begin(), lane_out_.end(), 0.f);
  for (VoiceDetector& v : voices_) v.reset();
  std::fill(tap_ring_.begin(), tap_ring_.end(), 0.f);
  tap_pos_ = 0;
  master_.reset();
  final_.reset();
  // The meter keeps measuring across a seek (EBU Mode: only an explicit
  // reset restarts it); it skips the graph's priming frames again.
  processed_ = 0;
  auto_pending_ = true;
}

}  // namespace media_engine

// ---------------------------------------------------------------------------
// C API

struct BusGraphHandle {
  media_engine::BusGraph graph;
};

struct LoudnessMeterHandle {
  media_engine::LoudnessMeter meter;
};

namespace {

media_engine::BusLayout make_layout(const double* effects, int effect_count, const int* buses, int bus_count,
                                    int master_first, int master_count, double output_gain_db, int final_first,
                                    int final_count) {
  media_engine::BusLayout l;
  l.effects = effects;
  l.effect_count = effect_count;
  l.buses = buses;
  l.bus_count = bus_count;
  l.master_first = master_first;
  l.master_count = master_count;
  l.output_gain_db = output_gain_db;
  l.final_first = final_first;
  l.final_count = final_count;
  return l;
}

}  // namespace

BusGraphHandle* bus_graph_create(int sample_rate, int channels, const double* effects, int effect_count,
                                 const int* buses, int bus_count, int master_first, int master_count,
                                 double output_gain_db, int final_first, int final_count, int flags) {
  BusGraphHandle* handle = new (std::nothrow) BusGraphHandle();
  if (!handle) return nullptr;
  const media_engine::BusLayout layout = make_layout(effects, effect_count, buses, bus_count, master_first,
                                                     master_count, output_gain_db, final_first, final_count);
  if (handle->graph.build(static_cast<double>(sample_rate), channels, layout, flags) != CS_OK) {
    delete handle;
    return nullptr;
  }
  return handle;
}

int bus_graph_update(BusGraphHandle* graph, const double* effects, int effect_count, const int* buses, int bus_count,
                     int master_first, int master_count, double output_gain_db, int final_first, int final_count) {
  if (!graph) return CS_EINVAL;
  return graph->graph.retune(make_layout(effects, effect_count, buses, bus_count, master_first, master_count,
                                         output_gain_db, final_first, final_count));
}

int bus_graph_latency(const BusGraphHandle* graph) { return graph ? graph->graph.latency() : 0; }

int bus_graph_process(BusGraphHandle* graph, const float* lanes, float* out, int frames) {
  if (!graph || !lanes || !out || frames < 0) return CS_EINVAL;
  graph->graph.process(lanes, out, frames);
  return CS_OK;
}

int bus_graph_tap_count(const BusGraphHandle* graph) { return graph ? graph->graph.tap_count() : 0; }

int bus_graph_process_taps(BusGraphHandle* graph, const float* lanes, float* out, float* taps, int frames) {
  if (!graph || !lanes || !out || frames < 0) return CS_EINVAL;
  if (!taps && graph->graph.tap_count() > 0) return CS_EINVAL;
  graph->graph.process(lanes, out, taps, frames);
  return CS_OK;
}

int bus_graph_meters(BusGraphHandle* graph, double* out, int capacity) {
  if (!graph) return CS_EINVAL;
  return graph->graph.meters(out, capacity);
}

void bus_graph_reset_meter(BusGraphHandle* graph) {
  if (graph) graph->graph.reset_meter();
}

void bus_graph_reset(BusGraphHandle* graph) {
  if (graph) graph->graph.reset();
}

void bus_graph_destroy(BusGraphHandle* graph) { delete graph; }

int bus_graph_set_automation(BusGraphHandle* graph, const double* rows, int row_count, const double* keys,
                             int key_count) {
  if (!graph) return CS_EINVAL;
  return graph->graph.set_automation(rows, row_count, keys, key_count);
}

int bus_graph_set_position(BusGraphHandle* graph, double frame) {
  if (!graph || !std::isfinite(frame)) return CS_EINVAL;
  graph->graph.set_position(frame);
  return CS_OK;
}

LoudnessMeterHandle* loudness_meter_create(int sample_rate, int channels) {
  LoudnessMeterHandle* handle = new (std::nothrow) LoudnessMeterHandle();
  if (!handle) return nullptr;
  if (!handle->meter.init(static_cast<double>(sample_rate), channels)) {
    delete handle;
    return nullptr;
  }
  return handle;
}

int loudness_meter_process(LoudnessMeterHandle* meter, const float* interleaved, int frames) {
  if (!meter || frames < 0 || (frames > 0 && !interleaved)) return CS_EINVAL;
  const int ch = meter->meter.channels();
  for (int f = 0; f < frames; ++f) meter->meter.push(interleaved + static_cast<size_t>(f) * ch);
  return CS_OK;
}

int loudness_meter_read(const LoudnessMeterHandle* meter, double* out, int capacity) {
  if (!meter || !out || capacity < 0) return CS_EINVAL;
  const media_engine::LoudnessMeter& m = meter->meter;
  const double values[] = {m.momentary(), m.short_term(), m.integrated(), m.range(), m.true_peak_db(),
                           m.sample_peak_db()};
  const int n = std::min(capacity, static_cast<int>(sizeof(values) / sizeof(values[0])));
  for (int i = 0; i < n; ++i) out[i] = values[i];
  return n;
}

void loudness_meter_destroy(LoudnessMeterHandle* meter) { delete meter; }
