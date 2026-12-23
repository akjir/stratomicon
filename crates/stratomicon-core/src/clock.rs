// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Injectable UTC clock abstractions for deterministic `NOM Sync 1.0.0` testing and simulation.
//!
//! Kept as a dependency-free leaf module so `mutation`, `api`, and `sync` can share [`SyncClock`]
//! and [`SimulatedClock`] without creating circular internal module dependencies.

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use stratomicon_library::{NomUtcTimestamp, SECONDS_PER_DAY};

/// Maximum `NOM Base 1.0.0` UTC timestamp (`9999-12-31T23:59:59Z`) in Unix-relative seconds.
const MAX_NOM_UTC_SECONDS: i64 = 253_402_300_799;

/// Minimum `NOM Base 1.0.0` UTC timestamp (`0001-01-01T00:00:00Z`) in Unix-relative seconds.
const MIN_NOM_UTC_SECONDS: i64 = -62_135_596_800;

/// Injectable UTC clock contract used by `CoreApi`, `MutationCoordinator`, and sync harnesses.
pub trait SyncClock: Send + Sync {
    /// Returns the current UTC instant at `NOM Base 1.0.0` second precision.
    fn now_utc(&self) -> NomUtcTimestamp;
}

/// Thread-safe deterministic UTC clock with explicit base-time advancement and per-device skew.
///
/// Cloning a [`SimulatedClock`] produces a handle to the exact same underlying atomic clock state
/// so a test harness can inject it into [`crate::CoreApi`] while controlling time advancement and
/// clock skew directly without sleeping or reading ambient system time.
#[derive(Clone, Debug)]
pub struct SimulatedClock {
    inner: Arc<SimulatedClockInner>,
}

impl SimulatedClock {
    /// Creates a deterministic clock initialized to `initial_utc` with zero skew.
    #[must_use]
    pub fn new(initial_utc: NomUtcTimestamp) -> Self {
        Self::with_skew(initial_utc, 0)
    }

    /// Creates a deterministic clock initialized to `initial_utc` and signed `skew_seconds`.
    ///
    /// Positive `skew_seconds` places the device clock ahead of `base_utc`; negative values place
    /// it behind `base_utc`.
    #[must_use]
    pub fn with_skew(initial_utc: NomUtcTimestamp, skew_seconds: i64) -> Self {
        Self {
            inner: Arc::new(SimulatedClockInner {
                base_utc_seconds: AtomicI64::new(initial_utc.to_utc_seconds()),
                skew_seconds: AtomicI64::new(skew_seconds),
            }),
        }
    }

    /// Advances the clock's unskewed base UTC time by `duration.as_secs()`.
    ///
    /// Returns `None` without mutating the clock if the resulting base UTC timestamp exceeds the
    /// `NOM Base 1.0.0` maximum (`9999-12-31T23:59:59Z`).
    #[must_use]
    pub fn advance(&self, duration: Duration) -> Option<NomUtcTimestamp> {
        let delta_seconds = i64::try_from(duration.as_secs()).ok()?;
        self.advance_seconds(delta_seconds)
    }

    /// Advances the clock's unskewed base UTC time by `days` uniform `86_400`-second days (`NOM-SYNC-004`).
    ///
    /// Returns `None` without mutating the clock if the resulting base UTC timestamp falls outside
    /// `0001-01-01T00:00:00Z..=9999-12-31T23:59:59Z`.
    #[must_use]
    pub fn advance_days(&self, days: i64) -> Option<NomUtcTimestamp> {
        let delta_seconds = days.checked_mul(SECONDS_PER_DAY)?;
        self.advance_seconds(delta_seconds)
    }

    /// Advances (or rewinds, when negative) the clock's unskewed base UTC time by `delta_seconds`.
    ///
    /// Returns `None` without mutating the clock if the resulting base UTC timestamp falls outside
    /// `0001-01-01T00:00:00Z..=9999-12-31T23:59:59Z`.
    #[must_use]
    pub fn advance_seconds(&self, delta_seconds: i64) -> Option<NomUtcTimestamp> {
        let mut current = self.inner.base_utc_seconds.load(Ordering::Acquire);
        loop {
            let next = current.checked_add(delta_seconds)?;
            if !(MIN_NOM_UTC_SECONDS..=MAX_NOM_UTC_SECONDS).contains(&next) {
                return None;
            }
            match self.inner.base_utc_seconds.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Some(self.now_utc()),
                Err(observed) => current = observed,
            }
        }
    }

    /// Returns the clock's current unskewed base UTC timestamp.
    #[must_use]
    pub fn base_utc(&self) -> NomUtcTimestamp {
        seconds_to_clamped_timestamp(self.inner.base_utc_seconds.load(Ordering::Acquire))
    }

    /// Returns the current effective UTC timestamp (`base_utc + skew_seconds`), clamped into
    /// `0001-01-01T00:00:00Z..=9999-12-31T23:59:59Z`.
    #[must_use]
    pub fn now_utc(&self) -> NomUtcTimestamp {
        let base_seconds = self.inner.base_utc_seconds.load(Ordering::Acquire);
        let skew_seconds = self.inner.skew_seconds.load(Ordering::Acquire);
        seconds_to_clamped_timestamp(base_seconds.saturating_add(skew_seconds))
    }

    /// Replaces the clock's unskewed base UTC timestamp while preserving current skew.
    pub fn set_base_utc(&self, instant: NomUtcTimestamp) {
        self.inner
            .base_utc_seconds
            .store(instant.to_utc_seconds(), Ordering::Release);
    }

    /// Sets the signed clock skew in seconds relative to `base_utc`.
    pub fn set_skew(&self, skew_seconds: i64) {
        self.inner
            .skew_seconds
            .store(skew_seconds, Ordering::Release);
    }

    /// Returns the currently configured signed clock skew in seconds.
    #[must_use]
    pub fn skew_seconds(&self) -> i64 {
        self.inner.skew_seconds.load(Ordering::Acquire)
    }
}

impl SyncClock for SimulatedClock {
    fn now_utc(&self) -> NomUtcTimestamp {
        Self::now_utc(self)
    }
}

/// Default production UTC clock backed by the operating system's wall clock.
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemClock;

impl SyncClock for SystemClock {
    fn now_utc(&self) -> NomUtcTimestamp {
        NomUtcTimestamp::now()
    }
}

/// Shared lock-free state behind [`SimulatedClock`].
#[derive(Debug)]
struct SimulatedClockInner {
    base_utc_seconds: AtomicI64,
    skew_seconds: AtomicI64,
}

/// Converts signed UTC seconds to a valid [`NomUtcTimestamp`], clamping safely at format bounds.
fn seconds_to_clamped_timestamp(utc_seconds: i64) -> NomUtcTimestamp {
    let clamped = utc_seconds.clamp(MIN_NOM_UTC_SECONDS, MAX_NOM_UTC_SECONDS);
    NomUtcTimestamp::from_utc_seconds(clamped).unwrap_or(NomUtcTimestamp {
        day: 1,
        hour: 0,
        minute: 0,
        month: 1,
        second: 0,
        year: 1970,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid UTC test timestamp")
    }

    #[test]
    fn simulated_clock_advances_applies_skew_and_shares_state_across_clones() {
        let clock = SimulatedClock::new(parse_utc("2026-06-01T10:00:00Z"));
        let shared = clock.clone();

        assert_eq!(clock.now_utc(), parse_utc("2026-06-01T10:00:00Z"));
        assert_eq!(clock.skew_seconds(), 0);

        clock.set_skew(-7_200);
        assert_eq!(shared.skew_seconds(), -7_200);
        assert_eq!(shared.base_utc(), parse_utc("2026-06-01T10:00:00Z"));
        assert_eq!(shared.now_utc(), parse_utc("2026-06-01T08:00:00Z"));

        let after_hour = clock
            .advance(Duration::from_hours(1))
            .expect("advance 1 hour");
        assert_eq!(after_hour, parse_utc("2026-06-01T09:00:00Z"));
        assert_eq!(shared.base_utc(), parse_utc("2026-06-01T11:00:00Z"));

        let after_month = clock.advance_days(30).expect("advance 30 days");
        assert_eq!(after_month, parse_utc("2026-07-01T09:00:00Z"));
    }

    #[test]
    fn simulated_clock_rejects_overflow_without_mutating_base_time() {
        let maximum = parse_utc("9999-12-31T23:59:59Z");
        let clock = SimulatedClock::new(maximum);
        assert_eq!(clock.advance(Duration::from_secs(1)), None);
        assert_eq!(clock.base_utc(), maximum);
        assert_eq!(clock.now_utc(), maximum);

        let minimum = parse_utc("0001-01-01T00:00:00Z");
        let min_clock = SimulatedClock::new(minimum);
        assert_eq!(min_clock.advance_seconds(-1), None);
        assert_eq!(min_clock.base_utc(), minimum);
    }
}
