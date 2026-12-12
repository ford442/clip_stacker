// Packed keyframe curves. TS twin: src/automation/curve.ts (`samplePackedCurve`).

#include "curve.h"

#include "cs_math.h"

#include <algorithm>
#include <cmath>

namespace media_engine {

namespace {

constexpr int S = MIX_KEY_STRIDE;

// `easeByKind` in curve.ts: the legacy `applyEasing`. Compared as doubles: an
// unknown (even NaN) code falls through to bezier, with no float -> int conversion.
double apply_easing(double u, const double* key) {
  const double clamped = std::max(0.0, std::min(1.0, u));
  const double easing = key[MIX_KEY_EASING];
  if (easing == MIX_EASING_LINEAR) return clamped;
  if (easing == MIX_EASING_BELL_SMOOTH) return std::sin(clamped * cs::kPi);
  if (easing == MIX_EASING_BELL_SHARP) {
    const double fold = clamped < 0.5 ? 2 * clamped : 2 * (1 - clamped);
    return fold == 0.0 ? 0.0 : std::pow(2.0, 10 * fold - 10);
  }
  return cubic_bezier(clamped, key[MIX_KEY_X1], key[MIX_KEY_Y1], key[MIX_KEY_X2], key[MIX_KEY_Y2]);
}

/** First segment `a` with keys[a].t < t <= keys[a + 1].t; `t` inside (key 0, last key]. */
int find_segment(const double* keys, int count, double t) {
  int lo = 1;
  int hi = count - 1;
  while (lo < hi) {
    const int mid = (lo + hi) / 2;
    if (keys[mid * S + MIX_KEY_TIME] < t) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo - 1;
}

double sample_segment(const double* keys, int a, double t) {
  const double ta = keys[a * S + MIX_KEY_TIME];
  const double tb = keys[(a + 1) * S + MIX_KEY_TIME];
  return curve_segment_value(keys, a, (t - ta) / (tb - ta));
}

}  // namespace

// Same Newton solve (and operation order) as `cubicBezier` in curve.ts.
double cubic_bezier(double u, double x1, double y1, double x2, double y2) {
  const double target_x = std::max(0.0, std::min(1.0, u));
  if (target_x <= 0.0) return 0.0;
  if (target_x >= 1.0) return 1.0;

  double t = target_x;
  for (int i = 0; i < 8; ++i) {
    const double x = 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t - target_x;
    const double dx = 3 * (1 - t) * (1 - t) * x1 + 6 * (1 - t) * t * (x2 - x1) + 3 * t * t * (1 - x2);
    if (std::fabs(dx) < 1e-6) break;
    t -= x / dx;
    t = std::max(0.0, std::min(1.0, t));
  }
  return 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
}

double solve_bezier_param(double u, double x1, double x2) {
  if (u <= 0.0) return 0.0;
  if (u >= 1.0) return 1.0;
  const double cx = 3 * x1;
  const double bx = 3 * (x2 - x1) - cx;
  const double ax = 1 - cx - bx;
  double lo = 0.0;
  double hi = 1.0;
  double s = u;
  for (int i = 0; i < kCurveSolveSteps; ++i) {
    const double x = ((ax * s + bx) * s + cx) * s - u;
    if (std::fabs(x) <= 1e-13) break;
    if (x > 0) {
      hi = s;
    } else {
      lo = s;
    }
    const double dx = (3 * ax * s + 2 * bx) * s + cx;
    double next = dx > 1e-9 ? s - x / dx : -1.0;
    if (!(next >= lo && next <= hi)) next = 0.5 * (lo + hi);
    s = next;
  }
  return s;
}

double curve_segment_value(const double* keys, int a, double u) {
  const double* ka = keys + a * S;
  const double va = ka[MIX_KEY_VALUE];
  const double vb = ka[S + MIX_KEY_VALUE];
  const double kind = ka[MIX_KEY_EASING];
  if (kind == MIX_EASING_LINEAR) return va + (vb - va) * std::max(0.0, std::min(1.0, u));
  if (kind == MIX_EASING_HOLD) return u < 1 ? va : vb;
  if (kind == MIX_EASING_VALUE_BEZIER) {
    const double s = solve_bezier_param(std::max(0.0, std::min(1.0, u)), ka[MIX_KEY_X1], ka[MIX_KEY_X2]);
    const double p1 = va + ka[MIX_KEY_Y1];
    const double p2 = vb + ka[MIX_KEY_Y2];
    const double r = 1 - s;
    return r * r * r * va + 3 * r * r * s * p1 + 3 * r * s * s * p2 + s * s * s * vb;
  }
  return va + (vb - va) * apply_easing(u, ka);
}

double curve_sample(const double* keys, int count, double t) {
  if (count == 1 || t <= keys[MIX_KEY_TIME]) return keys[MIX_KEY_VALUE];
  const int last = count - 1;
  if (!(t <= keys[last * S + MIX_KEY_TIME])) return curve_segment_value(keys, last - 1, 1.0);
  return sample_segment(keys, find_segment(keys, count, t), t);
}

double Curve::sample(double t) {
  if (count_ == 1 || t <= key_time(0)) return keys_[MIX_KEY_VALUE];
  const int last = count_ - 1;
  if (!(t <= key_time(last))) return curve_segment_value(keys_, last - 1, 1.0);
  if (t <= key_time(seg_)) {
    seg_ = find_segment(keys_, count_, t);
  } else {
    while (t > key_time(seg_ + 1)) ++seg_;
  }
  return sample_segment(keys_, seg_, t);
}

}  // namespace media_engine
