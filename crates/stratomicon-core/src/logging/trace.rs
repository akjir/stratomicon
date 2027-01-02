// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Zero-allocation-when-disabled scoped performance tracing primitive ([`PerfTraceSpan`]) gated
//! by [`LogFilterGate`] and integer-exact millisecond formatter ([`format_duration_ms`]).

use std::time::Instant;

use super::store::{DeferredLogQueue, LogFilterGate};
use super::types::LogLevel;

impl DeferredLogQueue {
    /// Starts a zero-allocation-when-disabled [`PerfTraceSpan`] gated on [`LogLevel::Trace`].
    #[must_use]
    pub(crate) fn start_trace_span(&self) -> PerfTraceSpan {
        PerfTraceSpan::start_if(self.allows_core(LogLevel::Trace))
    }
}

/// Zero-allocation-when-disabled scoped performance timer gated by [`LogFilterGate`].
#[derive(Debug)]
pub struct PerfTraceSpan {
    started: Option<Instant>,
}

impl PerfTraceSpan {
    /// Starts a scoped trace timer only when `gate` currently accepts [`LogLevel::Trace`].
    #[must_use]
    pub fn start(gate: &LogFilterGate) -> Self {
        Self::start_if(gate.allows_core(LogLevel::Trace))
    }

    /// Starts a scoped trace timer only when `enabled` is `true`, avoiding clock syscalls otherwise.
    #[must_use]
    pub fn start_if(enabled: bool) -> Self {
        Self {
            started: enabled.then(Instant::now),
        }
    }

    /// Returns elapsed microseconds since span start, or `None` when the span is inactive.
    #[must_use]
    pub fn elapsed_us(&self) -> Option<u64> {
        self.started
            .map(|started| u64::try_from(started.elapsed().as_micros()).unwrap_or(u64::MAX))
    }

    /// Finishes the span and invokes `record(duration_us, duration_ms)` only when active.
    pub fn finish_with<F>(self, record: F)
    where
        F: FnOnce(u64, String),
    {
        if let Some(duration_us) = self.elapsed_us() {
            record(duration_us, format_duration_ms(duration_us));
        }
    }

    /// Returns `true` when this span is actively timing an operation.
    #[must_use]
    pub const fn is_active(&self) -> bool {
        self.started.is_some()
    }
}

/// Formats a microsecond duration as fixed-precision milliseconds (`"0.00"`) using exact integer
/// arithmetic without floating-point precision loss.
#[must_use]
pub fn format_duration_ms(duration_us: u64) -> String {
    let whole_ms = duration_us / 1_000;
    let remainder_us = duration_us % 1_000;
    let rounded_hundredths = (remainder_us + 5) / 10;
    let (final_whole, final_hundredths) = if rounded_hundredths >= 100 {
        (whole_ms.saturating_add(1), 0)
    } else {
        (whole_ms, rounded_hundredths)
    };
    format!("{final_whole}.{final_hundredths:02}")
}

#[cfg(test)]
mod tests {
    use super::super::store::LogStore;
    use super::*;

    #[test]
    fn format_duration_ms_formats_boundaries_and_rounding_deterministically() {
        assert_eq!(format_duration_ms(0), "0.00");
        assert_eq!(format_duration_ms(4), "0.00");
        assert_eq!(format_duration_ms(5), "0.01");
        assert_eq!(format_duration_ms(994), "0.99");
        assert_eq!(format_duration_ms(995), "1.00");
        assert_eq!(format_duration_ms(1_500), "1.50");
        assert_eq!(format_duration_ms(12_345), "12.35");
        assert_eq!(format_duration_ms(u64::MAX), "18446744073709551.62");
    }

    #[test]
    fn perf_trace_span_is_noop_when_disabled_and_records_when_trace_enabled() {
        let mut store = LogStore::new();
        let gate = store.filter_gate();

        let inactive = PerfTraceSpan::start(&gate);
        assert!(!inactive.is_active());
        assert_eq!(inactive.elapsed_us(), None);
        let mut called = false;
        inactive.finish_with(|_, _| called = true);
        assert!(
            !called,
            "disabled PerfTraceSpan must not invoke finish_with"
        );

        store.configure_from_settings(true, LogLevel::Debug, true);
        assert!(
            !PerfTraceSpan::start(&gate).is_active(),
            "Debug threshold must keep Trace spans inactive"
        );

        store.configure_from_settings(true, LogLevel::Trace, true);
        let active = PerfTraceSpan::start(&gate);
        assert!(active.is_active());
        assert!(active.elapsed_us().is_some());
        let mut observed: Option<(u64, String)> = None;
        active.finish_with(|elapsed_us, formatted_ms| {
            observed = Some((elapsed_us, formatted_ms));
        });
        let (elapsed_us, formatted_ms) = observed.expect("active span must invoke finish_with");
        assert_eq!(formatted_ms, format_duration_ms(elapsed_us));
    }
}
