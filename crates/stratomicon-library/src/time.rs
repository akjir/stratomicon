// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `std` UTC ISO-8601 timestamp formatting and Gregorian civil calendar arithmetic.

use std::cmp::Ordering;
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::str::FromStr;
use std::time::{SystemTime, UNIX_EPOCH};

/// Exact ASCII byte length of a `STRAT-RULESET` proleptic Gregorian date (`YYYY-MM-DD`).
pub const NOM_DATE_LEN: usize = 10;

/// Exact ASCII byte length of a `NOM Base 1.0.0` UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
pub const NOM_UTC_TIMESTAMP_LEN: usize = 20;

/// Number of uniform seconds in one 24-hour UTC day (`NOM-TYPE-001`, no leap seconds).
pub const SECONDS_PER_DAY: i64 = 86_400;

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

/// Exact ASCII byte length of an ISO-8601 millisecond UTC timestamp (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
const UTC_ISO8601_LEN: usize = 24;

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
    /// Computes `max(now, previous + 1 second)` per `NOM-SYNC-005`, returning `None` on overflow.
    #[must_use]
    pub fn advance_for_mutation(previous: Self, now: Self) -> Option<Self> {
        let bumped = previous.advance_one_second()?;
        if now >= bumped {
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
        if let Some(buffer) = self.to_ascii_buffer() {
            if let Ok(formatted) = std::str::from_utf8(&buffer) {
                return formatted.to_owned();
            }
        }
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
            self.year, self.month, self.day, self.hour, self.minute, self.second
        )
    }

    /// Converts signed UTC seconds relative to `1970-01-01T00:00:00Z` into a [`NomUtcTimestamp`].
    #[must_use]
    pub fn from_utc_seconds(utc_seconds: i64) -> Option<Self> {
        if !(MIN_NOM_UTC_SECONDS..=MAX_NOM_UTC_SECONDS).contains(&utc_seconds) {
            return None;
        }
        let days = utc_seconds.div_euclid(SECONDS_PER_DAY);
        let seconds_in_day = utc_seconds.rem_euclid(SECONDS_PER_DAY);
        let (year_value, month, day) = civil_from_days(days);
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
        parse_nom_utc_timestamp(raw).ok()
    }

    /// Returns exact signed UTC seconds relative to `1970-01-01T00:00:00Z` on uniform `86_400`-second days.
    #[must_use]
    pub fn to_utc_seconds(self) -> i64 {
        let days = days_from_civil(i32::from(self.year), self.month, self.day);
        let time_seconds =
            i64::from(self.hour) * 3_600 + i64::from(self.minute) * 60 + i64::from(self.second);
        days * SECONDS_PER_DAY + time_seconds
    }

    /// Formats standard-width fields into a stack-allocated 20-byte ASCII buffer.
    const fn to_ascii_buffer(self) -> Option<[u8; NOM_UTC_TIMESTAMP_LEN]> {
        if self.year > 9_999
            || self.month > 99
            || self.day > 99
            || self.hour > 99
            || self.minute > 99
            || self.second > 99
        {
            return None;
        }
        let [year_thousands, year_hundreds, year_tens, year_ones] = four_ascii_digits(self.year);
        let [month_tens, month_ones] = two_ascii_digits(self.month);
        let [day_tens, day_ones] = two_ascii_digits(self.day);
        let [hour_tens, hour_ones] = two_ascii_digits(self.hour);
        let [minute_tens, minute_ones] = two_ascii_digits(self.minute);
        let [second_tens, second_ones] = two_ascii_digits(self.second);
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
            b'Z',
        ])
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

/// Typed error returned when parsing a [`NomUtcTimestamp`] or [`UtcTimestamp`] string fails.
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
        days_from_civil(self.year, self.month, self.day)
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

    /// Formats standard-width date fields into a stack-allocated 10-byte ASCII buffer.
    fn to_date_ascii_buffer(self) -> Option<[u8; NOM_DATE_LEN]> {
        if !(0..=9_999).contains(&self.year) || self.month > 99 || self.day > 99 {
            return None;
        }
        let year = u16::try_from(self.year).ok()?;
        let [year_thousands, year_hundreds, year_tens, year_ones] = four_ascii_digits(year);
        let [month_tens, month_ones] = two_ascii_digits(self.month);
        let [day_tens, day_ones] = two_ascii_digits(self.day);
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

    /// Formats standard-width ISO-8601 fields into a stack-allocated 24-byte ASCII buffer.
    fn to_iso8601_ascii_buffer(self) -> Option<[u8; UTC_ISO8601_LEN]> {
        if !(0..=9_999).contains(&self.year)
            || self.month > 99
            || self.day > 99
            || self.hour > 99
            || self.minute > 99
            || self.second > 99
            || self.millisecond > 999
        {
            return None;
        }
        let year = u16::try_from(self.year).ok()?;
        let [year_thousands, year_hundreds, year_tens, year_ones] = four_ascii_digits(year);
        let [month_tens, month_ones] = two_ascii_digits(self.month);
        let [day_tens, day_ones] = two_ascii_digits(self.day);
        let [hour_tens, hour_ones] = two_ascii_digits(self.hour);
        let [minute_tens, minute_ones] = two_ascii_digits(self.minute);
        let [second_tens, second_ones] = two_ascii_digits(self.second);
        let [milli_hundreds, milli_tens, milli_ones] = three_ascii_digits(self.millisecond);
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
            b'.',
            milli_hundreds,
            milli_tens,
            milli_ones,
            b'Z',
        ])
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
            let millis = i64::try_from(error.duration().as_millis()).ok()?;
            millis.checked_neg()
        }
    }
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

/// Parses a non-empty ASCII digit-only byte slice into a non-negative `i32` in a single pass.
fn parse_exact_digits(bytes: &[u8]) -> Option<i32> {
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

/// Parses a strict 20-byte `YYYY-MM-DDTHH:MM:SSZ` timestamp with typed error diagnostics.
fn parse_nom_utc_timestamp(raw: &str) -> Result<NomUtcTimestamp, ParseTimestampError> {
    let bytes = raw.as_bytes();
    if bytes.len() != NOM_UTC_TIMESTAMP_LEN
        || bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || bytes.get(10) != Some(&b'T')
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
        || bytes.get(19) != Some(&b'Z')
    {
        return Err(ParseTimestampError::InvalidFormat);
    }

    let year_value = bytes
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

    if !(1..=9_999).contains(&year_value) || !(1..=12).contains(&month_value) {
        return Err(ParseTimestampError::OutOfRange);
    }
    let year = u16::try_from(year_value).map_err(|_| ParseTimestampError::OutOfRange)?;
    let month = u8::try_from(month_value).map_err(|_| ParseTimestampError::OutOfRange)?;
    let day = u8::try_from(day_value).map_err(|_| ParseTimestampError::OutOfRange)?;
    let hour = u8::try_from(hour_value).map_err(|_| ParseTimestampError::OutOfRange)?;
    let minute = u8::try_from(minute_value).map_err(|_| ParseTimestampError::OutOfRange)?;
    let second = u8::try_from(second_value).map_err(|_| ParseTimestampError::OutOfRange)?;

    let max_day = days_in_month(year_value, month);
    if day < 1 || day > max_day || hour > 23 || minute > 59 || second > 59 {
        return Err(ParseTimestampError::OutOfRange);
    }

    Ok(NomUtcTimestamp {
        day,
        hour,
        minute,
        month,
        second,
        year,
    })
}

/// Parses a strict 24-byte `YYYY-MM-DDTHH:MM:SS.mmmZ` ISO-8601 timestamp with typed diagnostics.
fn parse_utc_iso8601_timestamp(raw: &str) -> Result<UtcTimestamp, ParseTimestampError> {
    let bytes = raw.as_bytes();
    if bytes.len() != UTC_ISO8601_LEN
        || bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || bytes.get(10) != Some(&b'T')
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
        || bytes.get(19) != Some(&b'.')
        || bytes.get(23) != Some(&b'Z')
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
    let millisecond_value = bytes
        .get(20..23)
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
    let millisecond =
        u16::try_from(millisecond_value).map_err(|_| ParseTimestampError::OutOfRange)?;

    let max_day = days_in_month(year, month);
    if day < 1 || day > max_day || hour > 23 || minute > 59 || second > 59 || millisecond > 999 {
        return Err(ParseTimestampError::OutOfRange);
    }

    Ok(UtcTimestamp {
        day,
        hour,
        millisecond,
        minute,
        month,
        second,
        year,
    })
}

/// Formats a 3-digit decimal integer (`0..=999`) into ASCII digit bytes.
const fn three_ascii_digits(value: u16) -> [u8; 3] {
    [
        ascii_digit((value / 100) % 10),
        ascii_digit((value / 10) % 10),
        ascii_digit(value % 10),
    ]
}

/// Formats a 2-digit decimal integer (`0..=99`) into ASCII digit bytes.
const fn two_ascii_digits(value: u8) -> [u8; 2] {
    [b'0' + (value / 10) % 10, b'0' + (value % 10)]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_timestamp_formats_epoch_leap_days_and_known_dates() {
        let epoch = UtcTimestamp::from_unix_millis(0);
        assert_eq!(epoch.format_iso8601(), "1970-01-01T00:00:00.000Z");
        assert_eq!(epoch.to_string(), "1970-01-01T00:00:00.000Z");
        assert_eq!(epoch.format_date(), "1970-01-01");
        assert_eq!(epoch.days_since_epoch(), 0);

        // 2024-02-29T23:59:59.987Z (leap year)
        let leap_days = days_from_civil(2024, 2, 29);
        assert_eq!(civil_from_days(leap_days), (2024, 2, 29));
        let leap_millis =
            u64::try_from(leap_days).expect("positive days") * 86_400_000 + 86_399_987;
        let leap = UtcTimestamp::from_unix_millis(leap_millis);
        assert_eq!(leap.format_iso8601(), "2024-02-29T23:59:59.987Z");
        assert_eq!(leap.to_string(), "2024-02-29T23:59:59.987Z");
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
        let minimum_timestamp =
            NomUtcTimestamp::parse_strict("0001-01-01T00:00:00Z").expect("min valid");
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
        assert_eq!(maximum_timestamp.to_utc_seconds(), MAX_NOM_UTC_SECONDS);
        assert_eq!(
            NomUtcTimestamp::from_utc_seconds(MAX_NOM_UTC_SECONDS),
            Some(maximum_timestamp)
        );
        assert_eq!(maximum_timestamp.advance_one_second(), None);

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

    #[test]
    fn timestamps_order_chronologically_across_years_months_and_milliseconds() {
        let earlier_year =
            NomUtcTimestamp::parse_strict("2025-11-28T00:00:00Z").expect("valid 2025 timestamp");
        let later_year =
            NomUtcTimestamp::parse_strict("2026-12-01T12:00:00Z").expect("valid 2026 timestamp");
        assert!(
            earlier_year < later_year,
            "2025-11-28 must sort before 2026-12-01"
        );

        let end_of_january =
            NomUtcTimestamp::parse_strict("2026-01-31T23:59:59Z").expect("valid Jan 31 timestamp");
        let start_of_february =
            NomUtcTimestamp::parse_strict("2026-02-01T00:00:00Z").expect("valid Feb 1 timestamp");
        assert!(
            end_of_january < start_of_february,
            "2026-01-31T23:59:59Z must sort before 2026-02-01T00:00:00Z"
        );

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
        assert!(
            utc_earlier < utc_later,
            "UtcTimestamp must order chronologically across month boundaries"
        );

        let millis_low = UtcTimestamp {
            millisecond: 100,
            ..utc_later
        };
        let millis_high = UtcTimestamp {
            millisecond: 250,
            ..utc_later
        };
        assert!(
            millis_low < millis_high,
            "UtcTimestamp must order by millisecond when seconds match"
        );
    }

    #[test]
    fn from_str_and_display_roundtrip_for_nom_and_utc_timestamps() {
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

        let utc_parsed: UtcTimestamp = "2026-12-06T20:30:45.678Z".parse().expect("valid utc parse");
        assert_eq!(utc_parsed.to_string(), "2026-12-06T20:30:45.678Z");
        assert_eq!(utc_parsed.format_iso8601(), "2026-12-06T20:30:45.678Z");
        assert_eq!(
            "2026-02-29T00:00:00.000Z".parse::<UtcTimestamp>(),
            Err(ParseTimestampError::OutOfRange)
        );
        assert_eq!(
            "2026-12-06T20:30:45Z".parse::<UtcTimestamp>(),
            Err(ParseTimestampError::InvalidFormat)
        );

        assert!(!ParseTimestampError::InvalidFormat.to_string().is_empty());
        assert!(!ParseTimestampError::OutOfRange.to_string().is_empty());
        let error_ref: &dyn Error = &ParseTimestampError::InvalidFormat;
        assert!(error_ref.source().is_none());
    }
}
