use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::ac::AhoCorasick;
use crate::candidates::{find_candidates_in_line, is_known_model, is_obvious_candidate_noise};
use crate::doc_filter::{is_generated_source, is_model_eol_document};
use crate::signals::{SignalMatch, SignalMatcher};

#[derive(Clone, Debug)]
pub struct KeyEntry {
    pub key: String,
    pub id: String,
    pub publisher: String,
}

#[derive(Clone, Debug)]
pub struct MappedRoute {
    pub index: usize,
    pub via: String,
    pub match_str: String,
    pub model: String,
}

#[derive(Clone, Debug)]
pub struct FileJob {
    pub file: String,
    pub classified_file: String,
    pub mapped_routes: Vec<MappedRoute>,
}

#[derive(Clone, Debug)]
pub struct RawModelRef {
    pub line: usize,
    pub matched: String,
    pub id: String,
    pub usage: String,
    pub resolved_provider: String,
    pub confidence: String,
    pub evidence: String,
    pub occurrence: usize,
    pub route_index: Option<usize>,
    pub mapped_from: Option<String>,
}

#[derive(Clone, Debug)]
pub struct RawCandidateRef {
    pub line: usize,
    pub matched: String,
    pub usage: String,
    pub resolved_provider: String,
    pub confidence: String,
    pub evidence: String,
}

#[derive(Clone, Debug)]
pub struct RawSignal {
    pub line: usize,
    pub usage: &'static str,
    pub provider: &'static str,
    pub matched: String,
    pub evidence: &'static str,
}

#[derive(Clone, Debug)]
pub struct RawNote {
    pub reason: &'static str,
    pub message: Option<String>,
}

#[derive(Default, Debug)]
pub struct FileScanResult {
    pub model_refs: Vec<RawModelRef>,
    pub candidate_refs: Vec<RawCandidateRef>,
    pub signals: Vec<RawSignal>,
    pub notes: Vec<RawNote>,
}

const CAND_TRIGGERS: &[&[u8]] = &[
    b"model",
    b"engine",
    b"deployment",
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
    b"gpt",
    b"o1",
    b"o3",
    b"o4",
    b"o5",
    b"claude",
    b"gemini",
    b"command",
    b"grok",
    b"llama",
    b"nova",
    b"embed",
];

const CLOUD_PROVIDERS: &[&str] = &["azure-ai-foundry", "aws-bedrock", "vertex-ai"];
const GATEWAY_PROVIDERS: &[&str] = &["openrouter", "litellm", "portkey", "ai-gateway"];

pub struct Scanner {
    entries: HashMap<String, KeyEntry>,
    keys: Vec<String>,
    ac: AhoCorasick,
    signals: SignalMatcher,
    cand_trigger_ac: AhoCorasick,
}

#[inline]
fn is_model_id_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')
}

#[inline]
fn is_route_boundary_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'-')
}

fn literal_occurrence_index(line: &str, matched: &str, match_start: usize) -> usize {
    if matched.is_empty() {
        return 0;
    }
    let mut idx = 0usize;
    let mut pos = 0usize;
    while let Some(rel) = line[pos..].find(matched) {
        let abs = pos + rel;
        if abs == match_start {
            return idx;
        }
        idx += 1;
        pos = abs + matched.len();
    }
    0
}

fn route_usage(via: &str) -> &'static str {
    if CLOUD_PROVIDERS.contains(&via) {
        "cloud-provider"
    } else if GATEWAY_PROVIDERS.contains(&via) {
        "gateway"
    } else {
        "model-reference"
    }
}

fn find_route_matches(line: &str, needle: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    if needle.is_empty() {
        return out;
    }
    let bytes = line.as_bytes();
    let nlen = needle.len();
    let mut pos = 0usize;
    while let Some(rel) = line[pos..].find(needle) {
        let start = pos + rel;
        let end = start + nlen;
        let left_ok = start == 0 || !is_route_boundary_byte(bytes[start - 1]);
        let right_ok = end == bytes.len() || !is_route_boundary_byte(bytes[end]);
        if left_ok && right_ok {
            out.push((start, end));
            pos = end;
        } else {
            pos = start + 1;
            while pos < line.len() && !line.is_char_boundary(pos) {
                pos += 1;
            }
        }
    }
    out
}

impl Scanner {
    pub fn new(key_entries: Vec<KeyEntry>) -> Self {
        let mut entries: HashMap<String, KeyEntry> = HashMap::with_capacity(key_entries.len());
        let mut keys: Vec<String> = Vec::with_capacity(key_entries.len());
        for ke in key_entries {
            keys.push(ke.key.clone());
            entries.insert(ke.key.clone(), ke);
        }
        keys.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        let ac = AhoCorasick::build(&keys, false);
        let signals = SignalMatcher::new();
        let cand_trigger_ac = AhoCorasick::build(CAND_TRIGGERS, true);
        Self {
            entries,
            keys,
            ac,
            signals,
            cand_trigger_ac,
        }
    }

    pub fn key_count(&self) -> usize {
        self.keys.len()
    }

    fn classify_ref(
        &self,
        classified_file: &str,
        line_num: usize,
        lines: &[&str],
        file_sig_mask: u16,
        publisher: &str,
    ) -> (String, String, String, String) {
        if file_sig_mask != 0 {
            let start = line_num.saturating_sub(8);
            let end = (line_num + 4).min(lines.len());
            let mut found: Vec<(usize, SignalMatch)> = Vec::new();
            for (offset, l) in lines[start..end].iter().enumerate() {
                let idx = start + offset;
                let dist = (idx + 1).abs_diff(line_num);
                for sig in self.signals.find_signals_in_line(l, file_sig_mask) {
                    found.push((dist, sig));
                }
            }
            found.sort_by_key(|(dist, _)| *dist);
            if let Some((_, nearest)) = found.first() {
                let has_competing = found
                    .iter()
                    .any(|(_, s)| s.usage == "cloud-provider" || s.usage == "gateway");
                let norm_prov = if nearest.provider == "google-gemini" {
                    "google"
                } else {
                    nearest.provider
                };
                let provider_matches = nearest.usage != "direct-api" || norm_prov == publisher;
                let confidence =
                    if nearest.usage == "direct-api" && !has_competing && provider_matches {
                        "high"
                    } else {
                        "medium"
                    };
                let evidence = if provider_matches {
                    nearest.evidence.to_string()
                } else {
                    format!(
                        "{}; signal provider {} differs from model publisher {}",
                        nearest.evidence, nearest.provider, publisher
                    )
                };
                return (
                    nearest.usage.to_string(),
                    nearest.provider.to_string(),
                    confidence.to_string(),
                    evidence,
                );
            }
        }

        let lower = classified_file.to_lowercase();
        if lower.contains("azure") {
            return (
                "cloud-provider".to_string(),
                "azure-ai-foundry".to_string(),
                "low".to_string(),
                "azure-like file path".to_string(),
            );
        }
        if lower.contains("bedrock") {
            return (
                "cloud-provider".to_string(),
                "aws-bedrock".to_string(),
                "low".to_string(),
                "bedrock-like file path".to_string(),
            );
        }
        if lower.contains("vertex") {
            return (
                "cloud-provider".to_string(),
                "vertex-ai".to_string(),
                "low".to_string(),
                "vertex-like file path".to_string(),
            );
        }

        (
            "model-reference".to_string(),
            publisher.to_string(),
            "medium".to_string(),
            "tracked model ID or alias".to_string(),
        )
    }

    // Platform-independent scanning kernel operating on raw file bytes.
    pub fn scan_content(
        &self,
        file: &str,
        classified_file: &str,
        bytes: &[u8],
        mapped_routes: &[MappedRoute],
    ) -> FileScanResult {
        let mut out = FileScanResult::default();
        let text = match std::str::from_utf8(bytes) {
            Ok(s) => s.strip_prefix('\u{feff}').unwrap_or(s),
            Err(e) => {
                out.notes.push(RawNote {
                    reason: "invalid-utf8",
                    message: Some(e.to_string()),
                });
                return out;
            }
        };

        if is_model_eol_document(file, text) {
            out.notes.push(RawNote {
                reason: "model-eol-document-skipped",
                message: None,
            });
            return out;
        }
        if is_generated_source(text) {
            out.notes.push(RawNote {
                reason: "generated-artifact-skipped",
                message: None,
            });
            return out;
        }

        let tbytes = text.as_bytes();
        let has_routes = !mapped_routes.is_empty();

        // Single pass over raw bytes for model keys.
        let mut raw_ac_hits: Vec<(usize, usize, usize)> = Vec::new();
        self.ac.find_overlapping(tbytes, |start, end, pat_idx| {
            if start > 0 && is_model_id_byte(tbytes[start - 1]) {
                return;
            }
            if end < tbytes.len() && is_model_id_byte(tbytes[end]) {
                return;
            }
            raw_ac_hits.push((start, end, pat_idx));
        });

        // Single pass over raw bytes for signal triggers (captures both bitmask and offsets).
        let mut file_sig_mask = 0u16;
        let mut sig_offsets: Vec<usize> = Vec::new();
        self.signals
            .for_each_trigger_hit(tbytes, |start, sig_idx| {
                file_sig_mask |= 1u16 << sig_idx;
                sig_offsets.push(start);
            });

        // Single pass over raw bytes for candidate triggers (only if file contains quotes).
        let mut cand_offsets: Vec<usize> = Vec::new();
        if tbytes.iter().any(|&b| b == b'"' || b == b'\'') {
            self.cand_trigger_ac.find_overlapping(tbytes, |start, _, _| {
                cand_offsets.push(start);
            });
        }

        if raw_ac_hits.is_empty()
            && file_sig_mask == 0
            && cand_offsets.is_empty()
            && !has_routes
        {
            return out;
        }

        let mut line_starts: Vec<usize> = Vec::new();
        line_starts.push(0);
        for (idx, &b) in tbytes.iter().enumerate() {
            if b == b'\n' {
                line_starts.push(idx + 1);
            }
        }
        let line_of = |byte_offset: usize| -> usize {
            match line_starts.binary_search(&byte_offset) {
                Ok(i) => i,
                Err(i) => i - 1,
            }
        };
        let lines: Vec<&str> = text.split('\n').collect();

        let mut ac_by_line: BTreeMap<usize, Vec<(usize, usize, &str)>> = BTreeMap::new();
        let mut active_lines: BTreeMap<usize, u8> = BTreeMap::new();
        const FLAG_AC: u8 = 1;
        const FLAG_SIG: u8 = 2;
        const FLAG_CAND: u8 = 4;
        const FLAG_ROUTE: u8 = 8;

        for (start, end, pat_idx) in raw_ac_hits {
            let li = line_of(start);
            let ls = line_starts[li];
            ac_by_line.entry(li).or_default().push((
                start - ls,
                end - ls,
                self.keys[pat_idx].as_str(),
            ));
            *active_lines.entry(li).or_insert(0) |= FLAG_AC;
        }
        for start in sig_offsets {
            *active_lines.entry(line_of(start)).or_insert(0) |= FLAG_SIG;
        }
        for start in cand_offsets {
            *active_lines.entry(line_of(start)).or_insert(0) |= FLAG_CAND;
        }
        if has_routes {
            for route in mapped_routes {
                if route.match_str.is_empty() {
                    continue;
                }
                let mut pos = 0usize;
                while let Some(rel) = text[pos..].find(&route.match_str) {
                    let abs = pos + rel;
                    *active_lines.entry(line_of(abs)).or_insert(0) |= FLAG_ROUTE;
                    pos = abs + route.match_str.len();
                }
            }
        }

        for (li, flags) in active_lines {
            let line_num = li + 1;
            let line_text = lines[li];
            let mut mapped_sources: HashSet<&str> = HashSet::new();
            let mut mapped_spans: Vec<(usize, usize)> = Vec::new();
            let mut route_providers: HashSet<&str> = HashSet::new();

            if (flags & FLAG_ROUTE) != 0 {
                for route in mapped_routes {
                    let Some(rec) = self.entries.get(&route.model) else {
                        continue;
                    };
                    for (start, end) in find_route_matches(line_text, &route.match_str) {
                        mapped_sources.insert(route.match_str.as_str());
                        mapped_spans.push((start, end));
                        route_providers.insert(route.via.as_str());
                        let occ = literal_occurrence_index(line_text, &route.match_str, start);
                        out.model_refs.push(RawModelRef {
                            line: line_num,
                            matched: route.match_str.clone(),
                            id: rec.id.clone(),
                            usage: route_usage(&route.via).to_string(),
                            resolved_provider: route.via.clone(),
                            confidence: "high".to_string(),
                            evidence: format!("configured route {} via {}", route.index, route.via),
                            occurrence: occ,
                            route_index: Some(route.index),
                            mapped_from: Some(route.match_str.clone()),
                        });
                    }
                }
            }

            if (flags & FLAG_AC) != 0 {
                if let Some(mut valid) = ac_by_line.remove(&li) {
                    if valid.len() > 1 {
                        valid.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));
                    }
                    let mut cursor = 0usize;
                    for (start, end, key) in valid {
                        if start < cursor {
                            continue;
                        }
                        cursor = end;
                        if mapped_spans.iter().any(|&(ms, me)| start >= ms && end <= me) {
                            continue;
                        }
                        let rec = &self.entries[key];
                        let (usage, provider, confidence, evidence) = self.classify_ref(
                            classified_file,
                            line_num,
                            &lines,
                            file_sig_mask,
                            &rec.publisher,
                        );
                        let occ = literal_occurrence_index(line_text, key, start);
                        out.model_refs.push(RawModelRef {
                            line: line_num,
                            matched: key.to_string(),
                            id: rec.id.clone(),
                            usage,
                            resolved_provider: provider,
                            confidence,
                            evidence,
                            occurrence: occ,
                            route_index: None,
                            mapped_from: None,
                        });
                    }
                }
            }

            if (flags & FLAG_CAND) != 0 {
                for cand in find_candidates_in_line(line_text) {
                    if mapped_sources.contains(cand.as_str())
                        || is_known_model(&cand, &self.entries)
                        || is_obvious_candidate_noise(&cand)
                    {
                        continue;
                    }
                    let (usage, provider, confidence, evidence) = self.classify_ref(
                        classified_file,
                        line_num,
                        &lines,
                        file_sig_mask,
                        "unknown",
                    );
                    let adj_conf = if confidence == "high" {
                        "medium"
                    } else {
                        "low"
                    };
                    out.candidate_refs.push(RawCandidateRef {
                        line: line_num,
                        matched: cand,
                        usage,
                        resolved_provider: provider,
                        confidence: adj_conf.to_string(),
                        evidence,
                    });
                }
            }

            if (flags & FLAG_SIG) != 0 {
                for sig in self.signals.find_signals_in_line(line_text, file_sig_mask) {
                    if route_providers.contains(sig.provider) {
                        continue;
                    }
                    out.signals.push(RawSignal {
                        line: line_num,
                        usage: sig.usage,
                        provider: sig.provider,
                        matched: sig.matched,
                        evidence: sig.evidence,
                    });
                }
            }
        }

        out
    }

    pub fn scan_file_job(&self, job: &FileJob) -> FileScanResult {
        match fs::read(&job.file) {
            Ok(bytes) => {
                self.scan_content(&job.file, &job.classified_file, &bytes, &job.mapped_routes)
            }
            Err(e) => FileScanResult {
                notes: vec![RawNote {
                    reason: "unreadable-file",
                    message: Some(e.to_string()),
                }],
                ..FileScanResult::default()
            },
        }
    }

    pub fn scan_batch_parallel(&self, jobs: &[FileJob], threads: usize) -> Vec<FileScanResult> {
        let total = jobs.len();
        if total == 0 {
            return Vec::new();
        }
        let worker_count = threads.max(1).min(total);
        if worker_count == 1 {
            return jobs.iter().map(|j| self.scan_file_job(j)).collect();
        }

        let next_idx = AtomicUsize::new(0);
        let mut per_worker: Vec<Vec<(usize, FileScanResult)>> =
            (0..worker_count).map(|_| Vec::new()).collect();

        std::thread::scope(|scope| {
            for slot in &mut per_worker {
                let next_ref = &next_idx;
                scope.spawn(move || loop {
                    let i = next_ref.fetch_add(1, Ordering::Relaxed);
                    if i >= total {
                        break;
                    }
                    let res = self.scan_file_job(&jobs[i]);
                    slot.push((i, res));
                });
            }
        });

        let mut ordered: Vec<Option<FileScanResult>> = (0..total).map(|_| None).collect();
        for bucket in per_worker {
            for (idx, res) in bucket {
                ordered[idx] = Some(res);
            }
        }
        ordered.into_iter().map(|o| o.unwrap_or_default()).collect()
    }
}
