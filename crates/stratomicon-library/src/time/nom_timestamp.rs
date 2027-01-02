// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strict `NOM Base 1.0.0` second-precision UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`, `0001..=9999`).

use std::cmp::Ordering;
use std::fmt::{Display, Formatter, Result as FmtResult, Write as _};
use std::str::FromStr;

use crate::time::calendar::{
    self, ParseTimestampError, NOM_UTC_TIMESTAMP_LEN, SECONDS_PER_DAY, YMD_HMS_PREFIX_LEN,
};
use crate::time::utc_timestamp::UtcTimestamp;

/// Maximum `NOM Base 1.0.0` UTC timestamp (`9999-12-31T23:59:59Z`) in seconds relative to `1970-01-01T00:00:00Z`.
const MAX_NOM_UTC_SECONDS: i64 = 253_402_300_799;

/// Minimum `NOM Base 1.0.0` UTC timestamp (`0001-01-01T00:00:00Z`) in seconds relative to `1970-01-01T00:00:00Z`.
const MIN_NOM_UTC_SECONDS: i64 = -62_135_596_800;

/// Strict `NOM Base 1.0.0` second-precision proleptic Gregorian UTC timestamp (`0001..=9999`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct NomUtcTimestamp {
    /// Day of month (`1..=31`).
    pub day: u8,
    /// Hour of day (`0..=23`).
    pub hour: u8,
    /// Minute within hour (`0..=59`).
    pub minute: u8,
    /// Month of year (`1..=12`).
    pub month: u8,
    /// Second within minute (`0..=59`).
    pub second: u8,
    /// Proleptic Gregorian year (`1..=9999`).
    pub year: u16,
}

impl NomUtcTimestamp {
    /// Computes `max(now, previous + 1 second)` per `NOM-SYNC-004` and `NOM-SYNC-005`, returning
    /// `None` when either timestamp is invalid or advancement overflows `9999-12-31T23:59:59Z`.
    #[must_use]
    pub fn advance_for_mutation(previous: Self, now: Self) -> Option<Self> {
        if !previous.is_valid() || !now.is_valid() {
            return None;
        }
        let bumped = previous.advance_one_second()?;
        if now >= bumped {
            Some(now)
        } else {
            Some(bumped)
        }
    }

    /// Advances this timestamp by exactly one uniform UTC second (`NOM-SYNC-004`), returning
    /// `None` when `self` is invalid or advancement overflows `9999-12-31T23:59:59Z`.
    #[must_use]
    pub fn advance_one_second(self) -> Option<Self> {
        if !self.is_valid() {
            return None;
        }
        let next = self.to_utc_seconds().checked_add(1)?;
        Self::from_utc_seconds(next)
    }

    /// Formats this timestamp as exact 20-byte `YYYY-MM-DDTHH:MM:SSZ`.
    #[must_use]
    pub fn format_rfc3339_utc(self) -> String {
        let mut output = String::with_capacity(NOM_UTC_TIMESTAMP_LEN);
        self.write_ascii_to(&mut output);
        output
    }

    /// Converts signed UTC seconds relative to `1970-01-01T00:00:00Z` into a [`NomUtcTimestamp`].
    #[must_use]
    pub fn from_utc_seconds(utc_seconds: i64) -> Option<Self> {
        if !(MIN_NOM_UTC_SECONDS..=MAX_NOM_UTC_SECONDS).contains(&utc_seconds) {
            return None;
        }
        let days = utc_seconds.div_euclid(SECONDS_PER_DAY);
        let seconds_in_day = utc_seconds.rem_euclid(SECONDS_PER_DAY);
        let (year_value, month, day) = calendar::civil_from_days(days);
        let year = u16::try_from(year_value).ok()?;
        let hour = u8::try_from(seconds_in_day / 3_600).ok()?;
        let minute = u8::try_from((seconds_in_day % 3_600) / 60).ok()?;
        let second = u8::try_from(seconds_in_day % 60).ok()?;
        Some(Self {
            day,
            hour,
            minute,
            month,
            second,
            year,
        })
    }

    /// Converts a [`UtcTimestamp`] into a valid [`NomUtcTimestamp`] clamped into `0001..=9999`,
    /// clamping leap-day dates to the valid end-of-month day for the clamped year.
    #[must_use]
    pub fn from_utc_timestamp_clamped(current: UtcTimestamp) -> Self {
        let clamped_year = current.year.clamp(1, 9_999);
        let year = u16::try_from(clamped_year).unwrap_or(1970);
        let month = current.month.clamp(1, 12);
        let max_day = calendar::days_in_month(clamped_year, month);
        let day = current.day.clamp(1, max_day);
        Self {
            day,
            hour: current.hour.min(23),
            minute: current.minute.min(59),
            month,
            second: current.second.min(59),
            year,
        }
    }

    /// Returns true when all calendar and clock fields satisfy `NOM Base 1.0.0` UTC bounds (`0001..=9999`).
    #[must_use]
    pub fn is_valid(self) -> bool {
        (1..=9_999).contains(&self.year)
            && (1..=12).contains(&self.month)
            && self.day >= 1
            && self.day <= calendar::days_in_month(i32::from(self.year), self.month)
            && self.hour <= 23
            && self.minute <= 59
            && self.second <= 59
    }

    /// Captures the current system wall-clock UTC instant clamped into `0001..=9999`.
    #[must_use]
    pub fn now() -> Self {
        Self::from_utc_timestamp_clamped(UtcTimestamp::now())
    }

    /// Parses a strict `NOM Base 1.0.0` 20-byte `YYYY-MM-DDTHH:MM:SSZ` UTC timestamp (`NOM-TYPE-001`).
    #[must_use]
    pub fn parse_strict(raw: &str) -> Option<Self> {
        parse_nom_utc_timestamp(raw).ok()
    }

    /// Returns exact signed UTC seconds relative to `1970-01-01T00:00:00Z` on uniform `86_400`-second days.
    #[must_use]
    pub fn to_utc_seconds(self) -> i64 {
        let days = calendar::days_from_civil(i32::from(self.year), self.month, self.day);
        let time_seconds =
            i64::from(self.hour) * 3_600 + i64::from(self.minute) * 60 + i64::from(self.second);
        days * SECONDS_PER_DAY + time_seconds
    }

    /// Appends this timestamp as exact 20-byte ASCII `YYYY-MM-DDTHH:MM:SSZ` directly into
    /// `output` without invoking `core::fmt` machinery on valid timestamps.
    pub fn write_ascii_to(self, output: &mut String) {
        if let Some(buffer) = self.to_ascii_buffer() {
            if let Ok(formatted) = std::str::from_utf8(&buffer) {
                output.push_str(formatted);
                return;
            }
        }
        let _ = write!(
            output,
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
            self.year, self.month, self.day, self.hour, self.minute, self.second
        );
    }

    /// Formats standard-width fields into a stack-allocated 20-byte ASCII buffer.
    fn to_ascii_buffer(self) -> Option<[u8; NOM_UTC_TIMESTAMP_LEN]> {
        let prefix = calendar::format_ymd_hms_ascii(
            self.year,
            self.month,
            self.day,
            self.hour,
            self.minute,
            self.second,
        )?;
        let mut buffer = [0_u8; NOM_UTC_TIMESTAMP_LEN];
        buffer
            .get_mut(..YMD_HMS_PREFIX_LEN)?
            .copy_from_slice(&prefix);
        buffer.get_mut(YMD_HMS_PREFIX_LEN..)?.copy_from_slice(b"Z");
        Some(buffer)
    }
}

impl Display for NomUtcTimestamp {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        if let Some(buffer) = self.to_ascii_buffer() {
            if let Ok(formatted) = std::str::from_utf8(&buffer) {
                return formatter.write_str(formatted);
            }
        }
        write!(
            formatter,
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
            self.year, self.month, self.day, self.hour, self.minute, self.second
        )
    }
}

impl FromStr for NomUtcTimestamp {
    type Err = ParseTimestampError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        parse_nom_utc_timestamp(raw)
    }
}

impl Ord for NomUtcTimestamp {
    fn cmp(&self, other: &Self) -> Ordering {
        (
            self.year,
            self.month,
            self.day,
            self.hour,
            self.minute,
            self.second,
        )
            .cmp(&(
                other.year,
                other.month,
                other.day,
                other.hour,
                other.minute,
                other.second,
            ))
    }
}

impl PartialOrd for NomUtcTimestamp {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Parses a strict 20-byte `YYYY-MM-DDTHH:MM:SSZ` timestamp with typed error diagnostics.
fn parse_nom_utc_timestamp(raw: &str) -> Result<NomUtcTimestamp, ParseTimestampError> {
    let bytes = raw.as_bytes();
    if bytes.len() != NOM_UTC_TIMESTAMP_LEN || bytes.get(19) != Some(&b'Z') {
        return Err(ParseTimestampError::InvalidFormat);
    }
    let prefix = bytes
        .get(..YMD_HMS_PREFIX_LEN)
        .ok_or(ParseTimestampError::InvalidFormat)?;
    let parsed = calendar::parse_ymd_hms(prefix)?;
    if !(1..=9_999).contains(&parsed.year) {
        return Err(ParseTimestampError::OutOfRange);
    }
    let year = u16::try_from(parsed.year).map_err(|_| ParseTimestampError::OutOfRange)?;
    Ok(NomUtcTimestamp {
        day: parsed.day,
        hour: parsed.hour,
        minute: parsed.minute,
        month: parsed.month,
        second: parsed.second,
        year,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nom_utc_timestamp_enforces_strict_bounds_leap_years_and_advancement() {
        let minimum_timestamp =
            NomUtcTimestamp::parse_strict("0001-01-01T00:00:00Z").expect("min valid");
        assert!(minimum_timestamp.is_valid());
        assert_eq!(minimum_timestamp.to_utc_seconds(), MIN_NOM_UTC_SECONDS);
        assert_eq!(
            NomUtcTimestamp::from_utc_seconds(MIN_NOM_UTC_SECONDS),
            Some(minimum_timestamp)
        );
        assert_eq!(
            minimum_timestamp.format_rfc3339_utc(),
            "0001-01-01T00:00:00Z"
        );
        assert_eq!(minimum_timestamp.to_string(), "0001-01-01T00:00:00Z");

        let maximum_timestamp =
            NomUtcTimestamp::parse_strict("9999-12-31T23:59:59Z").expect("max valid");
        assert!(maximum_timestamp.is_valid());
        assert_eq!(maximum_timestamp.to_utc_seconds(), MAX_NOM_UTC_SECONDS);
        assert_eq!(
            NomUtcTimestamp::from_utc_seconds(MAX_NOM_UTC_SECONDS),
            Some(maximum_timestamp)
        );
        assert_eq!(maximum_timestamp.advance_one_second(), None);

        let sample = NomUtcTimestamp::parse_strict("2024-02-29T23:59:59Z").expect("leap instant");
        assert!(sample.is_valid());
        let next = sample.advance_one_second().expect("advance leap day");
        assert_eq!(next.format_rfc3339_utc(), "2024-03-01T00:00:00Z");

        let earlier = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("earlier");
        let skewed_now = NomUtcTimestamp::parse_strict("2026-12-05T11:00:00Z").expect("skewed");
        assert_eq!(
            NomUtcTimestamp::advance_for_mutation(earlier, skewed_now)
                .expect("skewed advance")
                .format_rfc3339_utc(),
            "2026-12-05T12:00:01Z"
        );

        for invalid in [
            "",
            "0000-01-01T00:00:00Z",
            "2026-12-05t12:00:00Z",
            "2026-12-05T12:00:00z",
            "2026-12-05 12:00:00Z",
            "2026-12-05T12:00:00.000Z",
            "2026-12-05T12:00:00+00:00",
            "2026-12-05T12:00:60Z",
            "2026-12-05T24:00:00Z",
            "2026-02-29T00:00:00Z",
            "1900-02-29T00:00:00Z",
        ] {
            assert_eq!(
                NomUtcTimestamp::parse_strict(invalid),
                None,
                "expected invalid NOM UTC timestamp `{invalid}`"
            );
        }
    }

    #[test]
    fn nom_utc_timestamp_orders_and_roundtrips_via_from_str_and_display() {
        let earlier_year =
            NomUtcTimestamp::parse_strict("2025-11-28T00:00:00Z").expect("valid 2025 timestamp");
        let later_year =
            NomUtcTimestamp::parse_strict("2026-12-01T12:00:00Z").expect("valid 2026 timestamp");
        assert!(earlier_year < later_year);

        let end_of_january =
            NomUtcTimestamp::parse_strict("2026-01-31T23:59:59Z").expect("valid Jan 31 timestamp");
        let start_of_february =
            NomUtcTimestamp::parse_strict("2026-02-01T00:00:00Z").expect("valid Feb 1 timestamp");
        assert!(end_of_january < start_of_february);

        let nom_parsed: NomUtcTimestamp = "2026-12-06T20:30:45Z".parse().expect("valid nom parse");
        assert_eq!(nom_parsed.to_string(), "2026-12-06T20:30:45Z");
        assert_eq!(
            "0000-01-01T00:00:00Z".parse::<NomUtcTimestamp>(),
            Err(ParseTimestampError::OutOfRange)
        );
        assert_eq!(
            "not-a-timestamp".parse::<NomUtcTimestamp>(),
            Err(ParseTimestampError::InvalidFormat)
        );
    }

    #[test]
    fn clamped_conversion_clamps_leap_day_when_year_exceeds_bounds() {
        let future_leap = UtcTimestamp {
            day: 29,
            hour: 12,
            millisecond: 500,
            minute: 34,
            month: 2,
            second: 56,
            year: 10_000,
        };
        let clamped_high = NomUtcTimestamp::from_utc_timestamp_clamped(future_leap);
        assert!(
            clamped_high.is_valid(),
            "clamped future leap day must be valid: {clamped_high:?}"
        );
        assert_eq!(clamped_high.format_rfc3339_utc(), "9999-02-28T12:34:56Z");
        assert_eq!(
            NomUtcTimestamp::parse_strict(&clamped_high.format_rfc3339_utc()),
            Some(clamped_high)
        );

        let year_zero_leap = UtcTimestamp {
            day: 29,
            hour: 0,
            millisecond: 0,
            minute: 0,
            month: 2,
            second: 0,
            year: 0,
        };
        let clamped_low = NomUtcTimestamp::from_utc_timestamp_clamped(year_zero_leap);
        assert!(
            clamped_low.is_valid(),
            "clamped year 0 leap day must be valid: {clamped_low:?}"
        );
        assert_eq!(clamped_low.format_rfc3339_utc(), "0001-02-28T00:00:00Z");

        let in_range_leap = UtcTimestamp {
            day: 29,
            hour: 23,
            millisecond: 999,
            minute: 59,
            month: 2,
            second: 59,
            year: 2024,
        };
        let preserved = NomUtcTimestamp::from_utc_timestamp_clamped(in_range_leap);
        assert!(preserved.is_valid());
        assert_eq!(preserved.format_rfc3339_utc(), "2024-02-29T23:59:59Z");
    }

    #[test]
    fn advance_rejects_invalid_nom_timestamps_per_nom_sync_004() {
        let valid = NomUtcTimestamp::parse_strict("2026-01-01T00:00:00Z").expect("valid");
        let invalid_leap = NomUtcTimestamp {
            day: 29,
            hour: 0,
            minute: 0,
            month: 2,
            second: 0,
            year: 2026,
        };
        let invalid_year_high = NomUtcTimestamp {
            day: 1,
            hour: 0,
            minute: 0,
            month: 1,
            second: 0,
            year: 10_000,
        };
        let invalid_year_zero = NomUtcTimestamp {
            day: 31,
            hour: 23,
            minute: 59,
            month: 12,
            second: 59,
            year: 0,
        };
        let invalid_february_30 = NomUtcTimestamp {
            day: 30,
            hour: 0,
            minute: 0,
            month: 2,
            second: 0,
            year: 2026,
        };
        let invalid_second = NomUtcTimestamp {
            day: 1,
            hour: 0,
            minute: 0,
            month: 1,
            second: 60,
            year: 2026,
        };

        for invalid in [
            invalid_leap,
            invalid_year_high,
            invalid_year_zero,
            invalid_february_30,
            invalid_second,
        ] {
            assert_eq!(
                NomUtcTimestamp::advance_for_mutation(valid, invalid),
                None,
                "advance_for_mutation must reject invalid now `{invalid:?}`"
            );
            assert_eq!(
                NomUtcTimestamp::advance_for_mutation(invalid, valid),
                None,
                "advance_for_mutation must reject invalid previous `{invalid:?}`"
            );
            assert_eq!(
                invalid.advance_one_second(),
                None,
                "advance_one_second must reject invalid timestamp `{invalid:?}`"
            );
        }
    }

    #[test]
    fn write_ascii_to_appends_exact_twenty_byte_timestamp_without_truncating_prefix() {
        let timestamp =
            NomUtcTimestamp::parse_strict("2026-04-09T07:08:09Z").expect("valid timestamp");
        let mut output = String::from("ts=");
        timestamp.write_ascii_to(&mut output);
        assert_eq!(output, "ts=2026-04-09T07:08:09Z");

        let min_ts = NomUtcTimestamp::parse_strict("0001-01-01T00:00:00Z").expect("min valid");
        let max_ts = NomUtcTimestamp::parse_strict("9999-12-31T23:59:59Z").expect("max valid");
        let mut combined = String::with_capacity(NOM_UTC_TIMESTAMP_LEN * 2 + 1);
        min_ts.write_ascii_to(&mut combined);
        combined.push(' ');
        max_ts.write_ascii_to(&mut combined);
        assert_eq!(combined, "0001-01-01T00:00:00Z 9999-12-31T23:59:59Z");
    }
}
