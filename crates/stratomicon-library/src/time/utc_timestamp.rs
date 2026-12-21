// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Millisecond-precision UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS.mmmZ`).

use std::cmp::Ordering;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::str::FromStr;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::time::calendar::{self, ParseTimestampError, NOM_DATE_LEN, YMD_HMS_PREFIX_LEN};

/// Number of milliseconds in one 24-hour UTC day.
const MILLIS_PER_DAY: u64 = 86_400_000;

/// Number of milliseconds in one hour.
const MILLIS_PER_HOUR: u64 = 3_600_000;

/// Number of milliseconds in one minute.
const MILLIS_PER_MINUTE: u64 = 60_000;

/// Number of milliseconds in one second.
const MILLIS_PER_SECOND: u64 = 1_000;

/// Exact ASCII byte length of an ISO-8601 millisecond UTC timestamp (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
const UTC_ISO8601_LEN: usize = 24;

/// Broken-down UTC timestamp with millisecond precision.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct UtcTimestamp {
    /// Day of month (`1..=31`).
    pub day: u8,
    /// Hour of day (`0..=23`).
    pub hour: u8,
    /// Millisecond within second (`0..=999`).
    pub millisecond: u16,
    /// Minute within hour (`0..=59`).
    pub minute: u8,
    /// Month of year (`1..=12`).
    pub month: u8,
    /// Second within minute (`0..=59`).
    pub second: u8,
    /// Gregorian calendar year.
    pub year: i32,
}

impl UtcTimestamp {
    /// Returns whole days since `1970-01-01` for this timestamp's UTC calendar date.
    #[must_use]
    pub fn days_since_epoch(&self) -> i64 {
        calendar::days_from_civil(self.year, self.month, self.day)
    }

    /// Formats the UTC calendar date as `YYYY-MM-DD`.
    #[must_use]
    pub fn format_date(&self) -> String {
        if let Some(buffer) = self.to_date_ascii_buffer() {
            if let Ok(formatted) = std::str::from_utf8(&buffer) {
                return formatted.to_owned();
            }
        }
        format!("{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }

    /// Formats the UTC timestamp as ISO-8601 `YYYY-MM-DDTHH:MM:SS.mmmZ`.
    #[must_use]
    pub fn format_iso8601(&self) -> String {
        if let Some(buffer) = self.to_iso8601_ascii_buffer() {
            if let Ok(formatted) = std::str::from_utf8(&buffer) {
                return formatted.to_owned();
            }
        }
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            self.year, self.month, self.day, self.hour, self.minute, self.second, self.millisecond
        )
    }

    /// Converts a [`SystemTime`] into a [`UtcTimestamp`], clamping pre-epoch values to `1970-01-01`.
    #[must_use]
    pub fn from_system_time(time: SystemTime) -> Self {
        let millis = time.duration_since(UNIX_EPOCH).map_or(0_u64, |duration| {
            u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
        });
        Self::from_unix_millis(millis)
    }

    /// Converts Unix epoch milliseconds into a [`UtcTimestamp`].
    #[must_use]
    pub fn from_unix_millis(unix_millis: u64) -> Self {
        let days = i64::try_from(unix_millis / MILLIS_PER_DAY).unwrap_or(i64::MAX);
        let millis_in_day = unix_millis % MILLIS_PER_DAY;
        let hour = u8::try_from(millis_in_day / MILLIS_PER_HOUR).unwrap_or(0);
        let after_hours = millis_in_day % MILLIS_PER_HOUR;
        let minute = u8::try_from(after_hours / MILLIS_PER_MINUTE).unwrap_or(0);
        let after_minutes = after_hours % MILLIS_PER_MINUTE;
        let second = u8::try_from(after_minutes / MILLIS_PER_SECOND).unwrap_or(0);
        let millisecond = u16::try_from(after_minutes % MILLIS_PER_SECOND).unwrap_or(0);
        let (year, month, day) = calendar::civil_from_days(days);

        Self {
            day,
            hour,
            millisecond,
            minute,
            month,
            second,
            year,
        }
    }

    /// Captures the current system wall-clock time as a [`UtcTimestamp`].
    #[must_use]
    pub fn now() -> Self {
        Self::from_system_time(SystemTime::now())
    }

    /// Formats standard-width date fields into a stack-allocated 10-byte ASCII buffer.
    fn to_date_ascii_buffer(self) -> Option<[u8; NOM_DATE_LEN]> {
        let year = u16::try_from(self.year).ok()?;
        calendar::format_date_ascii(year, self.month, self.day)
    }

    /// Formats standard-width ISO-8601 fields into a stack-allocated 24-byte ASCII buffer.
    fn to_iso8601_ascii_buffer(self) -> Option<[u8; UTC_ISO8601_LEN]> {
        if self.millisecond > 999 {
            return None;
        }
        let year = u16::try_from(self.year).ok()?;
        let prefix = calendar::format_ymd_hms_ascii(
            year,
            self.month,
            self.day,
            self.hour,
            self.minute,
            self.second,
        )?;
        let [milli_hundreds, milli_tens, milli_ones] =
            calendar::three_ascii_digits(self.millisecond);
        let mut buffer = [0_u8; UTC_ISO8601_LEN];
        buffer
            .get_mut(..YMD_HMS_PREFIX_LEN)?
            .copy_from_slice(&prefix);
        buffer.get_mut(YMD_HMS_PREFIX_LEN..)?.copy_from_slice(&[
            b'.',
            milli_hundreds,
            milli_tens,
            milli_ones,
            b'Z',
        ]);
        Some(buffer)
    }
}

impl Display for UtcTimestamp {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        if let Some(buffer) = self.to_iso8601_ascii_buffer() {
            if let Ok(formatted) = std::str::from_utf8(&buffer) {
                return formatter.write_str(formatted);
            }
        }
        write!(
            formatter,
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            self.year, self.month, self.day, self.hour, self.minute, self.second, self.millisecond
        )
    }
}

impl FromStr for UtcTimestamp {
    type Err = ParseTimestampError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        parse_utc_iso8601_timestamp(raw)
    }
}

impl Ord for UtcTimestamp {
    fn cmp(&self, other: &Self) -> Ordering {
        (
            self.year,
            self.month,
            self.day,
            self.hour,
            self.minute,
            self.second,
            self.millisecond,
        )
            .cmp(&(
                other.year,
                other.month,
                other.day,
                other.hour,
                other.minute,
                other.second,
                other.millisecond,
            ))
    }
}

impl PartialOrd for UtcTimestamp {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Parses a strict 24-byte `YYYY-MM-DDTHH:MM:SS.mmmZ` ISO-8601 timestamp with typed diagnostics.
fn parse_utc_iso8601_timestamp(raw: &str) -> Result<UtcTimestamp, ParseTimestampError> {
    let bytes = raw.as_bytes();
    if bytes.len() != UTC_ISO8601_LEN
        || bytes.get(19) != Some(&b'.')
        || bytes.get(23) != Some(&b'Z')
    {
        return Err(ParseTimestampError::InvalidFormat);
    }

    let millisecond_value = bytes
        .get(20..23)
        .and_then(calendar::parse_exact_digits)
        .ok_or(ParseTimestampError::InvalidFormat)?;
    let prefix = bytes
        .get(..YMD_HMS_PREFIX_LEN)
        .ok_or(ParseTimestampError::InvalidFormat)?;
    let parsed = calendar::parse_ymd_hms(prefix)?;
    let millisecond =
        u16::try_from(millisecond_value).map_err(|_| ParseTimestampError::OutOfRange)?;
    if millisecond > 999 {
        return Err(ParseTimestampError::OutOfRange);
    }

    Ok(UtcTimestamp {
        day: parsed.day,
        hour: parsed.hour,
        millisecond,
        minute: parsed.minute,
        month: parsed.month,
        second: parsed.second,
        year: parsed.year,
    })
}

#[cfg(test)]
mod tests {
    use crate::time::calendar::{civil_from_days, days_from_civil};

    use super::*;

    #[test]
    fn utc_timestamp_formats_epoch_leap_days_and_known_dates() {
        let epoch = UtcTimestamp::from_unix_millis(0);
        assert_eq!(epoch.format_iso8601(), "1970-01-01T00:00:00.000Z");
        assert_eq!(epoch.to_string(), "1970-01-01T00:00:00.000Z");
        assert_eq!(epoch.format_date(), "1970-01-01");
        assert_eq!(epoch.days_since_epoch(), 0);

        let leap_days = days_from_civil(2024, 2, 29);
        assert_eq!(civil_from_days(leap_days), (2024, 2, 29));
        let leap_millis =
            u64::try_from(leap_days).expect("positive days") * 86_400_000 + 86_399_987;
        let leap = UtcTimestamp::from_unix_millis(leap_millis);
        assert_eq!(leap.format_iso8601(), "2024-02-29T23:59:59.987Z");
        assert_eq!(leap.to_string(), "2024-02-29T23:59:59.987Z");
        assert_eq!(leap.format_date(), "2024-02-29");

        let target_days = days_from_civil(2026, 11, 28);
        assert_eq!(civil_from_days(target_days), (2026, 11, 28));
        let target_millis = u64::try_from(target_days).expect("positive") * 86_400_000
            + (10 * 3600 + 20 * 60 + 44) * 1000
            + 123;
        let target = UtcTimestamp::from_unix_millis(target_millis);
        assert_eq!(target.format_iso8601(), "2026-11-28T10:20:44.123Z");
        assert_eq!(target.format_date(), "2026-11-28");
    }

    #[test]
    fn utc_timestamp_orders_and_roundtrips_via_from_str_and_display() {
        let utc_earlier = UtcTimestamp {
            day: 31,
            hour: 23,
            millisecond: 999,
            minute: 59,
            month: 1,
            second: 59,
            year: 2026,
        };
        let utc_later = UtcTimestamp {
            day: 1,
            hour: 0,
            millisecond: 0,
            minute: 0,
            month: 2,
            second: 0,
            year: 2026,
        };
        assert!(utc_earlier < utc_later);

        let millis_low = UtcTimestamp {
            millisecond: 100,
            ..utc_later
        };
        let millis_high = UtcTimestamp {
            millisecond: 250,
            ..utc_later
        };
        assert!(millis_low < millis_high);

        let utc_parsed: UtcTimestamp = "2026-12-06T20:30:45.678Z".parse().expect("valid utc parse");
        assert_eq!(utc_parsed.to_string(), "2026-12-06T20:30:45.678Z");
        assert_eq!(utc_parsed.format_iso8601(), "2026-12-06T20:30:45.678Z");
        assert_eq!(
            "2026-02-29T00:00:00.000Z".parse::<UtcTimestamp>(),
            Err(ParseTimestampError::OutOfRange)
        );
        assert_eq!(
            "2026-02-29T00:00:00.abcZ".parse::<UtcTimestamp>(),
            Err(ParseTimestampError::InvalidFormat)
        );
        assert_eq!(
            "2026-12-06T20:30:45Z".parse::<UtcTimestamp>(),
            Err(ParseTimestampError::InvalidFormat)
        );
    }
}
