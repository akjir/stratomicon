// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `std` UTC ISO-8601 timestamp formatting and Gregorian civil calendar arithmetic.

use std::time::{SystemTime, UNIX_EPOCH};

/// Number of days in one 400-year Gregorian cycle.
const DAYS_PER_ERA: i64 = 146_097;

/// Offset shifting Unix epoch (`1970-01-01`) to March 1 of proleptic year `0000`.
const EPOCH_TO_CIVIL_OFFSET_DAYS: i64 = 719_468;

/// Number of milliseconds in one 24-hour UTC day.
const MILLIS_PER_DAY: u64 = 86_400_000;

/// Number of milliseconds in one hour.
const MILLIS_PER_HOUR: u64 = 3_600_000;

/// Number of milliseconds in one minute.
const MILLIS_PER_MINUTE: u64 = 60_000;

/// Number of milliseconds in one second.
const MILLIS_PER_SECOND: u64 = 1_000;

/// Broken-down UTC timestamp with millisecond precision.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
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
        let (year, month, day) = civil_from_days(days);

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

    /// Returns whole days since `1970-01-01` for this timestamp's UTC calendar date.
    #[must_use]
    pub fn days_since_epoch(&self) -> i64 {
        days_from_civil(self.year, self.month, self.day)
    }

    /// Formats the UTC calendar date as `YYYY-MM-DD`.
    #[must_use]
    pub fn format_date(&self) -> String {
        format!("{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }

    /// Formats the UTC timestamp as ISO-8601 `YYYY-MM-DDTHH:MM:SS.mmmZ`.
    #[must_use]
    pub fn format_iso8601(&self) -> String {
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            self.year, self.month, self.day, self.hour, self.minute, self.second, self.millisecond
        )
    }
}

/// Converts days since `1970-01-01` into a proleptic Gregorian `(year, month, day)` triple.
#[must_use]
pub fn civil_from_days(days_since_epoch: i64) -> (i32, u8, u8) {
    let shifted = days_since_epoch.saturating_add(EPOCH_TO_CIVIL_OFFSET_DAYS);
    let era = shifted.div_euclid(DAYS_PER_ERA);
    let day_of_era = shifted.rem_euclid(DAYS_PER_ERA);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let raw_year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let march_month = (5 * day_of_year + 2) / 153;
    let day_value = day_of_year - (153 * march_month + 2) / 5 + 1;
    let month_value = if march_month < 10 {
        march_month + 3
    } else {
        march_month - 9
    };
    let adjusted_year = if month_value <= 2 {
        raw_year + 1
    } else {
        raw_year
    };

    let year = i32::try_from(adjusted_year).unwrap_or(1970);
    let month = u8::try_from(month_value).unwrap_or(1);
    let day = u8::try_from(day_value).unwrap_or(1);
    (year, month, day)
}

/// Converts a proleptic Gregorian `(year, month, day)` triple into days since `1970-01-01`.
#[must_use]
pub fn days_from_civil(year: i32, month: u8, day: u8) -> i64 {
    let adjusted_year = i64::from(year) - i64::from(month <= 2);
    let era = adjusted_year.div_euclid(400);
    let year_of_era = adjusted_year.rem_euclid(400);
    let month_i64 = i64::from(month);
    let march_month = if month_i64 > 2 {
        month_i64 - 3
    } else {
        month_i64 + 9
    };
    let day_of_year = (153 * march_month + 2) / 5 + i64::from(day) - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * DAYS_PER_ERA + day_of_era - EPOCH_TO_CIVIL_OFFSET_DAYS
}

/// Parses a strict `YYYY-MM-DD` UTC calendar date and returns whole days since `1970-01-01`.
#[must_use]
pub fn parse_utc_date_days(raw_date: &str) -> Option<i64> {
    let bytes = raw_date.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year = parse_exact_digits(&raw_date[0..4])?;
    let month = u8::try_from(parse_exact_digits(&raw_date[5..7])?).ok()?;
    let day = u8::try_from(parse_exact_digits(&raw_date[8..10])?).ok()?;

    if !(1..=12).contains(&month) {
        return None;
    }
    let max_day = days_in_month(year, month);
    if day < 1 || day > max_day {
        return None;
    }
    Some(days_from_civil(year, month, day))
}

/// Returns the exact number of calendar days in `(year, month)` under the Gregorian calendar.
const fn days_in_month(year: i32, month: u8) -> u8 {
    match month {
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 31,
    }
}

/// Returns true when `year` is a Gregorian leap year.
const fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

/// Parses an ASCII digit-only slice into a non-negative `i32`.
fn parse_exact_digits(slice: &str) -> Option<i32> {
    if slice.is_empty() || !slice.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    slice.parse::<i32>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_timestamp_formats_epoch_leap_days_and_known_dates() {
        let epoch = UtcTimestamp::from_unix_millis(0);
        assert_eq!(epoch.format_iso8601(), "1970-01-01T00:00:00.000Z");
        assert_eq!(epoch.format_date(), "1970-01-01");
        assert_eq!(epoch.days_since_epoch(), 0);

        // 2024-02-29T23:59:59.987Z (leap year)
        let leap_days = days_from_civil(2024, 2, 29);
        assert_eq!(civil_from_days(leap_days), (2024, 2, 29));
        let leap_millis =
            u64::try_from(leap_days).expect("positive days") * 86_400_000 + 86_399_987;
        let leap = UtcTimestamp::from_unix_millis(leap_millis);
        assert_eq!(leap.format_iso8601(), "2024-02-29T23:59:59.987Z");
        assert_eq!(leap.format_date(), "2024-02-29");

        // 2026-11-28T10:20:44.123Z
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
    fn parse_utc_date_days_validates_calendar_bounds_and_leap_years() {
        assert_eq!(parse_utc_date_days("1970-01-01"), Some(0));
        assert_eq!(
            parse_utc_date_days("2024-02-29"),
            Some(days_from_civil(2024, 2, 29))
        );
        assert_eq!(
            parse_utc_date_days("2000-02-29"),
            Some(days_from_civil(2000, 2, 29))
        );

        let invalid = [
            "",
            "2026-1-01",
            "2026-13-01",
            "2026-00-10",
            "2026-02-29",
            "1900-02-29",
            "2026-04-31",
            "2026-01-00",
            "2026/01/01",
            "abcd-ef-gh",
        ];
        for candidate in invalid {
            assert_eq!(
                parse_utc_date_days(candidate),
                None,
                "expected invalid date `{candidate}`"
            );
        }
    }
}
