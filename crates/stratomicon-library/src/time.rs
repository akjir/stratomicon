// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `std` UTC ISO-8601 timestamp formatting and Gregorian civil calendar arithmetic.

use std::fmt::{Display, Formatter, Result as FmtResult};
use std::time::{SystemTime, UNIX_EPOCH};

/// Number of days in one 400-year Gregorian cycle.
const DAYS_PER_ERA: i64 = 146_097;

/// Offset shifting Unix epoch (`1970-01-01`) to March 1 of proleptic year `0000`.
const EPOCH_TO_CIVIL_OFFSET_DAYS: i64 = 719_468;

/// Maximum `NOM Base 1.0.0` UTC timestamp (`9999-12-31T23:59:59Z`) in seconds relative to `1970-01-01T00:00:00Z`.
const MAX_NOM_UTC_SECONDS: i64 = 253_402_300_799;

/// Number of milliseconds in one 24-hour UTC day.
const MILLIS_PER_DAY: u64 = 86_400_000;

/// Number of milliseconds in one hour.
const MILLIS_PER_HOUR: u64 = 3_600_000;

/// Number of milliseconds in one minute.
const MILLIS_PER_MINUTE: u64 = 60_000;

/// Number of milliseconds in one second.
const MILLIS_PER_SECOND: u64 = 1_000;

/// Minimum `NOM Base 1.0.0` UTC timestamp (`0001-01-01T00:00:00Z`) in seconds relative to `1970-01-01T00:00:00Z`.
const MIN_NOM_UTC_SECONDS: i64 = -62_135_596_800;

/// Exact ASCII byte length of a `STRAT-RULESET` proleptic Gregorian date (`YYYY-MM-DD`).
pub const NOM_DATE_LEN: usize = 10;

/// Exact ASCII byte length of a `NOM Base 1.0.0` UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
pub const NOM_UTC_TIMESTAMP_LEN: usize = 20;

/// Number of uniform seconds in one 24-hour UTC day (`NOM-TYPE-001`, no leap seconds).
pub const SECONDS_PER_DAY: i64 = 86_400;

/// Strict `NOM Base 1.0.0` second-precision proleptic Gregorian UTC timestamp (`0001..=9999`).
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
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
    /// Converts signed UTC seconds relative to `1970-01-01T00:00:00Z` into a [`NomUtcTimestamp`].
    #[must_use]
    pub fn from_utc_seconds(utc_seconds: i64) -> Option<Self> {
        if !(MIN_NOM_UTC_SECONDS..=MAX_NOM_UTC_SECONDS).contains(&utc_seconds) {
            return None;
        }
        let days = utc_seconds.div_euclid(SECONDS_PER_DAY);
        let seconds_in_day = utc_seconds.rem_euclid(SECONDS_PER_DAY);
        let (year_i32, month, day) = civil_from_days(days);
        let year = u16::try_from(year_i32).ok()?;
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

    /// Captures the current system wall-clock UTC instant clamped into `0001..=9999`.
    #[must_use]
    pub fn now() -> Self {
        let current = UtcTimestamp::now();
        let clamped_year = current.year.clamp(1, 9_999);
        let year = u16::try_from(clamped_year).unwrap_or(1970);
        Self {
            day: current.day,
            hour: current.hour,
            minute: current.minute,
            month: current.month,
            second: current.second,
            year,
        }
    }

    /// Parses a strict `NOM Base 1.0.0` 20-byte `YYYY-MM-DDTHH:MM:SSZ` UTC timestamp (`NOM-TYPE-001`).
    #[must_use]
    pub fn parse_strict(raw: &str) -> Option<Self> {
        let bytes = raw.as_bytes();
        if bytes.len() != NOM_UTC_TIMESTAMP_LEN {
            return None;
        }
        if bytes[4] != b'-'
            || bytes[7] != b'-'
            || bytes[10] != b'T'
            || bytes[13] != b':'
            || bytes[16] != b':'
            || bytes[19] != b'Z'
        {
            return None;
        }

        let year_i32 = parse_exact_digits(&raw[0..4])?;
        if !(1..=9_999).contains(&year_i32) {
            return None;
        }
        let year = u16::try_from(year_i32).ok()?;
        let month = u8::try_from(parse_exact_digits(&raw[5..7])?).ok()?;
        let day = u8::try_from(parse_exact_digits(&raw[8..10])?).ok()?;
        let hour = u8::try_from(parse_exact_digits(&raw[11..13])?).ok()?;
        let minute = u8::try_from(parse_exact_digits(&raw[14..16])?).ok()?;
        let second = u8::try_from(parse_exact_digits(&raw[17..19])?).ok()?;

        if !(1..=12).contains(&month) {
            return None;
        }
        let max_day = days_in_month(year_i32, month);
        if day < 1 || day > max_day || hour > 23 || minute > 59 || second > 59 {
            return None;
        }

        Some(Self {
            day,
            hour,
            minute,
            month,
            second,
            year,
        })
    }

    /// Computes `max(now, previous + 1 second)` per `NOM-SYNC-005`, returning `None` on overflow.
    #[must_use]
    pub fn advance_for_mutation(previous: Self, now: Self) -> Option<Self> {
        let bumped = previous.advance_one_second()?;
        if now.to_utc_seconds() >= bumped.to_utc_seconds() {
            Some(now)
        } else {
            Some(bumped)
        }
    }

    /// Advances this timestamp by exactly one uniform UTC second (`NOM-SYNC-004`), returning `None` on overflow.
    #[must_use]
    pub fn advance_one_second(self) -> Option<Self> {
        let next = self.to_utc_seconds().checked_add(1)?;
        Self::from_utc_seconds(next)
    }

    /// Formats this timestamp as exact 20-byte `YYYY-MM-DDTHH:MM:SSZ`.
    #[must_use]
    pub fn format_rfc3339_utc(self) -> String {
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
            self.year, self.month, self.day, self.hour, self.minute, self.second
        )
    }

    /// Returns exact signed UTC seconds relative to `1970-01-01T00:00:00Z` on uniform `86_400`-second days.
    #[must_use]
    pub fn to_utc_seconds(self) -> i64 {
        let days = days_from_civil(i32::from(self.year), self.month, self.day);
        let time_seconds =
            i64::from(self.hour) * 3_600 + i64::from(self.minute) * 60 + i64::from(self.second);
        days * SECONDS_PER_DAY + time_seconds
    }
}

impl Display for NomUtcTimestamp {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        write!(
            formatter,
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
            self.year, self.month, self.day, self.hour, self.minute, self.second
        )
    }
}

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

/// Returns true when `raw_date` is a strict 10-byte proleptic Gregorian date (`0001-01-01..=9999-12-31`).
#[must_use]
pub fn is_valid_nom_date(raw_date: &str) -> bool {
    let bytes = raw_date.as_bytes();
    if bytes.len() != NOM_DATE_LEN || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let Some(year) = parse_exact_digits(&raw_date[0..4]) else {
        return false;
    };
    if !(1..=9_999).contains(&year) {
        return false;
    }
    let Some(month_i32) = parse_exact_digits(&raw_date[5..7]) else {
        return false;
    };
    let Some(day_i32) = parse_exact_digits(&raw_date[8..10]) else {
        return false;
    };
    let (Ok(month), Ok(day)) = (u8::try_from(month_i32), u8::try_from(day_i32)) else {
        return false;
    };
    if !(1..=12).contains(&month) {
        return false;
    }
    let max_day = days_in_month(year, month);
    day >= 1 && day <= max_day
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

/// Converts a [`SystemTime`] into signed Unix epoch milliseconds, returning `None` on overflow.
#[must_use]
pub fn system_time_to_unix_ms(time: SystemTime) -> Option<i64> {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).ok(),
        Err(error) => {
            let millis = i64::try_from(error.duration().as_millis()).ok()?;
            millis.checked_neg()
        }
    }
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

    #[test]
    fn nom_utc_timestamp_enforces_strict_bounds_leap_years_and_advancement() {
        let min_ts = NomUtcTimestamp::parse_strict("0001-01-01T00:00:00Z").expect("min valid");
        assert_eq!(min_ts.to_utc_seconds(), MIN_NOM_UTC_SECONDS);
        assert_eq!(
            NomUtcTimestamp::from_utc_seconds(MIN_NOM_UTC_SECONDS),
            Some(min_ts)
        );
        assert_eq!(min_ts.format_rfc3339_utc(), "0001-01-01T00:00:00Z");

        let max_ts = NomUtcTimestamp::parse_strict("9999-12-31T23:59:59Z").expect("max valid");
        assert_eq!(max_ts.to_utc_seconds(), MAX_NOM_UTC_SECONDS);
        assert_eq!(
            NomUtcTimestamp::from_utc_seconds(MAX_NOM_UTC_SECONDS),
            Some(max_ts)
        );
        assert_eq!(max_ts.advance_one_second(), None);

        let sample = NomUtcTimestamp::parse_strict("2024-02-29T23:59:59Z").expect("leap instant");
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
    fn nom_date_enforces_proleptic_gregorian_bounds_and_leap_years() {
        for valid in [
            "0001-01-01",
            "1970-01-01",
            "2000-02-29",
            "2024-02-29",
            "2026-12-05",
            "9999-12-31",
        ] {
            assert!(is_valid_nom_date(valid), "expected valid date `{valid}`");
        }
        for invalid in [
            "",
            "0000-01-01",
            "0000-12-31",
            "1900-02-29",
            "2026-02-29",
            "2026-04-31",
            "2026-00-10",
            "2026-13-01",
            "2026-01-00",
            "2026-1-01",
            "2026/01/01",
            "2026-01-01T00:00:00Z",
        ] {
            assert!(
                !is_valid_nom_date(invalid),
                "expected invalid date `{invalid}`"
            );
        }
    }
}
