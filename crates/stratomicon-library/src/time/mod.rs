// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `std` UTC ISO-8601 timestamp formatting and Gregorian civil calendar arithmetic.

mod calendar;
mod nom_timestamp;
mod utc_timestamp;

pub use crate::time::calendar::{
    civil_from_days, days_from_civil, is_valid_nom_date, parse_utc_date_days,
    system_time_to_unix_ms, ParseTimestampError, NOM_DATE_LEN, NOM_UTC_TIMESTAMP_LEN,
    SECONDS_PER_DAY,
};
pub use crate::time::nom_timestamp::NomUtcTimestamp;
pub use crate::time::utc_timestamp::UtcTimestamp;
