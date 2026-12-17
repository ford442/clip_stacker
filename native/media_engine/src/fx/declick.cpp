// LPC de-clicker (restoration.h): Burg AR fit per block, a two-sided
// prediction-error detector, and least-squares AR interpolation (Janssen /
// Vaseghi) of each detected gap.

#include "restoration.h"

#include "audio_mix.h"
#include "cs_alloc.h"

#include <algorithm>
#include <cmath>

namespace media_engine {

namespace {

constexpr int kP = DeClick::kOrder;
/** Detections closer than this many samples join one gap. */
constexpr int kMergeGap = 8;
/** Samples added either side of a detection: a click's edges ring too. */
constexpr int kDilate = 2;

bool resize(std::vector<double>& v, size_t n) {
  if (!cs::try_reserve(v, n)) return false;
  v.assign(n, 0.0);
  return true;
}

/** Solve the SPD system `a` (n x n, row-major; overwritten) x = b in place. False when not positive definite. */
bool cholesky_solve(double* a, double* b, int n) {
  for (int j = 0; j < n; ++j) {
    double d = a[j * n + j];
    for (int k = 0; k < j; ++k) d -= a[j * n + k] * a[j * n + k];
    if (!(d > 0.0)) return false;
    d = std::sqrt(d);
    a[j * n + j] = d;
    for (int i = j + 1; i < n; ++i) {
      double s = a[i * n + j];
      for (int k = 0; k < j; ++k) s -= a[i * n + k] * a[j * n + k];
      a[i * n + j] = s / d;
    }
  }
  for (int i = 0; i < n; ++i) {
    double s = b[i];
    for (int k = 0; k < i; ++k) s -= a[i * n + k] * b[k];
    b[i] = s / a[i * n + i];
  }
  for (int i = n - 1; i >= 0; --i) {
    double s = b[i];
    for (int k = i + 1; k < n; ++k) s -= a[k * n + i] * b[k];
    b[i] = s / a[i * n + i];
  }
  return true;
}

}  // namespace

bool DeClick::design(const double* row, double sample_rate, int channels) {
  if (row[MIX_FX_KIND] != MIX_FX_DECLICK) return false;
  if (!(sample_rate > 0) || !std::isfinite(sample_rate)) return false;
  channels_ = channels == 1 ? 1 : 2;
  threshold_ = db_to_gain(clamp_finite(row[MIX_FX_THRESHOLD_DB], 6.0, 40.0, 18.0));
  const double longest = clamp_finite(row[MIX_FX_HOLD], 0.0001, 0.004, 0.002);
  max_gap_ = static_cast<int>(std::max(1.0, std::min<double>(kMaxGap, std::round(longest * sample_rate))));
  for (int c = 0; c < 2; ++c) {
    if (!resize(window_[c], kWindow) || !cs::try_reserve(out_[c], kBlock)) return false;
    out_[c].assign(kBlock, 0.f);
  }
  if (!resize(a_, 2 * (kP + 1)) || !resize(f_, kWindow) || !resize(b_, kWindow) || !resize(err_, kWindow) ||
      !resize(two_sided_, kWindow) || !resize(magnitudes_, kWindow) || !resize(lhs_, kMaxGap * kMaxGap) ||
      !resize(rhs_, kMaxGap) || !cs::try_reserve(mask_, kWindow)) {
    return false;
  }
  mask_.assign(kWindow, 0);
  reset();
  return true;
}

void DeClick::reset() {
  for (int c = 0; c < 2; ++c) {
    std::fill(window_[c].begin(), window_[c].end(), 0.0);
    std::fill(out_[c].begin(), out_[c].end(), 0.f);
  }
  fill_ = kContext;
  out_pos_ = kBlock;
  repaired_ = 0;
}

void DeClick::process(float* frame) {
  for (int c = 0; c < channels_; ++c) window_[c][static_cast<size_t>(fill_)] = restoration_input(frame[c]);
  if (++fill_ == kWindow) {
    run_block();
    // The block's last kContext frames (repaired) become the next history;
    // the look-ahead becomes the start of the next block.
    for (int c = 0; c < channels_; ++c) {
      std::copy(window_[c].begin() + kBlock, window_[c].end(), window_[c].begin());
    }
    fill_ = kWindow - kBlock;
    out_pos_ = 0;
  }
  for (int c = 0; c < channels_; ++c) {
    frame[c] = out_pos_ < kBlock ? out_[c][static_cast<size_t>(out_pos_)] : 0.f;
  }
  if (out_pos_ < kBlock) ++out_pos_;
}

bool DeClick::fit(const double* x, int n, double* a) {
  // Burg's method: reflection coefficients from forward / backward errors,
  // always a stable predictor.
  std::fill(a, a + kP + 1, 0.0);
  a[0] = 1.0;
  double energy = 0.0;
  for (int i = 0; i < n; ++i) energy += x[i] * x[i];
  if (!(energy > 1e-18 * n) || !std::isfinite(energy)) return false;
  std::copy(x, x + n, f_.begin());
  std::copy(x, x + n, b_.begin());
  for (int m = 1; m <= kP; ++m) {
    double num = 0.0;
    double den = 0.0;
    for (int i = m; i < n; ++i) {
      const double fi = f_[static_cast<size_t>(i)];
      const double bi = b_[static_cast<size_t>(i - 1)];
      num += fi * bi;
      den += fi * fi + bi * bi;
    }
    if (!(den > 1e-30)) return false;
    const double k = -2.0 * num / den;
    for (int i = 1; i <= m / 2; ++i) {
      const double lo = a[i];
      const double hi = a[m - i];
      a[i] = lo + k * hi;
      if (i != m - i) a[m - i] = hi + k * lo;
    }
    a[m] = k;
    // Update in place from the top down: b[i - 1] is still the previous order's.
    for (int i = n - 1; i >= m; --i) {
      const double fi = f_[static_cast<size_t>(i)];
      const double bi = b_[static_cast<size_t>(i - 1)];
      f_[static_cast<size_t>(i)] = fi + k * bi;
      b_[static_cast<size_t>(i)] = bi + k * fi;
    }
  }
  return true;
}

void DeClick::detect(const double* x, const double* a) {
  // Forward prediction error, then the time-reversed predictor over it: an
  // impulse at n0 leaves the autocorrelation of `a` centred on n0, so the
  // peak sits on the click instead of trailing it by up to kP samples.
  for (int n = 0; n < kWindow; ++n) {
    double e = 0.0;
    if (n >= kP) {
      for (int k = 0; k <= kP; ++k) e += a[k] * x[n - k];
    }
    err_[static_cast<size_t>(n)] = e;
  }
  int count = 0;
  for (int n = 0; n < kWindow; ++n) {
    double d = 0.0;
    if (n >= kP && n < kWindow - kP) {
      for (int k = 0; k <= kP; ++k) d += a[k] * err_[static_cast<size_t>(n) + static_cast<size_t>(k)];
      magnitudes_[static_cast<size_t>(count++)] = std::fabs(d);
    }
    two_sided_[static_cast<size_t>(n)] = d;
  }
  if (count == 0) return;
  const auto mid = magnitudes_.begin() + count / 2;
  std::nth_element(magnitudes_.begin(), mid, magnitudes_.begin() + count);
  const double sigma = *mid / 0.6745;
  if (!(sigma > 1e-12)) return;
  const double limit = threshold_ * sigma;
  // The look-ahead is marked too: a click straddling the block's end is
  // repaired whole here (its look-ahead part carries into the next block).
  for (int n = kContext; n < kWindow - kP; ++n) {
    if (std::fabs(two_sided_[static_cast<size_t>(n)]) > limit) {
      for (int m = n - kDilate; m <= n + kDilate; ++m) mask_[static_cast<size_t>(m)] = 1;
    }
  }
}

void DeClick::repair(double* x, int start, int length, const double* a) {
  // Minimise the prediction error over every sample whose prediction reads
  // the gap: (A_u^T A_u) x_u = -A_u^T (A_k x_k). A_u^T A_u is the Toeplitz
  // matrix of the predictor's autocorrelation.
  double r[kP + 1];
  for (int d = 0; d <= kP; ++d) {
    double s = 0.0;
    for (int k = 0; k + d <= kP; ++k) s += a[k] * a[k + d];
    r[d] = s;
  }
  double* lhs = lhs_.data();
  double* rhs = rhs_.data();
  for (int i = 0; i < length; ++i) {
    for (int j = 0; j < length; ++j) {
      const int d = std::abs(i - j);
      lhs[i * length + j] = d <= kP ? r[d] : 0.0;
    }
    // A sliver of ridge keeps a near-singular predictor solvable.
    lhs[i * length + i] += 1e-9 * r[0];
    rhs[i] = 0.0;
  }
  const int end = start + length;
  for (int n = start; n < end + kP; ++n) {
    double known = 0.0;
    for (int k = 0; k <= kP; ++k) {
      const int at = n - k;
      if (at < start || at >= end) known += a[k] * x[at];
    }
    // Gap sample start + i enters the error at n with tap n - start - i.
    const int first = std::max(0, n - kP - start);
    const int last = std::min(length - 1, n - start);
    for (int i = first; i <= last; ++i) rhs[i] -= a[n - start - i] * known;
  }
  if (!cholesky_solve(lhs, rhs, length)) return;
  for (int i = 0; i < length; ++i) {
    if (!std::isfinite(rhs[i])) return;
  }
  for (int i = 0; i < length; ++i) x[start + i] = rhs[i];
}

void DeClick::run_block() {
  // Two passes: the second refits on the repaired window, so a large click
  // no longer bends the model, and catches what the first left behind.
  for (int pass = 0; pass < 2; ++pass) {
    std::fill(mask_.begin(), mask_.end(), 0);
    bool fitted[2] = {false, false};
    for (int c = 0; c < channels_; ++c) {
      double* a = a_.data() + c * (kP + 1);
      fitted[c] = fit(window_[c].data(), kWindow, a);
      if (fitted[c]) detect(window_[c].data(), a);
    }
    if (!repair_gaps(fitted)) break;
  }
  for (int c = 0; c < channels_; ++c) {
    for (int i = 0; i < kBlock; ++i) {
      out_[c][static_cast<size_t>(i)] =
          flush_sample(static_cast<float>(window_[c][static_cast<size_t>(kContext) + static_cast<size_t>(i)]));
    }
  }
}

bool DeClick::repair_gaps(const bool* fitted) {
  // Gaps: runs of detections (both channels' united), merged across holes of
  // at most kMergeGap samples. A gap starts inside the block and may run on
  // into the look-ahead; it needs kP known samples either side.
  const int block_end = kContext + kBlock;
  const int limit = kWindow - kP;
  bool any = false;
  int n = kContext;
  while (n < block_end) {
    if (!mask_[static_cast<size_t>(n)]) {
      ++n;
      continue;
    }
    int end = n;
    for (;;) {
      while (end < limit && mask_[static_cast<size_t>(end)]) ++end;
      int next = end;
      while (next < limit && next <= end + kMergeGap && !mask_[static_cast<size_t>(next)]) ++next;
      if (next < limit && next <= end + kMergeGap) {
        end = next;
        continue;
      }
      break;
    }
    const int length = end - n;
    if (length <= max_gap_ && n >= kP && end + kP <= kWindow) {
      for (int c = 0; c < channels_; ++c) {
        if (fitted[c]) repair(window_[c].data(), n, length, a_.data() + c * (kP + 1));
      }
      ++repaired_;
      any = true;
    }
    n = end;
  }
  return any;
}

}  // namespace media_engine
