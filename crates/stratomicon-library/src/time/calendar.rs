// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Proleptic Gregorian civil calendar math, date validation, and shared UTC ASCII codec helpers.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::time::{SystemTime, UNIX_EPOCH};

/// Exact ASCII byte length of a `STRAT-RULESET` proleptic Gregorian date (`YYYY-MM-DD`).
pub const NOM_DATE_LEN: usize = 10;

/// Exact ASCII byte length of a `NOM Base 1.0.0` UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
pub const NOM_UTC_TIMESTAMP_LEN: usize = 20;

/// Number of uniform seconds in one 24-hour UTC day (`NOM-TYPE-001`, no leap seconds).
pub const SECONDS_PER_DAY: i64 = 86_400;

/// Exact ASCII byte length of a `YYYY-MM-DDTHH:MM:SS` date-time prefix.
pub(crate) const YMD_HMS_PREFIX_LEN: usize = 19;

/// Number of days in one 400-year Gregorian cycle.
const DAYS_PER_ERA: i64 = 146_097;

/// Offset shifting Unix epoch (`1970-01-01`) to March 1 of proleptic year `0000`.
const EPOCH_TO_CIVIL_OFFSET_DAYS: i64 = 719_468;

/// Typed error returned when parsing a [`crate::time::NomUtcTimestamp`] or
/// [`crate::time::UtcTimestamp`] string fails.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParseTimestampError {
    /// Input does not match the required fixed-width UTC timestamp syntax or delimiters.
    InvalidFormat,
    /// Parsed calendar date or clock component falls outside valid bounds.
    OutOfRange,
}

impl Display for ParseTimestampError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::InvalidFormat => formatter.write_str("invalid UTC timestamp format"),
            Self::OutOfRange => formatter.write_str("UTC timestamp component out of range"),
        }
    }
}

impl Error for ParseTimestampError {}

/// Validated `YYYY-MM-DDTHH:MM:SS` components shared by second and millisecond UTC parsers.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct ParsedYmdHms {
    /// Day of month (`1..=days_in_month(year, month)`).
    pub(crate) day: u8,
    /// Hour of day (`0..=23`).
    pub(crate) hour: u8,
    /// Minute within hour (`0..=59`).
    pub(crate) minute: u8,
    /// Month of year (`1..=12`).
    pub(crate) month: u8,
    /// Second within minute (`0..=59`).
    pub(crate) second: u8,
    /// Proleptic Gregorian year (`0..=9999`).
    pub(crate) year: i32,
}

/// Converts days since `1970-01-01` into a proleptic Gregorian `(year, month, day)` triple,
/// clamping out-of-range `i32` years monotonically to `(i32::MIN, 1, 1)` or `(i32::MAX, 12, 31)`.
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

    if adjusted_year > i64::from(i32::MAX) {
        return (i32::MAX, 12, 31);
    }
    if adjusted_year < i64::from(i32::MIN) {
        return (i32::MIN, 1, 1);
    }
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
    let month_value = i64::from(month);
    let march_month = if month_value > 2 {
        month_value - 3
    } else {
        month_value + 9
    };
    let day_of_year = (153 * march_month + 2) / 5 + i64::from(day) - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * DAYS_PER_ERA + day_of_era - EPOCH_TO_CIVIL_OFFSET_DAYS
}

/// Returns true when `raw_date` is a strict 10-byte proleptic Gregorian date (`0001-01-01..=9999-12-31`).
#[must_use]
pub fn is_valid_nom_date(raw_date: &str) -> bool {
    let Some((year, _, _)) = parse_calendar_date(raw_date) else {
        return false;
    };
    (1..=9_999).contains(&year)
}

/// Parses a strict `YYYY-MM-DD` UTC calendar date and returns whole days since `1970-01-01`.
#[must_use]
pub fn parse_utc_date_days(raw_date: &str) -> Option<i64> {
    let (year, month, day) = parse_calendar_date(raw_date)?;
    Some(days_from_civil(year, month, day))
}

/// Converts a [`SystemTime`] into signed Unix epoch milliseconds, returning `None` on overflow.
#[must_use]
pub fn system_time_to_unix_ms(time: SystemTime) -> Option<i64> {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).ok(),
        Err(error) => {
            let raw_millis = error.duration().as_millis();
            if raw_millis == u128::from(i64::MIN.unsigned_abs()) {
                Some(i64::MIN)
            } else {
                i64::try_from(raw_millis).ok()?.checked_neg()
            }
        }
    }
}

/// Returns the exact number of calendar days in `(year, month)` under the Gregorian calendar.
pub(crate) const fn days_in_month(year: i32, month: u8) -> u8 {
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

/// Formats standard-width `YYYY-MM-DD` fields into a stack-allocated 10-byte ASCII buffer.
pub(crate) const fn format_date_ascii(year: u16, month: u8, day: u8) -> Option<[u8; NOM_DATE_LEN]> {
    if year > 9_999 || month > 99 || day > 99 {
        return None;
    }
    let [year_thousands, year_hundreds, year_tens, year_ones] = four_ascii_digits(year);
    let [month_tens, month_ones] = two_ascii_digits(month);
    let [day_tens, day_ones] = two_ascii_digits(day);
    Some([
        year_thousands,
        year_hundreds,
        year_tens,
        year_ones,
        b'-',
        month_tens,
        month_ones,
        b'-',
        day_tens,
        day_ones,
    ])
}

/// Formats standard-width `YYYY-MM-DDTHH:MM:SS` fields into a stack-allocated 19-byte ASCII buffer.
pub(crate) const fn format_ymd_hms_ascii(
    year: u16,
    month: u8,
    day: u8,
    hour: u8,
    minute: u8,
    second: u8,
) -> Option<[u8; YMD_HMS_PREFIX_LEN]> {
    if year > 9_999 || month > 99 || day > 99 || hour > 99 || minute > 99 || second > 99 {
        return None;
    }
    let [year_thousands, year_hundreds, year_tens, year_ones] = four_ascii_digits(year);
    let [month_tens, month_ones] = two_ascii_digits(month);
    let [day_tens, day_ones] = two_ascii_digits(day);
    let [hour_tens, hour_ones] = two_ascii_digits(hour);
    let [minute_tens, minute_ones] = two_ascii_digits(minute);
    let [second_tens, second_ones] = two_ascii_digits(second);
    Some([
        year_thousands,
        year_hundreds,
        year_tens,
        year_ones,
        b'-',
        month_tens,
        month_ones,
        b'-',
        day_tens,
        day_ones,
        b'T',
        hour_tens,
        hour_ones,
        b':',
        minute_tens,
        minute_ones,
        b':',
        second_tens,
        second_ones,
    ])
}

/// Parses a non-empty ASCII digit-only byte slice into a non-negative `i32` in a single pass.
pub(crate) fn parse_exact_digits(bytes: &[u8]) -> Option<i32> {
    if bytes.is_empty() {
        return None;
    }
    let mut value: i32 = 0;
    for &byte in bytes {
        if !byte.is_ascii_digit() {
            return None;
        }
        let digit = i32::from(byte - b'0');
        value = value.checked_mul(10)?.checked_add(digit)?;
    }
    Some(value)
}

/// Parses a strict 19-byte `YYYY-MM-DDTHH:MM:SS` prefix and validates Gregorian calendar and clock bounds.
pub(crate) fn parse_ymd_hms(bytes: &[u8]) -> Result<ParsedYmdHms, ParseTimestampError> {
    if bytes.len() != YMD_HMS_PREFIX_LEN
        || bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || bytes.get(10) != Some(&b'T')
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return Err(ParseTimestampError::InvalidFormat);
    }

    let year = bytes
        .get(0..4)
        .and_then(parse_exact_digits)
        .ok_or(ParseTimestampError::InvalidFormat)?;
    let month_value = bytes
        .get(5..7)
        .and_then(parse_exact_digits)
        .ok_or(ParseTimestampError::InvalidFormat)?;
    let day_value = bytes
        .get(8..10)
        .and_then(parse_exact_digits)
        .ok_or(ParseTimestampError::InvalidFormat)?;
    let hour_value = bytes
        .get(11..13)
        .and_then(parse_exact_digits)
        .ok_or(ParseTimestampError::InvalidFormat)?;
    let minute_value = bytes
        .get(14..16)
        .and_then(parse_exact_digits)
        .ok_or(ParseTimestampError::InvalidFormat)?;
    let second_value = bytes
        .get(17..19)
        .and_then(parse_exact_digits)
        .ok_or(ParseTimestampError::InvalidFormat)?;

    if !(1..=12).contains(&month_value) {
        return Err(ParseTimestampError::OutOfRange);
    }
    let month = u8::try_from(month_value).map_err(|_| ParseTimestampError::OutOfRange)?;
    let day = u8::try_from(day_value).map_err(|_| ParseTimestampError::OutOfRange)?;
    let hour = u8::try_from(hour_value).map_err(|_| ParseTimestampError::OutOfRange)?;
    let minute = u8::try_from(minute_value).map_err(|_| ParseTimestampError::OutOfRange)?;
    let second = u8::try_from(second_value).map_err(|_| ParseTimestampError::OutOfRange)?;

    let max_day = days_in_month(year, month);
    if day < 1 || day > max_day || hour > 23 || minute > 59 || second > 59 {
        return Err(ParseTimestampError::OutOfRange);
    }

    Ok(ParsedYmdHms {
        day,
        hour,
        minute,
        month,
        second,
        year,
    })
}

/// Formats a 3-digit decimal integer (`0..=999`) into ASCII digit bytes.
pub(crate) const fn three_ascii_digits(value: u16) -> [u8; 3] {
    [
        ascii_digit((value / 100) % 10),
        ascii_digit((value / 10) % 10),
        ascii_digit(value % 10),
    ]
}

/// Converts a single decimal digit (`0..=9`) into its ASCII byte.
const fn ascii_digit(digit: u16) -> u8 {
    match digit {
        0 => b'0',
        1 => b'1',
        2 => b'2',
        3 => b'3',
        4 => b'4',
        5 => b'5',
        6 => b'6',
        7 => b'7',
        8 => b'8',
        _ => b'9',
    }
}

/// Formats a 4-digit decimal integer (`0..=9999`) into ASCII digit bytes.
const fn four_ascii_digits(value: u16) -> [u8; 4] {
    [
        ascii_digit((value / 1_000) % 10),
        ascii_digit((value / 100) % 10),
        ascii_digit((value / 10) % 10),
        ascii_digit(value % 10),
    ]
}

/// Returns true when `year` is a Gregorian leap year.
const fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

/// Parses a strict 10-byte `YYYY-MM-DD` calendar date into `(year, month, day)`.
fn parse_calendar_date(raw_date: &str) -> Option<(i32, u8, u8)> {
    let bytes = raw_date.as_bytes();
    if bytes.len() != NOM_DATE_LEN || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let year = bytes.get(0..4).and_then(parse_exact_digits)?;
    let month = u8::try_from(bytes.get(5..7).and_then(parse_exact_digits)?).ok()?;
    let day = u8::try_from(bytes.get(8..10).and_then(parse_exact_digits)?).ok()?;

    if !(1..=12).contains(&month) {
        return None;
    }
    let max_day = days_in_month(year, month);
    if day < 1 || day > max_day {
        return None;
    }
    Some((year, month, day))
}

/// Formats a 2-digit decimal integer (`0..=99`) into ASCII digit bytes.
const fn two_ascii_digits(value: u8) -> [u8; 2] {
    [b'0' + (value / 10) % 10, b'0' + (value % 10)]
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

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

    #[test]
    fn parse_timestamp_error_reports_display_and_no_source() {
        assert_ne!(ParseTimestampError::InvalidFormat.to_string(), "");
        assert_ne!(ParseTimestampError::OutOfRange.to_string(), "");
        let error_ref: &dyn Error = &ParseTimestampError::InvalidFormat;
        assert!(error_ref.source().is_none());
    }

    #[test]
    fn civil_from_days_overflow_clamps_monotonically_to_valid_calendar_dates() {
        let max_days = days_from_civil(i32::MAX, 12, 31);
        assert_eq!(civil_from_days(max_days), (i32::MAX, 12, 31));
        assert_eq!(civil_from_days(max_days + 1), (i32::MAX, 12, 31));

        let (overflow_year, overflow_month, overflow_day) = civil_from_days(max_days + 60);
        assert_eq!(
            (overflow_year, overflow_month, overflow_day),
            (i32::MAX, 12, 31),
            "year overflow past i32::MAX must clamp to (i32::MAX, 12, 31)"
        );
        assert!(overflow_day <= days_in_month(overflow_year, overflow_month));
        assert_eq!(civil_from_days(i64::MAX), (i32::MAX, 12, 31));

        let min_days = days_from_civil(i32::MIN, 1, 1);
        assert_eq!(civil_from_days(min_days), (i32::MIN, 1, 1));
        assert_eq!(civil_from_days(min_days - 1), (i32::MIN, 1, 1));
        assert_eq!(civil_from_days(i64::MIN), (i32::MIN, 1, 1));
    }

    #[test]
    fn system_time_to_unix_ms_handles_exact_i64_min_boundary() {
        let minimum_abs_ms = i64::MIN.unsigned_abs();
        if let Some(minimum_time) = UNIX_EPOCH.checked_sub(Duration::from_millis(minimum_abs_ms)) {
            assert_eq!(
                system_time_to_unix_ms(minimum_time),
                Some(i64::MIN),
                "exact i64::MIN pre-epoch SystemTime must convert without overflow"
            );
        }
        if let Some(underflow_time) =
            UNIX_EPOCH.checked_sub(Duration::from_millis(minimum_abs_ms + 1))
        {
            assert_eq!(
                system_time_to_unix_ms(underflow_time),
                None,
                "pre-epoch SystemTime below i64::MIN must return None"
            );
        }
        let maximum_ms = u64::try_from(i64::MAX).expect("i64::MAX fits in u64");
        if let Some(maximum_time) = UNIX_EPOCH.checked_add(Duration::from_millis(maximum_ms)) {
            assert_eq!(system_time_to_unix_ms(maximum_time), Some(i64::MAX));
        }
        if let Some(overflow_time) = UNIX_EPOCH.checked_add(Duration::from_millis(maximum_ms + 1)) {
            assert_eq!(system_time_to_unix_ms(overflow_time), None);
        }
    }
}
