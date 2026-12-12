#pragma once

// Packed keyframe curves (`MIX_KEY_*` rows): the C++ side of the curve model
// in src/automation/curve.ts. `samplePackedCurve` there is the reference;
// every function here mirrors it operation for operation (the build has no
// FMA contraction), so TS and C++ agree to the last bit wherever the maths
// does not go through a libm transcendental (bell curves use sin / pow).

#include "audio_mix.h"

namespace media_engine {

/** Bracketed Newton steps of the v2 bezier solve (`BEZIER_SOLVE_STEPS` in curve.ts). */
constexpr int kCurveSolveSteps = 24;

/** CSS cubic-bezier easing of segment progress `u` (`cubicBezier` in curve.ts). */
double cubic_bezier(double u, double x1, double y1, double x2, double y2);

/** Bezier parameter s with x(s) = u for x handles in [0, 1] (`solveBezierParam`). */
double solve_bezier_param(double u, double x1, double x2);

/** Value of segment `a` -> `a + 1` of packed `keys` at progress `u` (`segmentValue`). */
double curve_segment_value(const double* keys, int a, double u);

/** Stateless sample of `count` (>= 1) sorted packed keys at `t` (`samplePackedCurve`). */
double curve_sample(const double* keys, int count, double t);

/**
 * A packed curve with a segment cursor. `sample` accepts any `t`: moving
 * forward walks the cursor (a playback run costs O(1) per sample), and a
 * jump back (a seek) binary-searches. Samples equal `curve_sample`'s.
 */
class Curve {
 public:
  Curve() = default;
  Curve(const double* keys, int count) : keys_(keys), count_(count) {}

  bool empty() const { return count_ == 0; }
  double sample(double t);

 private:
  double key_time(int i) const { return keys_[i * MIX_KEY_STRIDE + MIX_KEY_TIME]; }

  const double* keys_ = nullptr;
  int count_ = 0;
  int seg_ = 0;
};

}  // namespace media_engine
