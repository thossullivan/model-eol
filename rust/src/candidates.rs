use std::collections::{HashMap, HashSet};

use crate::signals::is_word_boundary;

// Matches candidatePatterns[0..3] from lib/scanner.mjs in exact order and deduplicates per line.
pub fn find_candidates_in_line(line: &str) -> Vec<String> {
    let bytes = line.as_bytes();
    if !bytes.iter().any(|&b| b == b'"' || b == b'\'') {
        return Vec::new();
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();

    collect_pattern0(line, &mut seen, &mut out);
    collect_pattern1(line, &mut seen, &mut out);
    collect_pattern2(line, &mut seen, &mut out);
    out
}

#[inline]
fn is_js_space_at(bytes: &[u8], pos: usize) -> Option<usize> {
    let b = *bytes.get(pos)?;
    if matches!(b, b' ' | b'\t' | b'\r' | 0x0b | 0x0c) {
        return Some(1);
    }
    if b >= 0x80 {
        let s = std::str::from_utf8(&bytes[pos..]).ok()?;
        let ch = s.chars().next()?;
        if ch.is_whitespace() || ch == '\u{feff}' {
            return Some(ch.len_utf8());
        }
    }
    None
}

#[inline]
fn skip_ws0(bytes: &[u8], mut pos: usize) -> usize {
    while let Some(step) = is_js_space_at(bytes, pos) {
        pos += step;
    }
    pos
}

#[inline]
fn is_cand_body_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'-')
}

const KEY_NAMES: &[&[u8]] = &[
    b"deployment_name",
    b"model_id",
    b"modelid",
    b"modelname",
    b"deployment",
    b"engine",
    b"model",
];

// Pattern 0: /\b(?:model|model_id|modelId|modelName|engine|deployment|deployment_name)\b\s*[:=]\s*["']([^"']{4,120})["']/gi
fn collect_pattern0(line: &str, seen: &mut HashSet<String>, out: &mut Vec<String>) {
    let bytes = line.as_bytes();
    let n = bytes.len();
    let mut pos = 0usize;
    while pos < n {
        if !is_word_boundary(bytes, pos) {
            pos += 1;
            continue;
        }
        let mut key_end = None;
        for &kw in KEY_NAMES {
            let e = pos + kw.len();
            if e <= n && bytes[pos..e].eq_ignore_ascii_case(kw) && is_word_boundary(bytes, e) {
                key_end = Some(e);
                break;
            }
        }
        let Some(mut p) = key_end else {
            pos += 1;
            continue;
        };
        p = skip_ws0(bytes, p);
        if !matches!(bytes.get(p), Some(b':' | b'=')) {
            pos += 1;
            continue;
        }
        p = skip_ws0(bytes, p + 1);
        if !matches!(bytes.get(p), Some(b'"' | b'\'')) {
            pos += 1;
            continue;
        }
        let val_start = p + 1;
        let mut q = val_start;
        let mut utf16_len = 0usize;
        let mut matched_end = None;
        while q < n {
            let b = bytes[q];
            if b == b'"' || b == b'\'' {
                if (4..=120).contains(&utf16_len) {
                    matched_end = Some(q);
                }
                break;
            }
            let ch = line[q..].chars().next().unwrap();
            utf16_len += ch.len_utf16();
            if utf16_len > 120 {
                break;
            }
            q += ch.len_utf8();
        }
        if let Some(val_end) = matched_end {
            let val = line[val_start..val_end].trim();
            if seen.insert(val.to_string()) {
                out.push(val.to_string());
            }
            pos = val_end + 1;
        } else {
            pos += 1;
        }
    }
}

const PUB_PREFIXES: &[&[u8]] = &[
    b"openai",
    b"anthropic",
    b"google",
    b"mistral",
    b"cohere",
    b"xai",
    b"amazon",
    b"meta-llama",
    b"deepseek",
    b"qwen",
];

// Pattern 1: /["']((?:openai|anthropic|google|mistral|cohere|xai|amazon|meta-llama|deepseek|qwen)[\/.:][A-Za-z0-9._:/-]{4,120})["']/gi
fn collect_pattern1(line: &str, seen: &mut HashSet<String>, out: &mut Vec<String>) {
    let bytes = line.as_bytes();
    let n = bytes.len();
    let mut pos = 0usize;
    while pos < n {
        if !matches!(bytes[pos], b'"' | b'\'') {
            pos += 1;
            continue;
        }
        let val_start = pos + 1;
        let mut found_end = None;
        for &pref in PUB_PREFIXES {
            let sep_pos = val_start + pref.len();
            if sep_pos < n
                && bytes[val_start..sep_pos].eq_ignore_ascii_case(pref)
                && matches!(bytes[sep_pos], b'/' | b'.' | b':')
            {
                let body_start = sep_pos + 1;
                let mut q = body_start;
                while q < n && is_cand_body_byte(bytes[q]) && q - body_start <= 120 {
                    q += 1;
                }
                let body_len = q - body_start;
                if (4..=120).contains(&body_len) && matches!(bytes.get(q), Some(b'"' | b'\'')) {
                    found_end = Some(q);
                    break;
                }
            }
        }
        if let Some(val_end) = found_end {
            let val = line[val_start..val_end].trim();
            if seen.insert(val.to_string()) {
                out.push(val.to_string());
            }
            pos = val_end + 1;
        } else {
            pos += 1;
        }
    }
}

const FAMILY_PREFIXES: &[&[u8]] = &[
    b"gpt", b"o1", b"o3", b"o4", b"o5", b"claude", b"gemini", b"mistral", b"command", b"grok",
    b"llama", b"deepseek", b"qwen", b"nova", b"embed",
];

// Pattern 2: /["']((?:gpt|o[1345]|claude|gemini|mistral|command|grok|llama|deepseek|qwen|nova|embed)[A-Za-z0-9._:/-]{4,120})["']/gi
fn collect_pattern2(line: &str, seen: &mut HashSet<String>, out: &mut Vec<String>) {
    let bytes = line.as_bytes();
    let n = bytes.len();
    let mut pos = 0usize;
    while pos < n {
        if !matches!(bytes[pos], b'"' | b'\'') {
            pos += 1;
            continue;
        }
        let val_start = pos + 1;
        let mut found_end = None;
        for &pref in FAMILY_PREFIXES {
            let body_start = val_start + pref.len();
            if body_start <= n && bytes[val_start..body_start].eq_ignore_ascii_case(pref) {
                let mut q = body_start;
                while q < n && is_cand_body_byte(bytes[q]) && q - body_start <= 120 {
                    q += 1;
                }
                let body_len = q - body_start;
                if (4..=120).contains(&body_len) && matches!(bytes.get(q), Some(b'"' | b'\'')) {
                    found_end = Some(q);
                    break;
                }
            }
        }
        if let Some(val_end) = found_end {
            let val = line[val_start..val_end].trim();
            if seen.insert(val.to_string()) {
                out.push(val.to_string());
            }
            pos = val_end + 1;
        } else {
            pos += 1;
        }
    }
}

pub fn is_obvious_candidate_noise(value: &str) -> bool {
    let bytes = value.as_bytes();
    // ^[A-Z][A-Z0-9_]+$
    if bytes.len() >= 2
        && bytes[0].is_ascii_uppercase()
        && bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    {
        return true;
    }
    // ^commands?_[a-z0-9_]+$ (case-insensitive)
    if let Some(rest) = strip_prefix_ci(bytes, b"command_")
        .or_else(|| strip_prefix_ci(bytes, b"commands_"))
    {
        if !rest.is_empty()
            && rest
                .iter()
                .all(|&b| b.is_ascii_alphabetic() || b.is_ascii_digit() || b == b'_')
        {
            return true;
        }
    }
    // ^claude_code[._] (case-insensitive)
    if let Some(rest) = strip_prefix_ci(bytes, b"claude_code") {
        if matches!(rest.first(), Some(b'.' | b'_')) {
            return true;
        }
    }
    // \.(?:md|mdx|json|ya?ml|toml|txt|rst)$ (case-insensitive)
    for ext in [
        b".md".as_slice(),
        b".mdx",
        b".json",
        b".yaml",
        b".yml",
        b".toml",
        b".txt",
        b".rst",
    ] {
        if ends_ci(bytes, ext) {
            return true;
        }
    }
    // \.(?:token|cost)\.usage$ (case-insensitive)
    if ends_ci(bytes, b".token.usage") || ends_ci(bytes, b".cost.usage") {
        return true;
    }
    false
}

pub fn is_known_model<V>(value: &str, entries: &HashMap<String, V>) -> bool {
    if entries.contains_key(value) {
        return true;
    }
    let parts: Vec<&str> = value
        .split(|c| c == '/' || c == '.' || c == ':')
        .filter(|s| !s.is_empty())
        .collect();
    for i in 0..parts.len() {
        let slice = &parts[i..];
        if entries.contains_key(&slice.join("/"))
            || entries.contains_key(&slice.join("."))
            || entries.contains_key(&slice.join(":"))
        {
            return true;
        }
    }
    false
}

#[inline]
fn strip_prefix_ci<'a>(bytes: &'a [u8], prefix: &[u8]) -> Option<&'a [u8]> {
    if bytes.len() >= prefix.len() && bytes[..prefix.len()].eq_ignore_ascii_case(prefix) {
        Some(&bytes[prefix.len()..])
    } else {
        None
    }
}

#[inline]
fn ends_ci(bytes: &[u8], suffix: &[u8]) -> bool {
    bytes.len() >= suffix.len() && bytes[bytes.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
}
