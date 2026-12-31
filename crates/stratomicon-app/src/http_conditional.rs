// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure RFC 9110 conditional-request helpers (`IMF-fixdate` `Last-Modified` and HTTP-date
//! `If-Range`) shared across `protocol`, `ipc`, and `system_fs::grants` without circular imports.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use stratomicon_library::{civil_from_days, trim_http_ows};

/// Parsed RFC 9110 `If-Range` header state for resources validating HTTP-date `Last-Modified`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RawIfRangeHeader<'a> {
    /// Request carried no `If-Range` header.
    Absent,
    /// Request carried duplicate, oversized, empty, or invalid `If-Range` field bytes.
    Invalid,
    /// Request carried one bounded trimmed `If-Range` value.
    Present(&'a str),
}

/// Formats a [`SystemTime`] as an RFC 9110 Section 5.6.7 `IMF-fixdate`
/// (`Day, DD Mon YYYY HH:MM:SS GMT`), returning `None` for pre-epoch or >9999 timestamps.
#[must_use]
pub(crate) fn format_http_imf_fixdate(modified: SystemTime) -> Option<String> {
    const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let unix_seconds = modified.duration_since(UNIX_EPOCH).ok()?.as_secs();
    let days = i64::try_from(unix_seconds / 86_400).ok()?;
    let (year, month, day) = civil_from_days(days);
    if !(1970..=9999).contains(&year) {
        return None;
    }
    let weekday_index = usize::try_from((days + 4).rem_euclid(7)).ok()?;
    let month_index = usize::from(month).checked_sub(1)?;
    let weekday = *WEEKDAYS.get(weekday_index)?;
    let month_name = *MONTHS.get(month_index)?;
    let seconds_in_day = unix_seconds % 86_400;
    let hour = seconds_in_day / 3_600;
    let minute = (seconds_in_day % 3_600) / 60;
    let second = seconds_in_day % 60;
    Some(format!(
        "{weekday}, {day:02} {month_name} {year:04} {hour:02}:{minute:02}:{second:02} GMT"
    ))
}

/// Evaluates an RFC 9110 Section 13.1.5 HTTP-date `If-Range` validator against `modified` and its
/// formatted `last_modified` string, enforcing RFC 9110 Section 8.8.2.2's `>= 1s` age guard.
#[must_use]
pub(crate) fn matches_http_date_if_range(
    raw_if_range: &str,
    modified: Option<SystemTime>,
    last_modified: Option<&str>,
    now: SystemTime,
) -> bool {
    let (Some(modified_time), Some(expected_date)) = (modified, last_modified) else {
        return false;
    };
    let Ok(age) = now.duration_since(modified_time) else {
        return false;
    };
    if age < Duration::from_secs(1) {
        return false;
    }
    trim_http_ows(raw_if_range) == expected_date
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_imf_fixdate_and_if_range_age_guard_follow_rfc9110() {
        assert_eq!(
            format_http_imf_fixdate(UNIX_EPOCH).as_deref(),
            Some("Thu, 01 Jan 1970 00:00:00 GMT")
        );
        let modified = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let formatted = format_http_imf_fixdate(modified).expect("format timestamp");
        assert!(!matches_http_date_if_range(
            &formatted,
            Some(modified),
            Some(&formatted),
            modified + Duration::from_millis(999),
        ));
        assert!(matches_http_date_if_range(
            &format!(" {formatted}\t"),
            Some(modified),
            Some(&formatted),
            modified + Duration::from_secs(1),
        ));
    }
}
