// Host tests for curve v2 (`curve.h`) and bus FX automation
// (`bus_graph_set_automation` / `bus_graph_set_position` /
// `mix_bus_session_set_automation`): segment kinds, the cursor against the
// stateless sample, chunk invariance, preview / export parity, seeking, the
// API's refusals and click-free parameter moves.
//
//   bus_automation_tests --list

#include "audio_mix.h"
#include "bus.h"
#include "curve.h"
#include "host_test.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

namespace {

constexpr int kRate = 48000;
constexpr double kPi = 3.14159265358979323846;

using Fx = std::vector<double>;

Fx fx(int kind, std::initializer_list<std::pair<int, double>> fields) {
  Fx r(MIX_FX_STRIDE, 0.0);
  r[MIX_FX_KIND] = kind;
  r[MIX_FX_ENABLED] = 1;
  for (const auto& f : fields) r[f.first] = f.second;
  return r;
}

Fx peaking(double freq, double gain_db, double q) {
  return fx(MIX_FX_PEAKING, {{MIX_FX_FREQ, freq}, {MIX_FX_GAIN_DB, gain_db}, {MIX_FX_Q, q}});
}

/** Packed key `[time, value, kind, x1, y1, x2, y2]`. */
struct Key {
  double t;
  double v;
  int kind = MIX_EASING_LINEAR;
  double x1 = 0;
  double y1 = 0;
  double x2 = 1;
  double y2 = 1;
};

std::vector<double> pack(std::initializer_list<Key> keys) {
  std::vector<double> out;
  for (const Key& k : keys) out.insert(out.end(), {k.t, k.v, static_cast<double>(k.kind), k.x1, k.y1, k.x2, k.y2});
  return out;
}

/** One `MIX_AUTO_*` row. */
std::vector<double> auto_row(int row, int field, int first, int count, double min, double max) {
  return {static_cast<double>(row), static_cast<double>(field), static_cast<double>(first),
          static_cast<double>(count), min, max};
}

/** Graph layout: lane chains (lane 1 may duck under lane 0), master, final. */
struct Layout {
  std::vector<std::vector<Fx>> lanes;
  std::vector<Fx> master;
  std::vector<Fx> final_stage;

  void pack(std::vector<double>* effects, std::vector<int>* buses, int* master_first, int* final_first) const {
    effects->clear();
    buses->clear();
    auto append = [&](const std::vector<Fx>& rows) {
      const int first = static_cast<int>(effects->size() / MIX_FX_STRIDE);
      for (const Fx& r : rows) effects->insert(effects->end(), r.begin(), r.end());
      return first;
    };
    for (const auto& lane : lanes) {
      const int first = append(lane);
      buses->insert(buses->end(), {first, static_cast<int>(lane.size()), 0});
    }
    *master_first = append(master);
    *final_first = append(final_stage);
    if (effects->empty()) effects->push_back(0.0);
  }
};

/**
 * Rows: 0 lane-0 EQ, 1 lane-0 compressor, 2 lane-1 EQ, 3 lane-1 duck,
 * 4 master EQ, 5 master compressor, 6 final limiter.
 */
Layout automation_layout() {
  Layout l;
  l.lanes = {
      {peaking(1000, -4, 1.0), fx(MIX_FX_COMPRESSOR, {{MIX_FX_THRESHOLD_DB, -24},
                                                      {MIX_FX_RATIO, 3},
                                                      {MIX_FX_KNEE_DB, 6},
                                                      {MIX_FX_ATTACK, 0.005},
                                                      {MIX_FX_RELEASE, 0.12}})},
      {peaking(600, 2, 0.8), fx(MIX_FX_DUCKER, {{MIX_FX_KEY, 0},
                                                {MIX_FX_RANGE_DB, 9},
                                                {MIX_FX_THRESHOLD_DB, -38},
                                                {MIX_FX_ATTACK, 0.04},
                                                {MIX_FX_HOLD, 0.15},
                                                {MIX_FX_RELEASE, 0.4}})},
  };
  l.master = {peaking(3000, 1.5, 0.8), fx(MIX_FX_COMPRESSOR, {{MIX_FX_THRESHOLD_DB, -18},
                                                              {MIX_FX_RATIO, 2},
                                                              {MIX_FX_KNEE_DB, 6},
                                                              {MIX_FX_ATTACK, 0.01},
                                                              {MIX_FX_RELEASE, 0.2}})};
  l.final_stage = {fx(MIX_FX_LIMITER, {{MIX_FX_THRESHOLD_DB, -1}, {MIX_FX_ATTACK, 0.005}, {MIX_FX_RELEASE, 0.1}})};
  return l;
}

/** Curves over every row of `automation_layout`, all four segment shapes. */
struct Automation {
  std::vector<double> rows;
  std::vector<double> keys;
  int row_count() const { return static_cast<int>(rows.size() / MIX_AUTO_STRIDE); }
  int key_count() const { return static_cast<int>(keys.size() / MIX_KEY_STRIDE); }
  void add(int row, int field, std::initializer_list<Key> curve, double min, double max) {
    const auto r = auto_row(row, field, key_count(), static_cast<int>(curve.size()), min, max);
    rows.insert(rows.end(), r.begin(), r.end());
    const auto k = pack(curve);
    keys.insert(keys.end(), k.begin(), k.end());
  }
};

Automation everything_automated() {
  Automation a;
  // Lane EQ gain: a value-space bezier sweep with overshoot (clamped).
  a.add(0, MIX_FX_GAIN_DB,
        {{0.0, -12, MIX_EASING_VALUE_BEZIER, 0.3, 30, 0.7, -2}, {1.5, 12, MIX_EASING_HOLD}, {2.5, 0}}, -24, 24);
  // Lane compressor threshold: hold steps.
  a.add(1, MIX_FX_THRESHOLD_DB, {{0.2, -30, MIX_EASING_HOLD}, {1.1, -12, MIX_EASING_HOLD}, {2.0, -20}}, -60, 0);
  // Duck depth and EQ frequency on lane 1.
  a.add(3, MIX_FX_RANGE_DB, {{0.0, 3}, {2.8, 18}}, 0, 40);
  a.add(2, MIX_FX_FREQ, {{0.0, 200, MIX_EASING_BELL_SMOOTH}, {1.4, 4000}}, 20, 20000);
  // Master compressor threshold (legacy CSS easing) and final limiter ceiling.
  a.add(5, MIX_FX_THRESHOLD_DB, {{0.5, -24, MIX_EASING_BEZIER, 0.42, 0, 0.58, 1}, {2.0, -10}}, -60, 0);
  a.add(6, MIX_FX_THRESHOLD_DB, {{0.0, -0.5}, {3.0, -6}}, -60, 0);
  return a;
}

struct Graph {
  BusGraphHandle* handle = nullptr;
  int lanes = 0;
  explicit Graph(const Layout& l) {
    std::vector<double> effects;
    std::vector<int> buses;
    int master_first = 0;
    int final_first = 0;
    l.pack(&effects, &buses, &master_first, &final_first);
    lanes = static_cast<int>(l.lanes.size());
    handle = bus_graph_create(kRate, 2, effects.data(), static_cast<int>(effects.size() / MIX_FX_STRIDE),
                              buses.data(), lanes, master_first, static_cast<int>(l.master.size()), 0.0, final_first,
                              static_cast<int>(l.final_stage.size()), 0);
    CHECK(handle != nullptr);
  }
  ~Graph() { bus_graph_destroy(handle); }
  Graph(const Graph&) = delete;
  Graph& operator=(const Graph&) = delete;

  int automate(const Automation& a) {
    return bus_graph_set_automation(handle, a.rows.data(), a.row_count(), a.keys.data(), a.key_count());
  }
  int update(const Layout& l) {
    std::vector<double> effects;
    std::vector<int> buses;
    int master_first = 0;
    int final_first = 0;
    l.pack(&effects, &buses, &master_first, &final_first);
    return bus_graph_update(handle, effects.data(), static_cast<int>(effects.size() / MIX_FX_STRIDE), buses.data(),
                            lanes, master_first, static_cast<int>(l.master.size()), 0.0, final_first,
                            static_cast<int>(l.final_stage.size()));
  }
};

/** Lane signals in blocks of `block` frames from `begin` (the direct input is silent). */
std::vector<float> run_graph(Graph& g, const std::vector<std::vector<float>>& inputs, int block, int begin = 0,
                             int end = -1) {
  const int frames = end < 0 ? static_cast<int>(inputs[0].size() / 2) : end;
  std::vector<float> out(static_cast<size_t>(frames - begin) * 2);
  for (int at = begin; at < frames; at += block) {
    const int n = std::min(block, frames - at);
    std::vector<float> lanes(static_cast<size_t>(g.lanes + 1) * n * 2, 0.f);
    for (int l = 0; l < g.lanes; ++l) {
      std::copy_n(inputs[l].begin() + static_cast<size_t>(at) * 2, static_cast<size_t>(n) * 2,
                  lanes.begin() + static_cast<size_t>(l) * n * 2);
    }
    CHECK(bus_graph_process(g.handle, lanes.data(), out.data() + static_cast<size_t>(at - begin) * 2, n) == 0);
  }
  return out;
}

uint32_t g_seed = 1;
float noise() {
  g_seed = g_seed * 1664525u + 1013904223u;
  return static_cast<float>(g_seed >> 8) / 8388608.f - 1.f;
}

/** Tones and noise with pauses (so the duck and the compressors move). */
std::vector<std::vector<float>> lane_inputs(double seconds) {
  const int frames = static_cast<int>(seconds * kRate);
  std::vector<std::vector<float>> lanes(2, std::vector<float>(static_cast<size_t>(frames) * 2));
  g_seed = 7;
  for (int i = 0; i < frames; ++i) {
    const double t = static_cast<double>(i) / kRate;
    const double talk = std::fmod(t, 1.3) < 0.8 ? 0.5 : 0.002;
    const float a = static_cast<float>(talk * (std::sin(2 * kPi * 700 * t) + 0.3 * noise()));
    const float b = static_cast<float>(0.4 * std::sin(2 * kPi * 330 * t) + 0.1 * noise());
    lanes[0][2 * i] = a;
    lanes[0][2 * i + 1] = a * 0.9f;
    lanes[1][2 * i] = b;
    lanes[1][2 * i + 1] = b;
  }
  return lanes;
}

std::vector<float> sine_lane(double seconds, double freq, double amplitude) {
  const int frames = static_cast<int>(seconds * kRate);
  std::vector<float> x(static_cast<size_t>(frames) * 2);
  for (int i = 0; i < frames; ++i) {
    x[2 * i] = x[2 * i + 1] = static_cast<float>(amplitude * std::sin(2 * kPi * freq * i / kRate));
  }
  return x;
}

/** RMS (left channel) of frames [from, to). */
double rms(const std::vector<float>& x, int from, int to) {
  double sum = 0;
  for (int i = from; i < to; ++i) sum += static_cast<double>(x[2 * i]) * x[2 * i];
  return std::sqrt(sum / (to - from));
}

double db(double ratio) { return 20.0 * std::log10(ratio); }

bool same(const std::vector<float>& a, const std::vector<float>& b) {
  return a.size() == b.size() && std::memcmp(a.data(), b.data(), a.size() * sizeof(float)) == 0;
}

}  // namespace

// ---------------------------------------------------------------------------
// Curves

TEST_CASE(curve_segment_kinds_sample_like_the_ts_reference) {
  using media_engine::curve_sample;
  const auto hold = pack({{0, 1, MIX_EASING_HOLD}, {1, 3}});
  CHECK(curve_sample(hold.data(), 2, -5) == 1);
  CHECK(curve_sample(hold.data(), 2, 0.999) == 1);
  CHECK(curve_sample(hold.data(), 2, 1) == 3);
  CHECK(curve_sample(hold.data(), 2, 9) == 3);
  const auto linear = pack({{0, 0}, {2, 4}});
  CHECK(curve_sample(linear.data(), 2, 0.5) == 1);
  // Value bezier, default time handles (1/3, 2/3) and an overshooting out
  // handle: x(s) = s, so the value is the Bernstein sum at s = 0.5.
  const auto bez = pack({{0, 0, MIX_EASING_VALUE_BEZIER, 1.0 / 3, 2, 2.0 / 3, 0}, {1, 1}});
  CHECK_NEAR(curve_sample(bez.data(), 2, 0.5), 1.25, 1e-12);
  CHECK(curve_sample(bez.data(), 2, 0) == 0);
  CHECK(curve_sample(bez.data(), 2, 1) == 1);
  // NaN reads the last segment at its end, like `sampleKeyframes`.
  CHECK(curve_sample(linear.data(), 2, std::nan("")) == 4);
  CHECK(curve_sample(linear.data(), 1, 7) == 0);
}

TEST_CASE(curve_cursor_matches_the_stateless_sample) {
  g_seed = 99;
  for (int trial = 0; trial < 50; ++trial) {
    std::vector<double> keys;
    double t = 0;
    const int count = 1 + static_cast<int>((noise() + 1) * 12);
    for (int k = 0; k < count; ++k) {
      t += (noise() + 1) * 0.5;  // ties allowed
      const int kind = static_cast<int>((noise() + 1) * 3) % 6;
      keys.insert(keys.end(), {t, noise() * 10, static_cast<double>(kind), (noise() + 1) / 2, noise() * 4,
                               (noise() + 1) / 2, noise() * 4});
    }
    media_engine::Curve curve(keys.data(), count);
    double at = -1;
    for (int i = 0; i < 2000; ++i) {
      // Mostly forward runs, with jumps back (seeks).
      at = noise() > 0.95 ? (noise() + 1) * t * 0.5 : at + (noise() + 1) * 0.01;
      const double ref = media_engine::curve_sample(keys.data(), count, at);
      const double got = curve.sample(at);
      CHECK(std::memcmp(&ref, &got, sizeof(double)) == 0);
    }
  }
}

TEST_CASE(automation_curve_sample_api) {
  const auto keys = pack({{0, 0, MIX_EASING_HOLD}, {1, 2}, {3, 6}});
  const double times[] = {-1, 0.5, 1, 2, 3, 4};
  double out[6] = {};
  CHECK(automation_curve_sample(keys.data(), 3, times, 6, out) == CS_OK);
  const double want[] = {0, 0, 2, 4, 6, 6};
  for (int i = 0; i < 6; ++i) CHECK(out[i] == want[i]);
  CHECK(automation_curve_sample(keys.data(), 0, times, 6, out) == CS_EINVAL);
  CHECK(automation_curve_sample(nullptr, 3, times, 6, out) == CS_EINVAL);
  CHECK(automation_curve_sample(keys.data(), 3, nullptr, 6, out) == CS_EINVAL);
  CHECK(automation_curve_sample(keys.data(), 3, times, -1, out) == CS_EINVAL);
  CHECK(automation_curve_sample(keys.data(), 3, nullptr, 0, nullptr) == CS_OK);
}

// ---------------------------------------------------------------------------
// Bus automation

TEST_CASE(constant_curve_at_the_layout_value_changes_nothing) {
  const auto inputs = lane_inputs(1.0);
  Graph plain(automation_layout());
  const auto ref = run_graph(plain, inputs, 128);
  Graph flat(automation_layout());
  Automation a;
  a.add(0, MIX_FX_GAIN_DB, {{0, -4}}, -24, 24);
  a.add(5, MIX_FX_THRESHOLD_DB, {{0, -18}, {5, -18}}, -60, 0);
  CHECK(flat.automate(a) == CS_OK);
  CHECK(same(ref, run_graph(flat, inputs, 128)));
}

TEST_CASE(automated_graph_output_does_not_depend_on_blocking) {
  const auto inputs = lane_inputs(3.0);
  Graph whole(automation_layout());
  CHECK(whole.automate(everything_automated()) == CS_OK);
  const auto ref = run_graph(whole, inputs, static_cast<int>(inputs[0].size() / 2));
  Graph plain(automation_layout());
  CHECK(!same(ref, run_graph(plain, inputs, 4096)));  // the curves do something
  for (int block : {128, 1000, 4097}) {
    Graph g(automation_layout());
    CHECK(g.automate(everything_automated()) == CS_OK);
    CHECK(same(ref, run_graph(g, inputs, block)));
  }
}

TEST_CASE(automated_session_matches_the_worklet_graph_bit_for_bit) {
  // Export (a session mixing clip PCM in chunks, its graph run `latency`
  // frames ahead) against preview (the standalone graph in 128-frame quanta).
  const auto inputs = lane_inputs(2.0);
  const int frames = static_cast<int>(inputs[0].size() / 2);
  const Layout layout = automation_layout();
  const Automation automation = everything_automated();
  std::vector<double> effects;
  std::vector<int> buses;
  int master_first = 0;
  int final_first = 0;
  layout.pack(&effects, &buses, &master_first, &final_first);
  MixFxSession* s = mix_bus_session_create(kRate, 2, 2, effects.data(), static_cast<int>(effects.size() / MIX_FX_STRIDE),
                                           buses.data(), 2, master_first, 2, 0.0, final_first, 1, 0);
  CHECK(s != nullptr);
  if (!s) return;
  CHECK(mix_bus_session_set_automation(s, automation.rows.data(), automation.row_count(), automation.keys.data(),
                                       automation.key_count()) == CS_OK);
  std::vector<float> pcm;
  std::vector<int> meta;
  std::vector<double> rows;
  for (int e = 0; e < 2; ++e) {
    meta.insert(meta.end(), {static_cast<int>(pcm.size()), frames, 2, kRate, 0, frames});
    for (int c = 0; c < 2; ++c) {
      for (int i = 0; i < frames; ++i) pcm.push_back(inputs[e][2 * i + c]);
    }
    rows.insert(rows.end(), {static_cast<double>(e), 0.0, static_cast<double>(frames) / kRate, 0.0, 1.0, 0.0, 0.0, 1.0,
                             0.0, 0.0, 0.0, 0.0, 0.0, 0.0, static_cast<double>(e), static_cast<double>(e)});
  }
  std::vector<float> exported(static_cast<size_t>(frames) * 2);
  for (int begin = 0; begin < frames; begin += 4096) {
    const int n = std::min(4096, frames - begin);
    CHECK(mix_fx_session_range(s, exported.data() + static_cast<size_t>(begin) * 2, n, begin, pcm.data(),
                               static_cast<int>(pcm.size()), meta.data(), 2, rows.data(), 2, nullptr, 0,
                               MIX_FLAG_EFFECTS) == 0);
  }
  mix_fx_session_destroy(s);

  Graph g(layout);
  CHECK(g.automate(automation) == CS_OK);
  const int latency = bus_graph_latency(g.handle);
  auto padded = inputs;
  for (auto& lane : padded) lane.resize(lane.size() + static_cast<size_t>(latency) * 2, 0.f);
  const auto preview = run_graph(g, padded, 128);
  CHECK(std::memcmp(exported.data(), preview.data() + static_cast<size_t>(latency) * 2,
                    exported.size() * sizeof(float)) == 0);
}

TEST_CASE(set_position_moves_the_automation_clock) {
  Layout l;
  l.lanes = {{peaking(1000, 0, 1.0)}};
  // 0 dB until 1 s, then a -24 dB notch on the tone.
  Automation a;
  a.add(0, MIX_FX_GAIN_DB, {{0, 0, MIX_EASING_HOLD}, {1, -24}}, -24, 24);
  const auto tone = sine_lane(3.0, 1000, 0.25);
  const int quarter = kRate / 4;

  Graph from_start(l);
  CHECK(from_start.automate(a) == CS_OK);
  const auto early = run_graph(from_start, {tone}, 128, 0, quarter);
  CHECK_NEAR(db(rms(early, quarter / 2, quarter) / (0.25 / std::sqrt(2.0))), 0.0, 0.1);

  // Same audio, but the graph is told it starts at 1.5 s: the notch is in.
  Graph seeked(l);
  CHECK(seeked.automate(a) == CS_OK);
  CHECK(bus_graph_set_position(seeked.handle, 1.5 * kRate) == CS_OK);
  const auto late = run_graph(seeked, {tone}, 128, 0, quarter);
  CHECK_NEAR(db(rms(late, quarter / 2, quarter) / (0.25 / std::sqrt(2.0))), -24.0, 0.2);

  // Seeking back (reset + position) replays the fresh graph bit for bit.
  Graph replay(l);
  CHECK(replay.automate(a) == CS_OK);
  const auto first = run_graph(replay, {tone}, 128, 0, 2 * kRate);
  bus_graph_reset(replay.handle);
  CHECK(bus_graph_set_position(replay.handle, 0) == CS_OK);
  CHECK(same(first, run_graph(replay, {tone}, 128, 0, 2 * kRate)));
  CHECK(bus_graph_set_position(replay.handle, std::nan("")) == CS_EINVAL);
  CHECK(bus_graph_set_position(nullptr, 0) == CS_EINVAL);
}

TEST_CASE(automation_refuses_malformed_rows_and_keeps_the_old_curves) {
  const auto inputs = lane_inputs(0.5);
  Graph good(automation_layout());
  CHECK(good.automate(everything_automated()) == CS_OK);
  const auto ref = run_graph(good, inputs, 128);

  Graph g(automation_layout());
  CHECK(g.automate(everything_automated()) == CS_OK);
  auto refused = [&](Automation a) { return g.automate(a) == CS_EINVAL; };
  const auto keys = pack({{0, 1}, {1, 2}});
  auto one = [&](std::vector<double> row, std::vector<double> k) {
    Automation a;
    a.rows = std::move(row);
    a.keys = std::move(k);
    return a;
  };
  CHECK(refused(one(auto_row(7, MIX_FX_GAIN_DB, 0, 2, -24, 24), keys)));    // no such row
  CHECK(refused(one(auto_row(-1, MIX_FX_GAIN_DB, 0, 2, -24, 24), keys)));   // negative row
  CHECK(refused(one(auto_row(0, MIX_FX_KIND, 0, 2, 0, 10), keys)));         // structure field
  CHECK(refused(one(auto_row(0, MIX_FX_ENABLED, 0, 2, 0, 1), keys)));       // structure field
  CHECK(refused(one(auto_row(3, MIX_FX_KEY, 0, 2, 0, 1), keys)));           // the duck's key lane
  CHECK(refused(one(auto_row(6, MIX_FX_ATTACK, 0, 2, 0, 0.02), keys)));     // limiter look-ahead = latency
  CHECK(refused(one(auto_row(0, MIX_FX_GAIN_DB, 1, 2, -24, 24), keys)));    // keys past the blob
  CHECK(refused(one(auto_row(0, MIX_FX_GAIN_DB, 0, 0, -24, 24), keys)));    // no keys
  CHECK(refused(one(auto_row(0, MIX_FX_GAIN_DB, 0, 2, 24, -24), keys)));    // min > max
  CHECK(refused(one(auto_row(0, MIX_FX_GAIN_DB, 0, 2, -24, NAN), keys)));   // NaN bound
  CHECK(refused(one({0.5, MIX_FX_GAIN_DB, 0, 2, -24, 24}, keys)));        // fractional row
  CHECK(refused(one(auto_row(0, MIX_FX_GAIN_DB, 0, 2, -24, 24), pack({{1, 1}, {0, 2}}))));   // unsorted
  CHECK(refused(one(auto_row(0, MIX_FX_GAIN_DB, 0, 2, -24, 24), pack({{0, NAN}, {1, 2}}))));  // NaN value
  CHECK(bus_graph_set_automation(g.handle, nullptr, 1, keys.data(), 2) == CS_EINVAL);
  CHECK(bus_graph_set_automation(g.handle, nullptr, MIX_AUTO_MAX_ROWS + 1, keys.data(), 2) == CS_EINVAL);
  CHECK(bus_graph_set_automation(nullptr, nullptr, 0, nullptr, 0) == CS_EINVAL);
  // Every refusal left the first curves in place.
  CHECK(same(ref, run_graph(g, inputs, 128)));

  // Clearing before any audio puts the layout's values back exactly.
  Graph plain(automation_layout());
  const auto dry = run_graph(plain, inputs, 128);
  Graph cleared(automation_layout());
  CHECK(cleared.automate(everything_automated()) == CS_OK);
  run_graph(cleared, inputs, 128, 0, 1000);
  CHECK(bus_graph_set_automation(cleared.handle, nullptr, 0, nullptr, 0) == CS_OK);
  bus_graph_reset(cleared.handle);
  CHECK(same(dry, run_graph(cleared, inputs, 128)));

  // A curve on a disabled row is accepted and drives nothing.
  Layout off = automation_layout();
  off.lanes[0][0][MIX_FX_ENABLED] = 0;
  Graph disabled(off);
  const auto quiet = run_graph(disabled, inputs, 128);
  Graph disabled_automated(off);
  CHECK(disabled_automated.automate(one(auto_row(0, MIX_FX_GAIN_DB, 0, 2, -24, 24), keys)) == CS_OK);
  CHECK(same(quiet, run_graph(disabled_automated, inputs, 128)));
}

TEST_CASE(a_retune_keeps_the_automated_values) {
  // EQ-only graph: a biquad retune with the same row is exactly a no-op, so
  // the run with a mid-programme update (new layout gain on the automated
  // band) must equal the one without it bit for bit.
  Layout l;
  l.lanes = {{peaking(1000, 0, 1.0), peaking(4000, 3, 0.7)}};
  Automation a;
  a.add(0, MIX_FX_GAIN_DB, {{0, -12}, {1, 6}}, -24, 24);
  const auto tone = sine_lane(1.0, 1000, 0.25);
  Graph steady(l);
  CHECK(steady.automate(a) == CS_OK);
  const auto ref = run_graph(steady, {tone}, 128);
  Graph retuned(l);
  CHECK(retuned.automate(a) == CS_OK);
  auto out = run_graph(retuned, {tone}, 128, 0, kRate / 2);
  Layout moved = l;
  moved.lanes[0][0][MIX_FX_GAIN_DB] = 9;  // the automated field: ignored while its curve runs
  CHECK(retuned.update(moved) == CS_OK);
  const auto rest = run_graph(retuned, {tone}, 128, kRate / 2, kRate);
  out.insert(out.end(), rest.begin(), rest.end());
  CHECK(same(ref, out));
}

TEST_CASE(an_eq_gain_sweep_is_click_free) {
  // -12 dB -> +12 dB over one second on the band's own frequency: retuned
  // every kControlFrames, the output's sample-to-sample step never exceeds
  // what a static +12 dB tone takes (plus 2 %).
  Layout l;
  l.lanes = {{peaking(1000, 0, 1.0)}};
  Automation a;
  a.add(0, MIX_FX_GAIN_DB, {{0.1, -12}, {1.1, 12}}, -24, 24);
  const double amplitude = 0.2;
  const auto tone = sine_lane(1.3, 1000, amplitude);
  Graph g(l);
  CHECK(g.automate(a) == CS_OK);
  const auto y = run_graph(g, {tone}, 128);
  double worst = 0;
  for (size_t i = 2; i < y.size(); i += 2) worst = std::max(worst, std::fabs(static_cast<double>(y[i]) - y[i - 2]));
  const double static_step = 2 * std::sin(kPi * 1000 / kRate) * amplitude * std::pow(10.0, 12.0 / 20);
  CHECK_LE(worst, static_step * 1.02);
  const double unity = amplitude / std::sqrt(2.0);
  CHECK_NEAR(db(rms(y, kRate / 20, kRate / 10) / unity), -12.0, 0.3);
  CHECK_NEAR(db(rms(y, kRate * 12 / 10, kRate * 13 / 10) / unity), 12.0, 0.3);
}
