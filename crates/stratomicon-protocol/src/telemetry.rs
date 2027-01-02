// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded in-memory lock wait/hold telemetry for [`crate::CoreBridge`].
//!
//! Records lock acquisition wait times and guard hold durations separated by read/write access kind
//! and operation name using fixed-capacity ring buffers so memory usage remains strictly bounded.

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Contention threshold (`5` ms) expressed in nanoseconds.
pub const CONTENTION_THRESHOLD_5MS_NS: u64 = 5_000_000;

/// High-contention threshold (`20` ms) expressed in nanoseconds.
pub const CONTENTION_THRESHOLD_20MS_NS: u64 = 20_000_000;

/// Fixed ring-buffer sample capacity retained for each aggregate (`overall`, `reads`, `writes`).
pub const LOCK_TELEMETRY_WINDOW_CAPACITY: usize = 2_048;

/// Fixed ring-buffer sample capacity retained per distinct `(operation, access_kind)` bucket.
pub const OPERATION_TELEMETRY_WINDOW_CAPACITY: usize = 256;

/// Maximum distinct `(operation, access_kind)` buckets tracked before collapsing into `"other"`.
const MAX_TRACKED_OPERATIONS: usize = 128;

/// Distinguishes writer-lock-bypassed parallel reads, writer-locked reads, and serialized writes.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum LockAccessKind {
    /// Parallel read-only query executed off the single-writer `CoreApi` mutex via `CoreReadHandle`.
    ParallelRead,
    /// Shared/read-only inspection of `CoreApi` state under the single-writer mutex.
    Read,
    /// Mutating `CoreApi` state transition under the single-writer mutex.
    Write,
}

impl LockAccessKind {
    /// Returns the canonical lowercase wire identifier (`"parallel_read"`, `"read"`, or `"write"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ParallelRead => "parallel_read",
            Self::Read => "read",
            Self::Write => "write",
        }
    }
}

/// Serializable per-operation lock wait/hold telemetry summary DTO.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockOperationStatsDto {
    /// Canonical access kind (`"read"` or `"write"`).
    pub access_kind: String,
    /// Stable operation identifier (for example `"list_entities"` or `"save_entity"`).
    pub operation: String,
    /// Aggregated wait and hold metrics for this operation.
    #[serde(flatten)]
    pub stats: LockStatsDto,
}

/// Serializable lock wait and hold latency summary DTO for one aggregate or operation bucket.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockStatsDto {
    /// Mean lock hold duration in milliseconds across all recorded calls since last reset.
    pub avg_hold_ms: f64,
    /// Mean lock acquisition wait duration in milliseconds across all recorded calls since last reset.
    pub avg_wait_ms: f64,
    /// Total number of recorded lock acquisitions since last reset.
    pub count: u64,
    /// Maximum observed lock hold duration in milliseconds since last reset.
    pub max_hold_ms: f64,
    /// Maximum observed lock acquisition wait duration in milliseconds since last reset.
    pub max_wait_ms: f64,
    /// 50th percentile (median) hold duration in milliseconds over the active rolling window.
    pub p50_hold_ms: f64,
    /// 50th percentile (median) wait duration in milliseconds over the active rolling window.
    pub p50_wait_ms: f64,
    /// 95th percentile hold duration in milliseconds over the active rolling window.
    pub p95_hold_ms: f64,
    /// 95th percentile wait duration in milliseconds over the active rolling window.
    pub p95_wait_ms: f64,
    /// 99th percentile hold duration in milliseconds over the active rolling window.
    pub p99_hold_ms: f64,
    /// 99th percentile wait duration in milliseconds over the active rolling window.
    pub p99_wait_ms: f64,
    /// Number of samples currently stored in the bounded rolling percentile window.
    pub sample_count: usize,
    /// Cumulative lock hold duration in milliseconds across all recorded calls since last reset.
    pub total_hold_ms: f64,
    /// Cumulative lock acquisition wait duration in milliseconds across all recorded calls since last reset.
    pub total_wait_ms: f64,
    /// Number of acquisitions that waited strictly longer than `20` ms.
    pub wait_over_20ms_count: u64,
    /// Share of acquisitions (`0.0..=1.0`) that waited strictly longer than `20` ms.
    pub wait_over_20ms_ratio: f64,
    /// Number of acquisitions that waited strictly longer than `5` ms.
    pub wait_over_5ms_count: u64,
    /// Share of acquisitions (`0.0..=1.0`) that waited strictly longer than `5` ms.
    pub wait_over_5ms_ratio: f64,
}

/// Complete serializable lock telemetry snapshot exposed by [`crate::CoreBridge`].
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockTelemetrySnapshotDto {
    /// Per-operation rolling window capacity.
    pub operation_window_capacity: usize,
    /// Per-operation metrics sorted descending by cumulative hold time (top lock holders first).
    pub operations: Vec<LockOperationStatsDto>,
    /// Combined metrics across all read (parallel + writer-locked) and write operations.
    pub overall: LockStatsDto,
    /// Aggregated metrics across parallel reads that bypassed the single-writer mutex completely.
    #[serde(default)]
    pub parallel_reads: LockStatsDto,
    /// Aggregated metrics across all read-only operations (`parallel_reads` + `writer_locked_reads`).
    pub reads: LockStatsDto,
    /// Aggregate rolling window capacity for `overall`, `reads`, and `writes`.
    pub window_capacity: usize,
    /// Aggregated metrics across read-only operations that still acquired the single-writer mutex.
    #[serde(default)]
    pub writer_locked_reads: LockStatsDto,
    /// Aggregated metrics across all mutating single-writer acquisitions.
    pub writes: LockStatsDto,
}

/// Lock-free aggregate counters for one disjoint lock access kind (`parallel_reads`,
/// `writer_locked_reads`, or `writes`) so parallel read recording never blocks on a mutex.
#[derive(Debug, Default)]
struct AtomicAggregateStats {
    count: AtomicU64,
    max_hold_ns: AtomicU64,
    max_wait_ns: AtomicU64,
    sum_hold_ns_hi: AtomicU64,
    sum_hold_ns_lo: AtomicU64,
    sum_wait_ns_hi: AtomicU64,
    sum_wait_ns_lo: AtomicU64,
    wait_over_20ms_count: AtomicU64,
    wait_over_5ms_count: AtomicU64,
}

impl AtomicAggregateStats {
    /// Atomically accumulates one `(wait_ns, hold_ns)` observation without blocking.
    fn record(&self, wait_ns: u64, hold_ns: u64) {
        self.count.fetch_add(1, AtomicOrdering::Relaxed);
        add_u128_relaxed(&self.sum_wait_ns_lo, &self.sum_wait_ns_hi, wait_ns);
        add_u128_relaxed(&self.sum_hold_ns_lo, &self.sum_hold_ns_hi, hold_ns);
        self.max_wait_ns.fetch_max(wait_ns, AtomicOrdering::Relaxed);
        self.max_hold_ns.fetch_max(hold_ns, AtomicOrdering::Relaxed);
        if wait_ns > CONTENTION_THRESHOLD_5MS_NS {
            self.wait_over_5ms_count
                .fetch_add(1, AtomicOrdering::Relaxed);
        }
        if wait_ns > CONTENTION_THRESHOLD_20MS_NS {
            self.wait_over_20ms_count
                .fetch_add(1, AtomicOrdering::Relaxed);
        }
    }

    /// Resets all atomic aggregate counters to zero.
    fn reset(&self) {
        self.count.store(0, AtomicOrdering::Relaxed);
        self.sum_wait_ns_lo.store(0, AtomicOrdering::Relaxed);
        self.sum_wait_ns_hi.store(0, AtomicOrdering::Relaxed);
        self.sum_hold_ns_lo.store(0, AtomicOrdering::Relaxed);
        self.sum_hold_ns_hi.store(0, AtomicOrdering::Relaxed);
        self.max_wait_ns.store(0, AtomicOrdering::Relaxed);
        self.max_hold_ns.store(0, AtomicOrdering::Relaxed);
        self.wait_over_5ms_count.store(0, AtomicOrdering::Relaxed);
        self.wait_over_20ms_count.store(0, AtomicOrdering::Relaxed);
    }

    /// Captures a point-in-time aggregate snapshot.
    fn snapshot(&self) -> AggregateSnapshot {
        AggregateSnapshot {
            count: self.count.load(AtomicOrdering::Relaxed),
            max_hold_ns: self.max_hold_ns.load(AtomicOrdering::Relaxed),
            max_wait_ns: self.max_wait_ns.load(AtomicOrdering::Relaxed),
            sum_hold_ns: load_u128_relaxed(&self.sum_hold_ns_lo, &self.sum_hold_ns_hi),
            sum_wait_ns: load_u128_relaxed(&self.sum_wait_ns_lo, &self.sum_wait_ns_hi),
            wait_over_20ms_count: self.wait_over_20ms_count.load(AtomicOrdering::Relaxed),
            wait_over_5ms_count: self.wait_over_5ms_count.load(AtomicOrdering::Relaxed),
        }
    }
}

/// Point-in-time snapshot of lock-free aggregate counters combined across access kinds.
#[derive(Clone, Copy, Default)]
struct AggregateSnapshot {
    count: u64,
    max_hold_ns: u64,
    max_wait_ns: u64,
    sum_hold_ns: u128,
    sum_wait_ns: u128,
    wait_over_20ms_count: u64,
    wait_over_5ms_count: u64,
}

impl AggregateSnapshot {
    /// Merges two disjoint aggregate counter snapshots exactly.
    const fn merge(self, other: Self) -> Self {
        Self {
            count: self.count.saturating_add(other.count),
            max_hold_ns: if self.max_hold_ns >= other.max_hold_ns {
                self.max_hold_ns
            } else {
                other.max_hold_ns
            },
            max_wait_ns: if self.max_wait_ns >= other.max_wait_ns {
                self.max_wait_ns
            } else {
                other.max_wait_ns
            },
            sum_hold_ns: self.sum_hold_ns.saturating_add(other.sum_hold_ns),
            sum_wait_ns: self.sum_wait_ns.saturating_add(other.sum_wait_ns),
            wait_over_20ms_count: self
                .wait_over_20ms_count
                .saturating_add(other.wait_over_20ms_count),
            wait_over_5ms_count: self
                .wait_over_5ms_count
                .saturating_add(other.wait_over_5ms_count),
        }
    }
}

/// Thread-safe, memory-bounded recorder capturing [`crate::CoreBridge`] mutex wait and hold times.
///
/// Aggregate counters update lock-free via [`AtomicU64`] so parallel read paths never stall behind
/// telemetry mutex contention; rolling percentile windows update best-effort via `try_lock`.
#[derive(Debug, Default)]
pub struct LockTelemetryRecorder {
    parallel_reads: AtomicAggregateStats,
    state: Mutex<TelemetryState>,
    writer_locked_reads: AtomicAggregateStats,
    writes: AtomicAggregateStats,
}

impl LockTelemetryRecorder {
    /// Creates an empty bounded lock telemetry recorder.
    #[must_use]
    pub fn new() -> Self {
        Self {
            parallel_reads: AtomicAggregateStats::default(),
            state: Mutex::new(TelemetryState::new()),
            writer_locked_reads: AtomicAggregateStats::default(),
            writes: AtomicAggregateStats::default(),
        }
    }

    /// Records one completed lock acquisition and release sample off-lock without blocking on
    /// telemetry mutex contention.
    pub fn record(
        &self,
        operation: &'static str,
        access_kind: LockAccessKind,
        wait_ns: u64,
        hold_ns: u64,
    ) {
        match access_kind {
            LockAccessKind::ParallelRead => self.parallel_reads.record(wait_ns, hold_ns),
            LockAccessKind::Read => self.writer_locked_reads.record(wait_ns, hold_ns),
            LockAccessKind::Write => self.writes.record(wait_ns, hold_ns),
        }
        if let Ok(mut guard) = self.state.try_lock() {
            guard.record(operation, access_kind, wait_ns, hold_ns);
        }
    }

    /// Clears all counters and rolling sample windows and returns the fresh empty snapshot.
    #[must_use]
    pub fn reset(&self) -> LockTelemetrySnapshotDto {
        let mut guard = match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        self.parallel_reads.reset();
        self.writer_locked_reads.reset();
        self.writes.reset();
        guard.reset();
        guard.snapshot(
            AggregateSnapshot::default(),
            AggregateSnapshot::default(),
            AggregateSnapshot::default(),
        )
    }

    /// Captures a point-in-time structured snapshot of aggregate and per-operation lock metrics.
    #[must_use]
    pub fn snapshot(&self) -> LockTelemetrySnapshotDto {
        let guard = match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let parallel = self.parallel_reads.snapshot();
        let writer_reads = self.writer_locked_reads.snapshot();
        let writes = self.writes.snapshot();
        guard.snapshot(parallel, writer_reads, writes)
    }
}

/// Fixed-capacity ring-buffer accumulator tracking monotonic counters and rolling percentile samples.
#[derive(Debug)]
struct StatsAccumulator {
    capacity: usize,
    count: u64,
    hold_samples_ns: Vec<u64>,
    max_hold_ns: u64,
    max_wait_ns: u64,
    next_index: usize,
    sum_hold_ns: u128,
    sum_wait_ns: u128,
    wait_over_20ms_count: u64,
    wait_over_5ms_count: u64,
    wait_samples_ns: Vec<u64>,
}

impl StatsAccumulator {
    /// Creates an empty accumulator with a fixed rolling sample capacity.
    fn with_capacity(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            count: 0,
            hold_samples_ns: Vec::new(),
            max_hold_ns: 0,
            max_wait_ns: 0,
            next_index: 0,
            sum_hold_ns: 0,
            sum_wait_ns: 0,
            wait_over_20ms_count: 0,
            wait_over_5ms_count: 0,
            wait_samples_ns: Vec::new(),
        }
    }

    /// Appends one `(wait_ns, hold_ns)` observation in `O(1)` time and bounded memory.
    fn record(&mut self, wait_ns: u64, hold_ns: u64) {
        self.count = self.count.saturating_add(1);
        self.sum_wait_ns = self.sum_wait_ns.saturating_add(u128::from(wait_ns));
        self.sum_hold_ns = self.sum_hold_ns.saturating_add(u128::from(hold_ns));
        if wait_ns > self.max_wait_ns {
            self.max_wait_ns = wait_ns;
        }
        if hold_ns > self.max_hold_ns {
            self.max_hold_ns = hold_ns;
        }
        if wait_ns > CONTENTION_THRESHOLD_5MS_NS {
            self.wait_over_5ms_count = self.wait_over_5ms_count.saturating_add(1);
        }
        if wait_ns > CONTENTION_THRESHOLD_20MS_NS {
            self.wait_over_20ms_count = self.wait_over_20ms_count.saturating_add(1);
        }

        if self.wait_samples_ns.len() < self.capacity {
            self.wait_samples_ns.push(wait_ns);
            self.hold_samples_ns.push(hold_ns);
            self.next_index = self.wait_samples_ns.len() % self.capacity;
            return;
        }
        if let Some(slot) = self.wait_samples_ns.get_mut(self.next_index) {
            *slot = wait_ns;
        }
        if let Some(slot) = self.hold_samples_ns.get_mut(self.next_index) {
            *slot = hold_ns;
        }
        self.next_index = (self.next_index + 1) % self.capacity;
    }

    /// Resets all monotonic counters and clears buffered rolling samples.
    fn reset(&mut self) {
        self.count = 0;
        self.hold_samples_ns.clear();
        self.max_hold_ns = 0;
        self.max_wait_ns = 0;
        self.next_index = 0;
        self.sum_hold_ns = 0;
        self.sum_wait_ns = 0;
        self.wait_over_20ms_count = 0;
        self.wait_over_5ms_count = 0;
        self.wait_samples_ns.clear();
    }

    /// Projects rolling percentile samples combined with authoritative lock-free aggregate counters.
    fn snapshot_with_aggregate(&self, aggregate: AggregateSnapshot) -> LockStatsDto {
        if aggregate.count == 0 {
            return LockStatsDto::default();
        }
        let mut sorted_wait = self.wait_samples_ns.clone();
        sorted_wait.sort_unstable();
        let mut sorted_hold = self.hold_samples_ns.clone();
        sorted_hold.sort_unstable();

        let count_u128 = u128::from(aggregate.count);
        let avg_wait_ns = aggregate.sum_wait_ns / count_u128;
        let avg_hold_ns = aggregate.sum_hold_ns / count_u128;

        LockStatsDto {
            avg_hold_ms: nanos_to_ms(avg_hold_ns),
            avg_wait_ms: nanos_to_ms(avg_wait_ns),
            count: aggregate.count,
            max_hold_ms: nanos_to_ms(u128::from(aggregate.max_hold_ns)),
            max_wait_ms: nanos_to_ms(u128::from(aggregate.max_wait_ns)),
            p50_hold_ms: nanos_to_ms(u128::from(percentile_sorted(&sorted_hold, 50))),
            p50_wait_ms: nanos_to_ms(u128::from(percentile_sorted(&sorted_wait, 50))),
            p95_hold_ms: nanos_to_ms(u128::from(percentile_sorted(&sorted_hold, 95))),
            p95_wait_ms: nanos_to_ms(u128::from(percentile_sorted(&sorted_wait, 95))),
            p99_hold_ms: nanos_to_ms(u128::from(percentile_sorted(&sorted_hold, 99))),
            p99_wait_ms: nanos_to_ms(u128::from(percentile_sorted(&sorted_wait, 99))),
            sample_count: sorted_wait.len(),
            total_hold_ms: nanos_to_ms(aggregate.sum_hold_ns),
            total_wait_ms: nanos_to_ms(aggregate.sum_wait_ns),
            wait_over_20ms_count: aggregate.wait_over_20ms_count,
            wait_over_20ms_ratio: ratio_u64(aggregate.wait_over_20ms_count, aggregate.count),
            wait_over_5ms_count: aggregate.wait_over_5ms_count,
            wait_over_5ms_ratio: ratio_u64(aggregate.wait_over_5ms_count, aggregate.count),
        }
    }

    /// Projects accumulated counters and sorted rolling percentiles into [`LockStatsDto`].
    fn snapshot(&self) -> LockStatsDto {
        self.snapshot_with_aggregate(AggregateSnapshot {
            count: self.count,
            max_hold_ns: self.max_hold_ns,
            max_wait_ns: self.max_wait_ns,
            sum_hold_ns: self.sum_hold_ns,
            sum_wait_ns: self.sum_wait_ns,
            wait_over_20ms_count: self.wait_over_20ms_count,
            wait_over_5ms_count: self.wait_over_5ms_count,
        })
    }
}

/// Internal lock telemetry store combining global and per-operation bounded accumulators.
#[derive(Debug)]
struct TelemetryState {
    operations: BTreeMap<(&'static str, LockAccessKind), StatsAccumulator>,
    overall: StatsAccumulator,
    parallel_reads: StatsAccumulator,
    reads: StatsAccumulator,
    writer_locked_reads: StatsAccumulator,
    writes: StatsAccumulator,
}

impl TelemetryState {
    /// Creates an empty telemetry state with default bounded window capacities.
    fn new() -> Self {
        Self {
            operations: BTreeMap::new(),
            overall: StatsAccumulator::with_capacity(LOCK_TELEMETRY_WINDOW_CAPACITY),
            parallel_reads: StatsAccumulator::with_capacity(LOCK_TELEMETRY_WINDOW_CAPACITY),
            reads: StatsAccumulator::with_capacity(LOCK_TELEMETRY_WINDOW_CAPACITY),
            writer_locked_reads: StatsAccumulator::with_capacity(LOCK_TELEMETRY_WINDOW_CAPACITY),
            writes: StatsAccumulator::with_capacity(LOCK_TELEMETRY_WINDOW_CAPACITY),
        }
    }

    /// Records one `(operation, access_kind, wait_ns, hold_ns)` observation.
    fn record(
        &mut self,
        operation: &'static str,
        access_kind: LockAccessKind,
        wait_ns: u64,
        hold_ns: u64,
    ) {
        self.overall.record(wait_ns, hold_ns);
        match access_kind {
            LockAccessKind::ParallelRead => {
                self.reads.record(wait_ns, hold_ns);
                self.parallel_reads.record(wait_ns, hold_ns);
            }
            LockAccessKind::Read => {
                self.reads.record(wait_ns, hold_ns);
                self.writer_locked_reads.record(wait_ns, hold_ns);
            }
            LockAccessKind::Write => self.writes.record(wait_ns, hold_ns),
        }
        let key = (operation, access_kind);
        if let Some(bucket) = self.operations.get_mut(&key) {
            bucket.record(wait_ns, hold_ns);
            return;
        }
        let effective_key = if self.operations.len() < MAX_TRACKED_OPERATIONS {
            key
        } else {
            ("other", access_kind)
        };
        let bucket = self.operations.entry(effective_key).or_insert_with(|| {
            StatsAccumulator::with_capacity(OPERATION_TELEMETRY_WINDOW_CAPACITY)
        });
        bucket.record(wait_ns, hold_ns);
    }

    /// Clears all aggregate and per-operation counters and rolling sample buffers.
    fn reset(&mut self) {
        self.overall.reset();
        self.parallel_reads.reset();
        self.reads.reset();
        self.writer_locked_reads.reset();
        self.writes.reset();
        self.operations.clear();
    }

    /// Produces a deterministic [`LockTelemetrySnapshotDto`] sorted by cumulative hold duration.
    fn snapshot(
        &self,
        parallel_agg: AggregateSnapshot,
        writer_reads_agg: AggregateSnapshot,
        writes_agg: AggregateSnapshot,
    ) -> LockTelemetrySnapshotDto {
        let reads_agg = parallel_agg.merge(writer_reads_agg);
        let overall_agg = reads_agg.merge(writes_agg);
        let mut operations: Vec<LockOperationStatsDto> = self
            .operations
            .iter()
            .map(
                |((operation, access_kind), accumulator)| LockOperationStatsDto {
                    access_kind: access_kind.as_str().to_owned(),
                    operation: (*operation).to_owned(),
                    stats: accumulator.snapshot(),
                },
            )
            .collect();
        operations.sort_unstable_by(|left, right| {
            right
                .stats
                .total_hold_ms
                .total_cmp(&left.stats.total_hold_ms)
                .then_with(|| right.stats.max_hold_ms.total_cmp(&left.stats.max_hold_ms))
                .then_with(|| left.operation.cmp(&right.operation))
                .then_with(|| left.access_kind.cmp(&right.access_kind))
        });

        LockTelemetrySnapshotDto {
            operation_window_capacity: OPERATION_TELEMETRY_WINDOW_CAPACITY,
            operations,
            overall: self.overall.snapshot_with_aggregate(overall_agg),
            parallel_reads: self.parallel_reads.snapshot_with_aggregate(parallel_agg),
            reads: self.reads.snapshot_with_aggregate(reads_agg),
            window_capacity: LOCK_TELEMETRY_WINDOW_CAPACITY,
            writer_locked_reads: self
                .writer_locked_reads
                .snapshot_with_aggregate(writer_reads_agg),
            writes: self.writes.snapshot_with_aggregate(writes_agg),
        }
    }
}

impl Default for TelemetryState {
    fn default() -> Self {
        Self::new()
    }
}

/// Clamps a [`Duration`] to nanoseconds (`u64::MAX` on overflow).
#[must_use]
pub(crate) fn duration_to_ns(duration: Duration) -> u64 {
    u64::try_from(duration.as_nanos()).unwrap_or(u64::MAX)
}

/// Atomically adds `delta` to a split 128-bit counter `(lo, hi)` using lock-free carry propagation.
fn add_u128_relaxed(lo: &AtomicU64, hi: &AtomicU64, delta: u64) {
    let previous = lo.fetch_add(delta, AtomicOrdering::Relaxed);
    if previous.checked_add(delta).is_none() {
        hi.fetch_add(1, AtomicOrdering::Relaxed);
    }
}

/// Loads a split 128-bit counter `(lo, hi)` into a `u128`.
fn load_u128_relaxed(lo: &AtomicU64, hi: &AtomicU64) -> u128 {
    let high = u128::from(hi.load(AtomicOrdering::Relaxed));
    let low = u128::from(lo.load(AtomicOrdering::Relaxed));
    (high << 64) | low
}

/// Converts nanoseconds into milliseconds without lossy integer-to-float casts.
fn nanos_to_ms(nanos: u128) -> f64 {
    let whole_ms = nanos / 1_000_000;
    let remainder_ns = u32::try_from(nanos % 1_000_000).unwrap_or(0);
    let high_bits = u32::try_from((whole_ms >> 32).min(u128::from(u32::MAX))).unwrap_or(u32::MAX);
    let low_bits = u32::try_from(whole_ms & u128::from(u32::MAX)).unwrap_or(0);
    let whole_f64 = f64::from(high_bits).mul_add(4_294_967_296.0, f64::from(low_bits));
    whole_f64 + (f64::from(remainder_ns) / 1_000_000.0)
}

/// Evaluates the nearest-rank `percentile` (`1..=100`) on an ascending sorted sample slice.
fn percentile_sorted(sorted: &[u64], percentile: usize) -> u64 {
    let len = sorted.len();
    if len == 0 {
        return 0;
    }
    let clamped_percentile = percentile.clamp(1, 100);
    let rank = len.saturating_mul(clamped_percentile).saturating_add(99) / 100;
    let index = rank.saturating_sub(1).min(len - 1);
    sorted.get(index).copied().unwrap_or(0)
}

/// Computes `numerator / denominator` in `[0.0, 1.0]` rounded to six decimal places without lossy casts.
fn ratio_u64(numerator: u64, denominator: u64) -> f64 {
    if denominator == 0 || numerator == 0 {
        return 0.0;
    }
    if numerator.cmp(&denominator) != Ordering::Less {
        return 1.0;
    }
    let scaled = (u128::from(numerator).saturating_mul(1_000_000)) / u128::from(denominator);
    let clamped = u32::try_from(scaled.min(1_000_000)).unwrap_or(1_000_000);
    f64::from(clamped) / 1_000_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn telemetry_recorder_separates_reads_writes_percentiles_and_contention_ratios() {
        let recorder = LockTelemetryRecorder::new();

        for index in 1..=100u64 {
            let wait_ns = index * 250_000; // 0.25ms .. 25.0ms
            let hold_ns = index * 100_000; // 0.10ms .. 10.0ms
            recorder.record("list_entities", LockAccessKind::Read, wait_ns, hold_ns);
        }
        recorder.record("save_entity", LockAccessKind::Write, 1_000_000, 30_000_000);
        recorder.record("get_entity", LockAccessKind::ParallelRead, 5_000, 0);

        let snapshot = recorder.snapshot();
        assert_eq!(snapshot.overall.count, 102);
        assert_eq!(snapshot.reads.count, 101);
        assert_eq!(snapshot.parallel_reads.count, 1);
        assert_eq!(snapshot.writer_locked_reads.count, 100);
        assert_eq!(snapshot.writes.count, 1);
        assert_eq!(snapshot.reads.sample_count, 101);
        // Reads: wait_ns > 5ms when index >= 21 (80 calls), > 20ms when index >= 81 (20 calls)
        assert_eq!(snapshot.reads.wait_over_5ms_count, 80);
        assert_eq!(snapshot.reads.wait_over_20ms_count, 20);
        assert_eq!(snapshot.writer_locked_reads.wait_over_5ms_count, 80);
        assert!((snapshot.writer_locked_reads.wait_over_5ms_ratio - 0.8).abs() < 1e-6);
        assert!((snapshot.writer_locked_reads.wait_over_20ms_ratio - 0.2).abs() < 1e-6);
        assert!((snapshot.reads.max_wait_ms - 25.0).abs() < 1e-6);
        assert!((snapshot.writer_locked_reads.p95_wait_ms - 23.75).abs() < 1e-6);
        assert!((snapshot.writer_locked_reads.p99_wait_ms - 24.75).abs() < 1e-6);
        assert!((snapshot.writes.max_hold_ms - 30.0).abs() < 1e-6);

        // Top holder ordering: list_entities total hold = 505ms > save_entity = 30ms > get_entity (0ms)
        assert_eq!(snapshot.operations.len(), 3);
        assert_eq!(snapshot.operations[0].operation, "list_entities");
        assert_eq!(snapshot.operations[0].access_kind, "read");
        assert_eq!(snapshot.operations[1].operation, "save_entity");
        assert_eq!(snapshot.operations[1].access_kind, "write");
        assert_eq!(snapshot.operations[2].operation, "get_entity");
        assert_eq!(snapshot.operations[2].access_kind, "parallel_read");

        let cleared = recorder.reset();
        assert_eq!(cleared.overall.count, 0);
        assert_eq!(cleared.parallel_reads.count, 0);
        assert_eq!(cleared.writer_locked_reads.count, 0);
        assert_eq!(cleared.operations, Vec::new());
    }

    #[test]
    fn telemetry_ring_buffer_bounds_memory_when_samples_exceed_window_capacity() {
        let recorder = LockTelemetryRecorder::new();
        let total_calls = u64::try_from(LOCK_TELEMETRY_WINDOW_CAPACITY + 500).expect("u64");
        for call_index in 0..total_calls {
            let hold_ns = if call_index == 0 { 50_000_000 } else { 100_000 };
            recorder.record("get_entity", LockAccessKind::Read, 10_000, hold_ns);
        }

        let snapshot = recorder.snapshot();
        assert_eq!(snapshot.overall.count, total_calls);
        assert_eq!(
            snapshot.overall.sample_count,
            LOCK_TELEMETRY_WINDOW_CAPACITY
        );
        assert_eq!(
            snapshot.operations[0].stats.sample_count,
            OPERATION_TELEMETRY_WINDOW_CAPACITY
        );
        // Monotonic max preserves the historical 50ms spike even after the rolling window overwrote it.
        assert!((snapshot.overall.max_hold_ms - 50.0).abs() < 1e-6);
        // Rolling p99 reflects the recent 0.1ms samples.
        assert!((snapshot.overall.p99_hold_ms - 0.1).abs() < 1e-6);
    }

    #[test]
    fn record_updates_lock_free_aggregates_without_blocking_when_window_mutex_is_held() {
        let recorder = LockTelemetryRecorder::new();
        let held_guard = recorder.state.lock().expect("lock telemetry window");
        recorder.record("get_entity", LockAccessKind::ParallelRead, 7_000_000, 0);
        recorder.record("get_entity", LockAccessKind::ParallelRead, 25_000_000, 0);
        drop(held_guard);

        let snapshot = recorder.snapshot();
        assert_eq!(snapshot.parallel_reads.count, 2);
        assert_eq!(snapshot.reads.count, 2);
        assert_eq!(snapshot.overall.count, 2);
        assert_eq!(snapshot.parallel_reads.wait_over_5ms_count, 2);
        assert_eq!(snapshot.parallel_reads.wait_over_20ms_count, 1);
        assert!((snapshot.parallel_reads.max_wait_ms - 25.0).abs() < 1e-6);
    }
}
