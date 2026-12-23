use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::json::{parse_json, write_json_str, JsonValue};

pub const EOL_FEED_SPEC: &str = "model-eol/0.1";
pub const DEFAULT_RETIRING_DAYS: i64 = 90;
pub const MAX_IDENTIFIER_LEN: usize = 256;
pub const MAX_TEXT_LEN: usize = 4096;
pub const MAX_URL_LEN: usize = 4096;
pub const MAX_GENERATED_LEAD_MS: i64 = 86_400_000;
const MS_PER_DAY: i64 = 86_400_000;
const MAX_SAFE_INT: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedError {
    pub message: String,
}

impl FeedError {
    pub fn new(msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
        }
    }
}

impl fmt::Display for FeedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for FeedError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedPolicy {
    pub min_notice_days: u64,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedDistribution {
    pub via: String,
    pub model_ids: Vec<String>,
    pub announced: Option<String>,
    pub shutdown: Option<String>,
    pub date_precision: Option<String>,
    pub status: Option<String>,
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedModelEntry {
    pub id: String,
    pub aliases: Vec<String>,
    pub announced: Option<String>,
    pub shutdown: Option<String>,
    pub date_precision: Option<String>,
    pub replacement: Option<String>,
    pub replacement_options: Vec<String>,
    pub replacement_note: Option<String>,
    pub notes: Option<String>,
    pub source: Option<String>,
    pub external_ids: BTreeMap<String, Vec<String>>,
    pub distributions: Vec<FeedDistribution>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelEolFeed {
    pub spec: String,
    pub publisher: String,
    pub generated: String,
    pub generated_ms: i64,
    pub models: Vec<FeedModelEntry>,
    pub source: Option<String>,
    pub note: Option<String>,
    pub policy: Option<FeedPolicy>,
}

impl ModelEolFeed {
    pub fn checked_at_utc(&self) -> String {
        utc_date_from_epoch_ms(self.generated_ms)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LifecycleStatus {
    Ok,
    Watch,
    Scheduled,
    Retiring,
    Retired,
}

impl LifecycleStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            LifecycleStatus::Ok => "ok",
            LifecycleStatus::Watch => "watch",
            LifecycleStatus::Scheduled => "scheduled",
            LifecycleStatus::Retiring => "retiring",
            LifecycleStatus::Retired => "retired",
        }
    }
}

#[derive(Debug, Clone)]
pub struct EvalOptions {
    pub via: Option<String>,
    pub days: i64,
    pub now_ms: i64,
    pub require_https_evidence: bool,
}

impl Default for EvalOptions {
    fn default() -> Self {
        Self {
            via: None,
            days: DEFAULT_RETIRING_DAYS,
            now_ms: current_epoch_ms(),
            require_https_evidence: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvaluatedLifecycle {
    pub id: String,
    pub aliases: Vec<String>,
    pub publisher: String,
    pub status: LifecycleStatus,
    pub shutdown: Option<String>,
    pub date_precision: Option<String>,
    pub distribution_status: Option<String>,
    pub via: Option<String>,
    pub days: Option<i64>,
    pub safe_until: Option<String>,
    pub replacement: Option<String>,
    pub replacement_options: Vec<String>,
    pub replacement_note: Option<String>,
    pub evidence_url: Option<String>,
    pub checked_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvidenceRecord {
    pub kind: &'static str,
    pub url: String,
    pub checked_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistryRow {
    pub id: String,
    pub provider: String,
    pub status: LifecycleStatus,
    pub shutdown: Option<String>,
    pub date_precision: Option<String>,
    pub replacement: Option<String>,
    pub evidence: Vec<EvidenceRecord>,
}

pub fn current_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// Howard Hinnant civil-calendar algorithms for exact UTC date math with zero crates.
pub fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let y = (year as i64) - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

pub fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (y + if m <= 2 { 1 } else { 0 }) as i32;
    (year, m as u32, d as u32)
}

pub fn format_iso_date(year: i32, month: u32, day: u32) -> String {
    format!("{:04}-{:02}-{:02}", year, month, day)
}

pub fn utc_date_from_epoch_ms(epoch_ms: i64) -> String {
    let days = epoch_ms.div_euclid(MS_PER_DAY);
    let (y, m, d) = civil_from_days(days);
    format_iso_date(y, m, d)
}

pub fn parse_iso_date(value: &str) -> Result<(i32, u32, u32), &'static str> {
    let b = value.as_bytes();
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || !b[0..4].iter().all(u8::is_ascii_digit)
        || !b[5..7].iter().all(u8::is_ascii_digit)
        || !b[8..10].iter().all(u8::is_ascii_digit)
    {
        return Err("must be YYYY-MM-DD");
    }
    let year: i32 = value[0..4].parse().map_err(|_| "must be YYYY-MM-DD")?;
    let month: u32 = value[5..7].parse().map_err(|_| "must be YYYY-MM-DD")?;
    let day: u32 = value[8..10].parse().map_err(|_| "must be YYYY-MM-DD")?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return Err("must be a real calendar date");
    }
    let days = days_from_civil(year, month, day);
    let (ry, rm, rd) = civil_from_days(days);
    if ry != year || rm != month || rd != day {
        return Err("must be a real calendar date");
    }
    Ok((year, month, day))
}

pub fn parse_rfc3339_ms(value: &str) -> Result<i64, &'static str> {
    let msg = "must be an RFC 3339 date-time such as 2026-07-25T00:00:00Z";
    if value.len() < 20 || value.len() > 64 {
        return Err(msg);
    }
    let b = value.as_bytes();
    if b[10] != b'T' {
        return Err(msg);
    }
    let (year, month, day) = parse_iso_date(&value[0..10])?;
    if b[13] != b':'
        || b[16] != b':'
        || !b[11..13].iter().all(u8::is_ascii_digit)
        || !b[14..16].iter().all(u8::is_ascii_digit)
        || !b[17..19].iter().all(u8::is_ascii_digit)
    {
        return Err(msg);
    }
    let hour: i64 = value[11..13].parse().map_err(|_| msg)?;
    let minute: i64 = value[14..16].parse().map_err(|_| msg)?;
    let second: i64 = value[17..19].parse().map_err(|_| msg)?;
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=59).contains(&second) {
        return Err(msg);
    }
    let mut pos = 19usize;
    let mut millis: i64 = 0;
    if pos < b.len() && b[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        while pos < b.len() && b[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos == frac_start {
            return Err(msg);
        }
        let frac = &value[frac_start..pos];
        let mut scale = 100i64;
        for ch in frac.bytes().take(3) {
            millis += ((ch - b'0') as i64) * scale;
            scale /= 10;
        }
    }
    if pos >= b.len() {
        return Err(msg);
    }
    let offset_ms: i64 = if b[pos] == b'Z' {
        if pos + 1 != b.len() {
            return Err(msg);
        }
        0
    } else if b[pos] == b'+' || b[pos] == b'-' {
        if pos + 6 != b.len()
            || b[pos + 3] != b':'
            || !b[pos + 1..pos + 3].iter().all(u8::is_ascii_digit)
            || !b[pos + 4..pos + 6].iter().all(u8::is_ascii_digit)
        {
            return Err(msg);
        }
        let oh: i64 = value[pos + 1..pos + 3].parse().map_err(|_| msg)?;
        let om: i64 = value[pos + 4..pos + 6].parse().map_err(|_| msg)?;
        if !(0..=23).contains(&oh) || !(0..=59).contains(&om) {
            return Err(msg);
        }
        let sign = if b[pos] == b'+' { 1 } else { -1 };
        sign * (oh * 3600 + om * 60) * 1000
    } else {
        return Err(msg);
    };

    let day_num = days_from_civil(year, month, day);
    let utc_ms = day_num
        .checked_mul(MS_PER_DAY)
        .and_then(|v| v.checked_add((hour * 3600 + minute * 60 + second) * 1000 + millis))
        .and_then(|v| v.checked_sub(offset_ms))
        .ok_or(msg)?;
    Ok(utc_ms)
}

pub fn days_until(iso_date: &str, now_ms: i64) -> Result<i64, &'static str> {
    let (y, m, d) = parse_iso_date(iso_date)?;
    let target_ms = days_from_civil(y, m, d) * MS_PER_DAY;
    let diff = target_ms - now_ms;
    if diff >= 0 {
        Ok((diff + MS_PER_DAY - 1) / MS_PER_DAY)
    } else {
        Ok(diff / MS_PER_DAY)
    }
}

fn has_control_char(s: &str) -> bool {
    s.chars().any(|c| {
        let cp = c as u32;
        cp <= 0x1f || (0x7f..=0x9f).contains(&cp)
    })
}

fn is_valid_model_id(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= MAX_IDENTIFIER_LEN
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

fn is_valid_channel_model_id(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= MAX_IDENTIFIER_LEN
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|&c| {
            c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b':' | b'/' | b'@' | b'-')
        })
}

fn check_channel_model_ids(val: &JsonValue, path: &str) -> Result<Vec<String>, FeedError> {
    let arr = val
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| FeedError::new(format!("{}: must be a non-empty array", path)))?;
    let mut out = Vec::with_capacity(arr.len());
    let mut seen: HashMap<String, String> = HashMap::new();
    for (idx, item) in arr.iter().enumerate() {
        let item_path = format!("{}[{}]", path, idx);
        let s = check_string(item, &item_path, MAX_IDENTIFIER_LEN)?;
        if !is_valid_channel_model_id(s) {
            return Err(FeedError::new(format!(
                "{}: must be a grammar-valid channel model ID",
                item_path
            )));
        }
        if let Some(prev) = seen.insert(s.to_string(), item_path.clone()) {
            return Err(FeedError::new(format!(
                "{}: duplicate channel model ID \"{}\" also used at {}",
                item_path, s, prev
            )));
        }
        out.push(s.to_string());
    }
    Ok(out)
}

fn is_http_or_https_url(s: &str) -> bool {
    if s.len() > MAX_URL_LEN || has_control_char(s) {
        return false;
    }
    let rest = if s.len() >= 8 && s[..8].eq_ignore_ascii_case("https://") {
        &s[8..]
    } else if s.len() >= 7 && s[..7].eq_ignore_ascii_case("http://") {
        &s[7..]
    } else {
        return false;
    };
    let host_end = rest
        .find(|c| matches!(c, '/' | '?' | '#'))
        .unwrap_or(rest.len());
    let authority = &rest[..host_end];
    if authority.is_empty() || authority.bytes().any(|b| b.is_ascii_whitespace()) {
        return false;
    }
    true
}

fn is_json_identifier(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && (b[0].is_ascii_alphabetic() || b[0] == b'_')
        && b[1..].iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_')
}

fn json_child_path(parent: &str, key: &str) -> String {
    if is_json_identifier(key) {
        if parent.is_empty() || parent == "$" {
            key.to_string()
        } else {
            format!("{}.{}", parent, key)
        }
    } else {
        let base = if parent == "$" { "" } else { parent };
        let mut out = String::with_capacity(base.len() + key.len() + 4);
        out.push_str(base);
        out.push('[');
        write_json_str(&mut out, key);
        out.push(']');
        out
    }
}

fn check_allowed_keys(
    obj: &HashMap<String, JsonValue>,
    allowed: &[&str],
    path: &str,
) -> Result<(), FeedError> {
    let mut keys: Vec<&String> = obj.keys().collect();
    keys.sort();
    for k in keys {
        if !allowed.contains(&k.as_str()) {
            let loc = json_child_path(path, k);
            return Err(FeedError::new(format!("{}: unknown field", loc)));
        }
    }
    Ok(())
}

fn check_string<'a>(
    val: &'a JsonValue,
    path: &str,
    max_len: usize,
) -> Result<&'a str, FeedError> {
    let s = val
        .as_str()
        .ok_or_else(|| FeedError::new(format!("{}: must be a string", path)))?;
    if has_control_char(s) {
        return Err(FeedError::new(format!(
            "{}: must not contain control characters",
            path
        )));
    }
    if s.chars().map(char::len_utf16).sum::<usize>() > max_len {
        return Err(FeedError::new(format!(
            "{}: must be at most {} characters",
            path, max_len
        )));
    }
    Ok(s)
}

fn check_identifier<'a>(val: &'a JsonValue, path: &str) -> Result<&'a str, FeedError> {
    let s = check_string(val, path, MAX_IDENTIFIER_LEN)?;
    if !is_valid_model_id(s) {
        return Err(FeedError::new(format!(
            "{}: must be a grammar-valid model ID",
            path
        )));
    }
    Ok(s)
}

fn check_url<'a>(val: &'a JsonValue, path: &str) -> Result<&'a str, FeedError> {
    let s = check_string(val, path, MAX_URL_LEN)?;
    if !is_http_or_https_url(s) {
        return Err(FeedError::new(format!(
            "{}: must be an http or https URL",
            path
        )));
    }
    Ok(s)
}

fn check_date<'a>(val: &'a JsonValue, path: &str) -> Result<&'a str, FeedError> {
    let s = check_string(val, path, 32)?;
    parse_iso_date(s).map_err(|msg| FeedError::new(format!("{}: {}", path, msg)))?;
    Ok(s)
}

pub fn parse_and_validate_feed(
    json_str: &str,
    now_ms: Option<i64>,
    check_future_generated: bool,
) -> Result<ModelEolFeed, FeedError> {
    let trimmed = json_str.strip_prefix('\u{feff}').unwrap_or(json_str);
    let root = parse_json(trimmed).map_err(|e| FeedError::new(format!("invalid JSON: {}", e)))?;
    let obj = root
        .as_object()
        .ok_or_else(|| FeedError::new("$: must be a JSON object"))?;

    check_allowed_keys(
        obj,
        &[
            "spec",
            "publisher",
            "generated",
            "source",
            "note",
            "policy",
            "models",
        ],
        "$",
    )?;

    let spec = obj
        .get("spec")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| FeedError::new("spec: must be model-eol/0.1"))?;
    if spec != EOL_FEED_SPEC {
        return Err(FeedError::new(format!(
            "spec: must be {}, got {}",
            EOL_FEED_SPEC, spec
        )));
    }

    let publisher_val = obj
        .get("publisher")
        .ok_or_else(|| FeedError::new("publisher: must be a non-empty string"))?;
    let publisher = check_string(publisher_val, "publisher", MAX_IDENTIFIER_LEN)?;
    if publisher.is_empty() {
        return Err(FeedError::new("publisher: must be a non-empty string"));
    }

    let generated_val = obj.get("generated").ok_or_else(|| {
        FeedError::new("generated: must be an RFC 3339 date-time such as 2026-07-25T00:00:00Z")
    })?;
    let generated = check_string(generated_val, "generated", 64)?;
    let generated_ms =
        parse_rfc3339_ms(generated).map_err(|m| FeedError::new(format!("generated: {}", m)))?;
    if check_future_generated {
        let now = now_ms.unwrap_or_else(current_epoch_ms);
        if generated_ms > now + MAX_GENERATED_LEAD_MS {
            return Err(FeedError::new(
                "generated: must not be more than one day after the current time",
            ));
        }
    }

    let feed_source = match obj.get("source") {
        Some(v) => Some(check_url(v, "source")?.to_string()),
        None => None,
    };
    let note = match obj.get("note") {
        Some(v) => Some(check_string(v, "note", MAX_TEXT_LEN)?.to_string()),
        None => None,
    };

    let policy = match obj.get("policy") {
        Some(v) => {
            let pobj = v
                .as_object()
                .ok_or_else(|| FeedError::new("policy: must be an object"))?;
            check_allowed_keys(pobj, &["min_notice_days", "source"], "policy")?;
            let days_num = match pobj.get("min_notice_days") {
                Some(JsonValue::Number(n))
                    if n.is_finite() && n.fract() == 0.0 && *n >= 0.0 && *n <= MAX_SAFE_INT =>
                {
                    *n as u64
                }
                _ => {
                    return Err(FeedError::new(
                        "policy.min_notice_days: must be a non-negative safe integer",
                    ));
                }
            };
            let psrc_val = pobj
                .get("source")
                .ok_or_else(|| FeedError::new("policy.source: is required"))?;
            let psrc = check_url(psrc_val, "policy.source")?.to_string();
            Some(FeedPolicy {
                min_notice_days: days_num,
                source: psrc,
            })
        }
        None => None,
    };

    let raw_models = obj
        .get("models")
        .and_then(JsonValue::as_array)
        .ok_or_else(|| FeedError::new("models: must be an array"))?;

    let mut seen_keys: HashMap<String, String> = HashMap::new();
    let mut model_keys: HashSet<String> = HashSet::new();
    let mut models: Vec<FeedModelEntry> = Vec::with_capacity(raw_models.len());

    for (index, item) in raw_models.iter().enumerate() {
        let at = format!("models[{}]", index);
        let mobj = item
            .as_object()
            .ok_or_else(|| FeedError::new(format!("{}: must be an object", at)))?;
        check_allowed_keys(
            mobj,
            &[
                "id",
                "aliases",
                "announced",
                "shutdown",
                "date_precision",
                "replacement",
                "replacement_options",
                "replacement_note",
                "notes",
                "source",
                "external_ids",
                "distributions",
            ],
            &at,
        )?;

        let id_val = mobj
            .get("id")
            .ok_or_else(|| FeedError::new(format!("{}.id: must be a string", at)))?;
        let id = check_identifier(id_val, &format!("{}.id", at))?.to_string();
        if let Some(prev) = seen_keys.insert(id.clone(), format!("{}.id", at)) {
            return Err(FeedError::new(format!(
                "{}.id: duplicate id/alias \"{}\" also used at {}",
                at, id, prev
            )));
        }
        model_keys.insert(id.clone());

        let mut aliases = Vec::new();
        if let Some(av) = mobj.get("aliases") {
            let arr = av
                .as_array()
                .filter(|a| !a.is_empty())
                .ok_or_else(|| FeedError::new(format!("{}.aliases: must be a non-empty array", at)))?;
            for (ai, aitem) in arr.iter().enumerate() {
                let apath = format!("{}.aliases[{}]", at, ai);
                let alias = check_identifier(aitem, &apath)?.to_string();
                if let Some(prev) = seen_keys.insert(alias.clone(), apath.clone()) {
                    return Err(FeedError::new(format!(
                        "{}: duplicate id/alias \"{}\" also used at {}",
                        apath, alias, prev
                    )));
                }
                model_keys.insert(alias.clone());
                aliases.push(alias);
            }
        }

        let announced = match mobj.get("announced") {
            Some(v) => Some(check_date(v, &format!("{}.announced", at))?.to_string()),
            None => None,
        };
        let shutdown = match mobj.get("shutdown") {
            Some(v) => Some(check_date(v, &format!("{}.shutdown", at))?.to_string()),
            None => None,
        };
        if let (Some(a), Some(s)) = (&announced, &shutdown) {
            if s < a {
                return Err(FeedError::new(format!("{}: shutdown precedes announced", at)));
            }
        }

        let date_precision = match mobj.get("date_precision") {
            Some(v) => {
                let s = v.as_str().ok_or_else(|| {
                    FeedError::new(format!(
                        "{}.date_precision: must be exact, earliest, or tentative",
                        at
                    ))
                })?;
                if !matches!(s, "exact" | "earliest" | "tentative") {
                    return Err(FeedError::new(format!(
                        "{}.date_precision: must be exact, earliest, or tentative",
                        at
                    )));
                }
                Some(s.to_string())
            }
            None => None,
        };
        if date_precision.as_deref() == Some("tentative") {
            if announced.is_some() {
                return Err(FeedError::new(format!(
                    "{}.announced: must be absent when date_precision is tentative",
                    at
                )));
            }
            if shutdown.is_none() {
                return Err(FeedError::new(format!(
                    "{}.shutdown: is required when date_precision is tentative",
                    at
                )));
            }
        }

        let replacement = match mobj.get("replacement") {
            Some(v) => Some(check_identifier(v, &format!("{}.replacement", at))?.to_string()),
            None => None,
        };
        let mut replacement_options = Vec::new();
        if let Some(rov) = mobj.get("replacement_options") {
            let arr = rov.as_array().filter(|a| !a.is_empty()).ok_or_else(|| {
                FeedError::new(format!(
                    "{}.replacement_options: must be a non-empty array",
                    at
                ))
            })?;
            for (oi, oitem) in arr.iter().enumerate() {
                let opt =
                    check_identifier(oitem, &format!("{}.replacement_options[{}]", at, oi))?
                        .to_string();
                replacement_options.push(opt);
            }
            if replacement.is_some() {
                return Err(FeedError::new(format!(
                    "{}: replacement and replacement_options are mutually exclusive",
                    at
                )));
            }
        }

        let replacement_note = match mobj.get("replacement_note") {
            Some(v) => Some(check_string(v, &format!("{}.replacement_note", at), MAX_TEXT_LEN)?.to_string()),
            None => None,
        };
        let notes = match mobj.get("notes") {
            Some(v) => Some(check_string(v, &format!("{}.notes", at), MAX_TEXT_LEN)?.to_string()),
            None => None,
        };
        let model_source = match mobj.get("source") {
            Some(v) => Some(check_url(v, &format!("{}.source", at))?.to_string()),
            None => None,
        };
        if (announced.is_some() || shutdown.is_some())
            && model_source.is_none()
            && feed_source.is_none()
        {
            return Err(FeedError::new(format!(
                "{}: dated entry needs a source (entry- or feed-level)",
                at
            )));
        }

        let mut distributions = Vec::new();
        let mut seen_vias: HashMap<String, String> = HashMap::new();
        if let Some(dv) = mobj.get("distributions") {
            let arr = dv
                .as_array()
                .ok_or_else(|| FeedError::new(format!("{}.distributions: must be an array", at)))?;
            for (di, ditem) in arr.iter().enumerate() {
                let dat = format!("{}.distributions[{}]", at, di);
                let dobj = ditem
                    .as_object()
                    .ok_or_else(|| FeedError::new(format!("{}: must be an object", dat)))?;
                check_allowed_keys(
                    dobj,
                    &[
                        "via",
                        "model_ids",
                        "announced",
                        "shutdown",
                        "date_precision",
                        "status",
                        "source",
                    ],
                    &dat,
                )?;

                let via_val = dobj
                    .get("via")
                    .ok_or_else(|| FeedError::new(format!("{}.via: must be a non-empty string", dat)))?;
                let via = check_string(via_val, &format!("{}.via", dat), MAX_IDENTIFIER_LEN)?;
                if via.is_empty() {
                    return Err(FeedError::new(format!(
                        "{}.via: must be a non-empty string",
                        dat
                    )));
                }
                let lower_via = via.to_lowercase();
                if lower_via == "publisher" || lower_via == "publisher-fallback" {
                    return Err(FeedError::new(format!(
                        "{}.via: must not use a reserved publisher clock name",
                        dat
                    )));
                }
                if let Some(prev) = seen_vias.insert(via.to_string(), format!("{}.via", dat)) {
                    return Err(FeedError::new(format!(
                        "{}.via: duplicate distributor via \"{}\" also used at {}",
                        dat, via, prev
                    )));
                }

                let d_model_ids = match dobj.get("model_ids") {
                    Some(v) => check_channel_model_ids(v, &format!("{}.model_ids", dat))?,
                    None => Vec::new(),
                };

                let d_announced = match dobj.get("announced") {
                    Some(v) => Some(check_date(v, &format!("{}.announced", dat))?.to_string()),
                    None => None,
                };
                let d_shutdown = match dobj.get("shutdown") {
                    Some(v) => Some(check_date(v, &format!("{}.shutdown", dat))?.to_string()),
                    None => None,
                };
                if let (Some(a), Some(s)) = (&d_announced, &d_shutdown) {
                    if s < a {
                        return Err(FeedError::new(format!(
                            "{}: shutdown precedes announced",
                            dat
                        )));
                    }
                }

                let d_precision = match dobj.get("date_precision") {
                    Some(v) => {
                        let s = v.as_str().ok_or_else(|| {
                            FeedError::new(format!(
                                "{}.date_precision: must be exact, earliest, or tentative",
                                dat
                            ))
                        })?;
                        if !matches!(s, "exact" | "earliest" | "tentative") {
                            return Err(FeedError::new(format!(
                                "{}.date_precision: must be exact, earliest, or tentative",
                                dat
                            )));
                        }
                        Some(s.to_string())
                    }
                    None => None,
                };

                let d_status = match dobj.get("status") {
                    Some(v) => {
                        let s = v.as_str().ok_or_else(|| {
                            FeedError::new(format!("{}.status: has an unsupported status", dat))
                        })?;
                        if !matches!(s, "active" | "legacy" | "extended-access" | "retired") {
                            return Err(FeedError::new(format!(
                                "{}.status: has an unsupported status",
                                dat
                            )));
                        }
                        Some(s.to_string())
                    }
                    None => None,
                };

                if d_precision.as_deref() == Some("tentative") {
                    if d_announced.is_some() {
                        return Err(FeedError::new(format!(
                            "{}.announced: must be absent when date_precision is tentative",
                            dat
                        )));
                    }
                    if d_shutdown.is_none() {
                        return Err(FeedError::new(format!(
                            "{}.shutdown: is required when date_precision is tentative",
                            dat
                        )));
                    }
                    if d_status.as_deref() == Some("retired") {
                        return Err(FeedError::new(format!(
                            "{}.status: must not be retired when date_precision is tentative",
                            dat
                        )));
                    }
                }

                let d_source = match dobj.get("source") {
                    Some(v) => Some(check_url(v, &format!("{}.source", dat))?.to_string()),
                    None => None,
                };
                if (d_announced.is_some() || d_shutdown.is_some())
                    && d_source.is_none()
                    && model_source.is_none()
                    && feed_source.is_none()
                {
                    return Err(FeedError::new(format!(
                        "{}: dated distribution needs a source",
                        dat
                    )));
                }

                distributions.push(FeedDistribution {
                    via: via.to_string(),
                    model_ids: d_model_ids,
                    announced: d_announced,
                    shutdown: d_shutdown,
                    date_precision: d_precision,
                    status: d_status,
                    source: d_source,
                });
            }
        }

        let mut external_ids = BTreeMap::new();
        if let Some(ev) = mobj.get("external_ids") {
            let ext_at = format!("{}.external_ids", at);
            let eobj = ev
                .as_object()
                .ok_or_else(|| FeedError::new(format!("{}: must be an object", ext_at)))?;
            if eobj.is_empty() {
                return Err(FeedError::new(format!(
                    "{}: must be a non-empty object",
                    ext_at
                )));
            }
            let mut ext_keys: Vec<&String> = eobj.keys().collect();
            ext_keys.sort();
            for channel in ext_keys {
                let cpath = json_child_path(&ext_at, channel);
                if channel.is_empty() {
                    return Err(FeedError::new(format!(
                        "{}: must be a non-empty string",
                        cpath
                    )));
                }
                if has_control_char(channel) {
                    return Err(FeedError::new(format!(
                        "{}: must not contain control characters",
                        cpath
                    )));
                }
                if channel.chars().map(char::len_utf16).sum::<usize>() > MAX_IDENTIFIER_LEN {
                    return Err(FeedError::new(format!(
                        "{}: must be at most {} characters",
                        cpath, MAX_IDENTIFIER_LEN
                    )));
                }
                let lower = channel.to_lowercase();
                if lower == "publisher" || lower == "publisher-fallback" {
                    return Err(FeedError::new(format!(
                        "{}: must not use a reserved publisher clock name",
                        cpath
                    )));
                }
                if seen_vias.contains_key(channel) {
                    return Err(FeedError::new(format!(
                        "{}: duplicates distributor channel \"{}\" already listed in distributions",
                        cpath, channel
                    )));
                }
                let ids = check_channel_model_ids(eobj.get(channel).unwrap(), &cpath)?;
                external_ids.insert(channel.clone(), ids);
            }
        }

        models.push(FeedModelEntry {
            id,
            aliases,
            announced,
            shutdown,
            date_precision,
            replacement,
            replacement_options,
            replacement_note,
            notes,
            source: model_source,
            external_ids,
            distributions,
        });
    }

    for (index, model) in models.iter().enumerate() {
        if let Some(rep) = &model.replacement {
            if !model_keys.contains(rep) {
                return Err(FeedError::new(format!(
                    "models[{}].replacement: does not resolve to an id or alias in this feed: {}",
                    index, rep
                )));
            }
        }
    }

    Ok(ModelEolFeed {
        spec: spec.to_string(),
        publisher: publisher.to_string(),
        generated: generated.to_string(),
        generated_ms,
        models,
        source: feed_source,
        note,
        policy,
    })
}

fn policy_safe_until(feed: &ModelEolFeed) -> Option<String> {
    let policy = feed.policy.as_ref()?;
    let base_days = feed.generated_ms.div_euclid(MS_PER_DAY);
    let safe_days = base_days.checked_add(policy.min_notice_days as i64)?;
    let (y, m, d) = civil_from_days(safe_days);
    Some(format_iso_date(y, m, d))
}

struct EffectiveShutdown<'a> {
    date: Option<&'a str>,
    via: String,
    date_precision: Option<&'a str>,
    distribution_status: Option<&'a str>,
    announced: Option<&'a str>,
    source: Option<&'a str>,
}

fn effective_shutdown<'a>(
    entry: &'a FeedModelEntry,
    feed: &'a ModelEolFeed,
    via: Option<&str>,
) -> Option<EffectiveShutdown<'a>> {
    if let Some(v) = via {
        if let Some(d) = entry.distributions.iter().find(|d| d.via == v) {
            return Some(EffectiveShutdown {
                date: d.shutdown.as_deref(),
                via: v.to_string(),
                date_precision: d.date_precision.as_deref(),
                distribution_status: d.status.as_deref(),
                announced: d.announced.as_deref(),
                source: d
                    .source
                    .as_deref()
                    .or(entry.source.as_deref())
                    .or(feed.source.as_deref()),
            });
        }
        if entry.shutdown.is_some() || entry.announced.is_some() {
            return Some(EffectiveShutdown {
                date: entry.shutdown.as_deref(),
                via: "publisher-fallback".to_string(),
                date_precision: entry.date_precision.as_deref(),
                distribution_status: None,
                announced: entry.announced.as_deref(),
                source: entry.source.as_deref().or(feed.source.as_deref()),
            });
        }
        return None;
    }
    entry.shutdown.as_deref().map(|sd| EffectiveShutdown {
        date: Some(sd),
        via: "publisher".to_string(),
        date_precision: entry.date_precision.as_deref(),
        distribution_status: None,
        announced: entry.announced.as_deref(),
        source: entry.source.as_deref().or(feed.source.as_deref()),
    })
}

pub fn evaluate_entry(
    entry: &FeedModelEntry,
    feed: &ModelEolFeed,
    opts: &EvalOptions,
) -> Result<EvaluatedLifecycle, FeedError> {
    let checked_at = feed.checked_at_utc();
    let via_ref = opts.via.as_deref();
    let sd = effective_shutdown(entry, feed, via_ref);

    let (status, shutdown, date_precision, distribution_status, via_out, days, safe_until, evidence_src) =
        if let Some(sd) = sd {
            if sd.distribution_status == Some("retired") {
                let d = match sd.date {
                    Some(date) => Some(days_until(date, opts.now_ms).map_err(FeedError::new)?),
                    None => None,
                };
                (
                    LifecycleStatus::Retired,
                    sd.date.map(str::to_string),
                    sd.date_precision.map(str::to_string),
                    sd.distribution_status.map(str::to_string),
                    Some(sd.via),
                    d,
                    sd.date.map(str::to_string),
                    sd.source,
                )
            } else if sd.date.is_some()
                && sd.date_precision == Some("tentative")
                && sd.announced.is_none()
            {
                let date = sd.date.unwrap();
                let policy_floor = if via_ref.is_some() {
                    None
                } else {
                    policy_safe_until(feed)
                };
                let safe = match policy_floor {
                    Some(pf) if pf.as_str() > date => pf,
                    _ => date.to_string(),
                };
                let rem = days_until(&safe, opts.now_ms).map_err(FeedError::new)?;
                (
                    LifecycleStatus::Scheduled,
                    Some(date.to_string()),
                    sd.date_precision.map(str::to_string),
                    sd.distribution_status.map(str::to_string),
                    Some(sd.via),
                    Some(rem),
                    Some(safe),
                    sd.source,
                )
            } else if let Some(date) = sd.date {
                let rem = days_until(date, opts.now_ms).map_err(FeedError::new)?;
                let st = if rem < 0 {
                    LifecycleStatus::Retired
                } else if rem <= opts.days {
                    LifecycleStatus::Retiring
                } else {
                    LifecycleStatus::Scheduled
                };
                (
                    st,
                    Some(date.to_string()),
                    sd.date_precision.map(str::to_string),
                    sd.distribution_status.map(str::to_string),
                    Some(sd.via),
                    Some(rem),
                    Some(date.to_string()),
                    sd.source,
                )
            } else {
                let st = if sd.announced.is_some() {
                    LifecycleStatus::Watch
                } else {
                    LifecycleStatus::Ok
                };
                (
                    st,
                    None,
                    sd.date_precision.map(str::to_string),
                    sd.distribution_status.map(str::to_string),
                    Some(sd.via),
                    None,
                    None,
                    sd.source,
                )
            }
        } else if entry.announced.is_some() {
            (
                LifecycleStatus::Watch,
                None,
                None,
                None,
                None,
                None,
                None,
                entry.source.as_deref().or(feed.source.as_deref()),
            )
        } else {
            let safe = if via_ref.is_some() {
                None
            } else {
                policy_safe_until(feed)
            };
            (
                LifecycleStatus::Ok,
                None,
                None,
                None,
                None,
                None,
                safe,
                entry.source.as_deref().or(feed.source.as_deref()),
            )
        };

    if opts.require_https_evidence {
        if let Some(url) = evidence_src {
            if !url.starts_with("https://") {
                return Err(FeedError::new(format!(
                    "{}: evidence url must be https: {}",
                    entry.id, url
                )));
            }
        }
    }

    Ok(EvaluatedLifecycle {
        id: entry.id.clone(),
        aliases: entry.aliases.clone(),
        publisher: feed.publisher.clone(),
        status,
        shutdown,
        date_precision,
        distribution_status,
        via: via_out,
        days,
        safe_until,
        replacement: entry.replacement.clone(),
        replacement_options: entry.replacement_options.clone(),
        replacement_note: entry.replacement_note.clone(),
        evidence_url: evidence_src.map(str::to_string),
        checked_at,
    })
}

pub fn evaluate_feed(
    feed: &ModelEolFeed,
    opts: &EvalOptions,
) -> Result<Vec<EvaluatedLifecycle>, FeedError> {
    let mut out = Vec::with_capacity(feed.models.len());
    for entry in &feed.models {
        out.push(evaluate_entry(entry, feed, opts)?);
    }
    Ok(out)
}

pub fn evaluate_feed_registry_rows(
    feed: &ModelEolFeed,
    opts: &EvalOptions,
) -> Result<Vec<RegistryRow>, FeedError> {
    let evaluated = evaluate_feed(feed, opts)?;
    let mut rows = Vec::new();
    for ev in evaluated {
        let provider = ev.publisher.to_lowercase();
        let replacement = ev
            .replacement
            .clone()
            .or_else(|| ev.replacement_options.first().cloned());
        let evidence = match ev.evidence_url {
            Some(url) => vec![EvidenceRecord {
                kind: "provider-lifecycle-doc",
                url,
                checked_at: ev.checked_at.clone(),
            }],
            None => Vec::new(),
        };
        for name in std::iter::once(&ev.id).chain(ev.aliases.iter()) {
            rows.push(RegistryRow {
                id: name.clone(),
                provider: provider.clone(),
                status: ev.status,
                shutdown: ev.shutdown.clone(),
                date_precision: ev.date_precision.clone(),
                replacement: replacement.clone(),
                evidence: evidence.clone(),
            });
        }
    }
    rows.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(rows)
}
