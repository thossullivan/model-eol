use std::collections::HashSet;
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::io::{self, Read, Write as _};
use std::path::{Path, PathBuf};
use std::process::{self, Command};
use std::time::Instant;

use model_eol_scan::feed::{
    current_epoch_ms, evaluate_feed, evaluate_feed_registry_rows, parse_and_validate_feed,
    parse_rfc3339_ms, EvalOptions, EvaluatedLifecycle, RegistryRow, DEFAULT_RETIRING_DAYS,
};
use model_eol_scan::json::{parse_json, write_json_str};
use model_eol_scan::scanner::{FileJob, FileScanResult, KeyEntry, MappedRoute, Scanner};
use model_eol_scan::PROTOCOL_VERSION;

const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_FILES: usize = 100_000;

const CODE_EXT: &[&str] = &[
    ".c", ".cc", ".cjs", ".cpp", ".cs", ".cxx", ".go", ".h", ".hpp", ".java", ".js", ".jsx",
    ".kt", ".kts", ".m", ".mjs", ".mm", ".php", ".py", ".rb", ".rs", ".scala", ".sh", ".swift",
    ".ts", ".tsx", ".baml", ".cfg", ".env", ".ini", ".json", ".toml", ".yaml", ".yml", ".sql",
    ".tf", ".tfvars",
];

const DOC_EXT: &[&str] = &[".md", ".mdx", ".txt", ".rst"];

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".astro",
    ".worktrees",
    ".mypy_cache",
    ".ruff_cache",
    ".pytest_cache",
    ".tox",
    ".terraform",
    "target",
    "vendor",
    "coverage",
    "logs",
    "tmp",
];

fn default_threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
}

fn run_batch() -> Result<(), String> {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|e| format!("failed to read batch stdin: {e}"))?;
    let root = parse_json(&input).map_err(|e| format!("invalid batch JSON: {e}"))?;
    let proto = root
        .get("protocol")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing protocol field".to_string())?;
    if proto != PROTOCOL_VERSION {
        return Err(format!(
            "unsupported protocol {:?}; expected {:?}",
            proto, PROTOCOL_VERSION
        ));
    }

    let raw_keys = root
        .get("keys")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "missing keys array".to_string())?;
    let mut keys = Vec::with_capacity(raw_keys.len());
    for item in raw_keys {
        let key = item
            .get("key")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "key entry missing key".to_string())?;
        let id = item
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "key entry missing id".to_string())?;
        let publisher = item
            .get("publisher")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "key entry missing publisher".to_string())?;
        keys.push(KeyEntry {
            key: key.to_string(),
            id: id.to_string(),
            publisher: publisher.to_string(),
        });
    }

    let raw_files = root
        .get("files")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "missing files array".to_string())?;
    let mut jobs = Vec::with_capacity(raw_files.len());
    for item in raw_files {
        let file = item
            .get("file")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "file job missing file".to_string())?;
        let classified_file = item
            .get("classifiedFile")
            .and_then(|v| v.as_str())
            .unwrap_or(file);
        let mut mapped_routes = Vec::new();
        if let Some(arr) = item.get("mappedRoutes").and_then(|v| v.as_array()) {
            for r in arr {
                let index = r
                    .get("index")
                    .and_then(|v| v.as_i64())
                    .ok_or_else(|| "mappedRoute missing index".to_string())?
                    as usize;
                let via = r
                    .get("via")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "mappedRoute missing via".to_string())?;
                let match_str = r
                    .get("match")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "mappedRoute missing match".to_string())?;
                let model = r
                    .get("model")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "mappedRoute missing model".to_string())?;
                mapped_routes.push(MappedRoute {
                    index,
                    via: via.to_string(),
                    match_str: match_str.to_string(),
                    model: model.to_string(),
                });
            }
        }
        jobs.push(FileJob {
            file: file.to_string(),
            classified_file: classified_file.to_string(),
            mapped_routes,
        });
    }

    let threads = root
        .get("threads")
        .and_then(|v| v.as_i64())
        .filter(|&n| n > 0)
        .map(|n| n as usize)
        .unwrap_or_else(default_threads);

    let scanner = Scanner::new(keys);
    let results = scanner.scan_batch_parallel(&jobs, threads);

    let mut out = String::with_capacity(results.len() * 64 + 64);
    out.push_str("{\"protocol\":");
    write_json_str(&mut out, PROTOCOL_VERSION);
    out.push_str(",\"results\":[");
    for (idx, res) in results.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        write_file_result(&mut out, res);
    }
    out.push_str("]}\n");

    let mut stdout = io::stdout().lock();
    stdout
        .write_all(out.as_bytes())
        .map_err(|e| format!("failed to write batch stdout: {e}"))?;
    Ok(())
}

fn write_file_result(out: &mut String, res: &FileScanResult) {
    out.push_str("{\"modelRefs\":[");
    for (i, m) in res.model_refs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "{{\"line\":{},\"matched\":", m.line);
        write_json_str(out, &m.matched);
        out.push_str(",\"id\":");
        write_json_str(out, &m.id);
        out.push_str(",\"usage\":");
        write_json_str(out, &m.usage);
        out.push_str(",\"provider\":");
        write_json_str(out, &m.resolved_provider);
        out.push_str(",\"confidence\":");
        write_json_str(out, &m.confidence);
        out.push_str(",\"evidence\":");
        write_json_str(out, &m.evidence);
        let _ = write!(out, ",\"occurrence\":{},\"routeIndex\":", m.occurrence);
        match m.route_index {
            Some(idx) => {
                let _ = write!(out, "{}", idx);
            }
            None => out.push_str("null"),
        }
        out.push_str(",\"mappedFrom\":");
        match &m.mapped_from {
            Some(s) => write_json_str(out, s),
            None => out.push_str("null"),
        }
        out.push('}');
    }
    out.push_str("],\"candidateRefs\":[");
    for (i, c) in res.candidate_refs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "{{\"line\":{},\"matched\":", c.line);
        write_json_str(out, &c.matched);
        out.push_str(",\"usage\":");
        write_json_str(out, &c.usage);
        out.push_str(",\"provider\":");
        write_json_str(out, &c.resolved_provider);
        out.push_str(",\"confidence\":");
        write_json_str(out, &c.confidence);
        out.push_str(",\"evidence\":");
        write_json_str(out, &c.evidence);
        out.push('}');
    }
    out.push_str("],\"signals\":[");
    for (i, s) in res.signals.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "{{\"line\":{},\"usage\":", s.line);
        write_json_str(out, s.usage);
        out.push_str(",\"provider\":");
        write_json_str(out, s.provider);
        out.push_str(",\"matched\":");
        write_json_str(out, &s.matched);
        out.push_str(",\"evidence\":");
        write_json_str(out, s.evidence);
        out.push('}');
    }
    out.push_str("],\"notes\":[");
    for (i, n) in res.notes.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"reason\":");
        write_json_str(out, n.reason);
        if let Some(msg) = &n.message {
            out.push_str(",\"message\":");
            write_json_str(out, msg);
        }
        out.push('}');
    }
    out.push_str("]}");
}

fn is_scannable(path: &Path, include_docs: bool) -> bool {
    let Some(base) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if base == ".model-eol.json" {
        return false;
    }
    if base == ".env" || base.starts_with(".env.") {
        return true;
    }
    let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
        return false;
    };
    let dot = format!(".{}", ext);
    CODE_EXT.contains(&dot.as_str()) || (include_docs && DOC_EXT.contains(&dot.as_str()))
}

fn load_feeds_dir(feeds_dir: &Path) -> Result<(Vec<KeyEntry>, usize), String> {
    let mut paths: Vec<PathBuf> = fs::read_dir(feeds_dir)
        .map_err(|e| format!("read feeds dir {}: {e}", feeds_dir.display()))?
        .filter_map(|e| e.ok().map(|d| d.path()))
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("json"))
        .collect();
    paths.sort();

    let mut entries = Vec::new();
    let mut feed_count = 0usize;
    for path in paths {
        let text = fs::read_to_string(&path)
            .map_err(|e| format!("read feed {}: {e}", path.display()))?;
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        let val = parse_json(text).map_err(|e| format!("parse {}: {e}", path.display()))?;
        if val.get("spec").and_then(|v| v.as_str()) != Some("model-eol/0.1") {
            return Err(format!("unsupported feed spec in {}", path.display()));
        }
        let publisher = val
            .get("publisher")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("missing publisher in {}", path.display()))?;
        feed_count += 1;
        if let Some(models) = val.get("models").and_then(|v| v.as_array()) {
            for m in models {
                let id = m
                    .get("id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| format!("model missing id in {}", path.display()))?;
                entries.push(KeyEntry {
                    key: id.to_string(),
                    id: id.to_string(),
                    publisher: publisher.to_string(),
                });
                if let Some(aliases) = m.get("aliases").and_then(|v| v.as_array()) {
                    for a in aliases {
                        if let Some(alias) = a.as_str() {
                            entries.push(KeyEntry {
                                key: alias.to_string(),
                                id: id.to_string(),
                                publisher: publisher.to_string(),
                            });
                        }
                    }
                }
            }
        }
    }
    Ok((entries, feed_count))
}

fn git_root_for(target: &Path) -> Option<PathBuf> {
    let cwd = if target.is_dir() {
        target
    } else {
        target.parent()?
    };
    let out = Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        fs::canonicalize(s).ok()
    }
}

fn walk_dir_rec(
    dir: &Path,
    include_docs: bool,
    files: &mut Vec<PathBuf>,
    seen: &mut HashSet<PathBuf>,
    notes_count: &mut usize,
    stopped: &mut bool,
) {
    if *stopped {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        *notes_count += 1;
        return;
    };
    let mut entries: Vec<_> = rd.filter_map(|e| e.ok()).collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if *stopped {
            return;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            *notes_count += 1;
            continue;
        };
        if ft.is_symlink() {
            *notes_count += 1;
            continue;
        }
        if ft.is_dir() {
            if let Some(name) = entry.file_name().to_str() {
                if SKIP_DIRS.contains(&name) {
                    continue;
                }
            }
            walk_dir_rec(&path, include_docs, files, seen, notes_count, stopped);
        } else if ft.is_file() && is_scannable(&path, include_docs) && seen.insert(path.clone()) {
            let Ok(meta) = entry.metadata() else {
                *notes_count += 1;
                continue;
            };
            if meta.len() > MAX_FILE_BYTES {
                *notes_count += 1;
                continue;
            }
            if files.len() >= MAX_FILES {
                *stopped = true;
                *notes_count += 1;
                return;
            }
            files.push(path);
        }
    }
}

fn collect_standalone(target: &Path, include_docs: bool, no_git: bool) -> (Vec<PathBuf>, usize) {
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    let mut notes = 0usize;
    let mut stopped = false;
    let resolved = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());

    if !no_git {
        if let Some(root) = git_root_for(&resolved) {
            let rel = resolved
                .strip_prefix(&root)
                .ok()
                .filter(|p| !p.as_os_str().is_empty())
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".to_string());

            let root_ref = root.as_path();
            let rel_ref = rel.as_str();
            let (list_res, stage_res) = std::thread::scope(|s| {
                let h1 = s.spawn(move || {
                    Command::new("git")
                        .args([
                            "--literal-pathspecs",
                            "ls-files",
                            "-z",
                            "--cached",
                            "--others",
                            "--exclude-standard",
                            "--",
                            rel_ref,
                        ])
                        .current_dir(root_ref)
                        .output()
                });
                let h2 = s.spawn(move || {
                    Command::new("git")
                        .args([
                            "--literal-pathspecs",
                            "ls-files",
                            "-z",
                            "--cached",
                            "--stage",
                            "--",
                            rel_ref,
                        ])
                        .current_dir(root_ref)
                        .output()
                });
                (h1.join().unwrap(), h2.join().unwrap())
            });

            if let (Ok(list), Ok(stage)) = (list_res, stage_res) {
                if list.status.success() && stage.status.success() {
                    let mut gitlinks: HashSet<String> = HashSet::new();
                    for rec in stage.stdout.split(|&b| b == 0) {
                        if rec.is_empty() {
                            continue;
                        }
                        if let Some(tab) = rec.iter().position(|&b| b == b'\t') {
                            if rec[..tab].starts_with(b"160000 ") {
                                gitlinks
                                    .insert(String::from_utf8_lossy(&rec[tab + 1..]).into_owned());
                            }
                        }
                    }
                    let mut candidates: Vec<PathBuf> = Vec::new();
                    for rec in list.stdout.split(|&b| b == 0) {
                        if rec.is_empty() {
                            continue;
                        }
                        let rel_file = String::from_utf8_lossy(rec);
                        let abs = root.join(rel_file.as_ref());
                        if gitlinks.contains(rel_file.as_ref()) || rel_file.ends_with('/') {
                            notes += 1;
                            continue;
                        }
                        if rel_file.split('/').any(|p| SKIP_DIRS.contains(&p)) {
                            continue;
                        }
                        if seen.insert(abs.clone()) {
                            candidates.push(abs);
                        }
                    }
                    for abs in candidates {
                        let Ok(meta) = fs::symlink_metadata(&abs) else {
                            notes += 1;
                            continue;
                        };
                        if meta.file_type().is_symlink() {
                            notes += 1;
                            continue;
                        }
                        if !meta.is_file() || !is_scannable(&abs, include_docs) {
                            continue;
                        }
                        if meta.len() > MAX_FILE_BYTES {
                            notes += 1;
                            continue;
                        }
                        if files.len() >= MAX_FILES {
                            notes += 1;
                            break;
                        }
                        files.push(abs);
                    }
                    return (files, notes);
                }
            }
        }
    }

    if resolved.is_dir() {
        walk_dir_rec(&resolved, include_docs, &mut files, &mut seen, &mut notes, &mut stopped);
    } else if is_scannable(&resolved, include_docs) {
        files.push(resolved);
    }
    (files, notes)
}

fn run_standalone(args: &[String]) -> Result<(), String> {
    let mut feeds_dir: Option<PathBuf> = None;
    let mut include_docs = false;
    let mut no_git = false;
    let mut threads = default_threads();
    let mut targets: Vec<PathBuf> = Vec::new();

    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--feeds" => {
                i += 1;
                feeds_dir = Some(PathBuf::from(
                    args.get(i).ok_or_else(|| "--feeds requires a path".to_string())?,
                ));
            }
            "--threads" => {
                i += 1;
                threads = args
                    .get(i)
                    .ok_or_else(|| "--threads requires a number".to_string())?
                    .parse::<usize>()
                    .map_err(|_| "--threads must be a positive integer".to_string())?;
            }
            "--include-docs" => include_docs = true,
            "--no-git" => no_git = true,
            flag if flag.starts_with('-') => {
                return Err(format!("unknown option {}", flag));
            }
            path => targets.push(PathBuf::from(path)),
        }
        i += 1;
    }

    if targets.is_empty() {
        return Err("usage: model-eol-scan [--batch | --version | --feeds DIR [--no-git] [--include-docs] PATH...]".to_string());
    }
    let feeds_dir = feeds_dir.ok_or_else(|| "--feeds DIR is required in standalone mode".to_string())?;
    let t0 = Instant::now();
    let (entries, feed_count) = load_feeds_dir(&feeds_dir)?;
    let scanner = Scanner::new(entries);
    let t1 = Instant::now();
    println!(
        "loadFeeds+buildAutomata: {:.1} ms ({} keys across {} feeds, {} threads)",
        (t1 - t0).as_secs_f64() * 1000.0,
        scanner.key_count(),
        feed_count,
        threads
    );

    for target in targets {
        let s0 = Instant::now();
        let (files, mut notes) = collect_standalone(&target, include_docs, no_git);
        let c1 = Instant::now();
        let jobs: Vec<FileJob> = files
            .iter()
            .map(|p| {
                let s = p.to_string_lossy().into_owned();
                FileJob {
                    classified_file: s.clone(),
                    file: s,
                    mapped_routes: Vec::new(),
                }
            })
            .collect();
        let results = scanner.scan_batch_parallel(&jobs, threads);
        let mut model_refs = 0usize;
        let mut candidate_refs = 0usize;
        let mut integration_hints = 0usize;
        for r in &results {
            model_refs += r.model_refs.len();
            candidate_refs += r.candidate_refs.len();
            integration_hints += r.signals.len();
            notes += r.notes.len();
        }
        let s1 = Instant::now();
        println!(
            "{} | files={} | collect={:.1} ms | fullScan={:.1} ms | scanOnly={:.1} ms | modelRefs={} candidateRefs={} integrationHints={} notes={}",
            target.display(),
            files.len(),
            (c1 - s0).as_secs_f64() * 1000.0,
            (s1 - s0).as_secs_f64() * 1000.0,
            (s1 - c1).as_secs_f64() * 1000.0,
            model_refs,
            candidate_refs,
            integration_hints,
            notes
        );
    }
    Ok(())
}

fn write_opt_str(out: &mut String, val: &Option<String>) {
    match val {
        Some(s) => write_json_str(out, s),
        None => out.push_str("null"),
    }
}

fn write_evaluated_lifecycle(out: &mut String, ev: &EvaluatedLifecycle) {
    out.push_str("{\"id\":");
    write_json_str(out, &ev.id);
    out.push_str(",\"aliases\":[");
    for (i, a) in ev.aliases.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_json_str(out, a);
    }
    out.push_str("],\"publisher\":");
    write_json_str(out, &ev.publisher);
    out.push_str(",\"status\":");
    write_json_str(out, ev.status.as_str());
    out.push_str(",\"shutdown\":");
    write_opt_str(out, &ev.shutdown);
    out.push_str(",\"date_precision\":");
    write_opt_str(out, &ev.date_precision);
    out.push_str(",\"distribution_status\":");
    write_opt_str(out, &ev.distribution_status);
    out.push_str(",\"via\":");
    write_opt_str(out, &ev.via);
    out.push_str(",\"days\":");
    match ev.days {
        Some(d) => {
            let _ = write!(out, "{}", d);
        }
        None => out.push_str("null"),
    }
    out.push_str(",\"safe_until\":");
    write_opt_str(out, &ev.safe_until);
    out.push_str(",\"replacement\":");
    write_opt_str(out, &ev.replacement);
    out.push_str(",\"replacement_options\":[");
    for (i, ro) in ev.replacement_options.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_json_str(out, ro);
    }
    out.push_str("],\"replacement_note\":");
    write_opt_str(out, &ev.replacement_note);
    out.push_str(",\"evidence_url\":");
    write_opt_str(out, &ev.evidence_url);
    out.push_str(",\"checked_at\":");
    write_json_str(out, &ev.checked_at);
    out.push('}');
}

fn write_registry_row(out: &mut String, row: &RegistryRow) {
    out.push_str("{\"id\":");
    write_json_str(out, &row.id);
    out.push_str(",\"provider\":");
    write_json_str(out, &row.provider);
    out.push_str(",\"status\":");
    write_json_str(out, row.status.as_str());
    out.push_str(",\"shutdown\":");
    write_opt_str(out, &row.shutdown);
    out.push_str(",\"date_precision\":");
    write_opt_str(out, &row.date_precision);
    out.push_str(",\"replacement\":");
    write_opt_str(out, &row.replacement);
    out.push_str(",\"evidence\":[");
    for (i, e) in row.evidence.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"kind\":");
        write_json_str(out, e.kind);
        out.push_str(",\"url\":");
        write_json_str(out, &e.url);
        out.push_str(",\"checkedAt\":");
        write_json_str(out, &e.checked_at);
        out.push('}');
    }
    out.push_str("]}");
}

fn run_eval_feed(args: &[String]) -> Result<(), String> {
    let mut file_path: Option<PathBuf> = None;
    let mut via: Option<String> = None;
    let mut days: i64 = DEFAULT_RETIRING_DAYS;
    let mut now_ms: Option<i64> = None;
    let mut allow_http_evidence = false;
    let mut check_future_generated = false;
    let mut format = "lifecycle".to_string();

    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--file" => {
                i += 1;
                file_path = Some(PathBuf::from(
                    args.get(i).ok_or_else(|| "--file requires a path".to_string())?,
                ));
            }
            "--via" => {
                i += 1;
                let v = args
                    .get(i)
                    .ok_or_else(|| "--via requires a channel".to_string())?;
                if v.is_empty() {
                    return Err("--via must be non-empty".to_string());
                }
                via = Some(v.clone());
            }
            "--days" => {
                i += 1;
                let raw = args
                    .get(i)
                    .ok_or_else(|| "--days requires a non-negative integer".to_string())?;
                days = raw
                    .parse::<i64>()
                    .ok()
                    .filter(|&n| n >= 0)
                    .ok_or_else(|| format!("--days must be a non-negative integer, got {}", raw))?;
            }
            "--now" => {
                i += 1;
                let raw = args
                    .get(i)
                    .ok_or_else(|| "--now requires an RFC 3339 timestamp".to_string())?;
                now_ms = Some(
                    parse_rfc3339_ms(raw).map_err(|m| format!("invalid --now {}: {}", raw, m))?,
                );
            }
            "--allow-http-evidence" => allow_http_evidence = true,
            "--check-future-generated" => check_future_generated = true,
            "--format" => {
                i += 1;
                let raw = args
                    .get(i)
                    .ok_or_else(|| "--format requires lifecycle or rows".to_string())?;
                if raw != "lifecycle" && raw != "rows" {
                    return Err(format!("--format must be lifecycle or rows, got {}", raw));
                }
                format = raw.clone();
            }
            other => return Err(format!("unknown eval-feed argument {}", other)),
        }
        i += 1;
    }

    let raw_json = match file_path {
        Some(path) => fs::read_to_string(&path)
            .map_err(|e| format!("failed to read {}: {}", path.display(), e))?,
        None => {
            let mut buf = String::new();
            io::stdin()
                .read_to_string(&mut buf)
                .map_err(|e| format!("failed to read stdin: {}", e))?;
            buf
        }
    };

    let resolved_now = now_ms.unwrap_or_else(current_epoch_ms);
    let feed = parse_and_validate_feed(&raw_json, Some(resolved_now), check_future_generated)
        .map_err(|e| e.to_string())?;
    let opts = EvalOptions {
        via: via.clone(),
        days,
        now_ms: resolved_now,
        require_https_evidence: !allow_http_evidence,
    };

    let mut out = String::with_capacity(feed.models.len() * 192 + 128);
    if format == "rows" {
        let rows = evaluate_feed_registry_rows(&feed, &opts).map_err(|e| e.to_string())?;
        out.push_str("{\"schema\":\"model-eol-scan/registry-rows@1\",\"rows\":[");
        for (idx, row) in rows.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            write_registry_row(&mut out, row);
        }
        out.push_str("]}\n");
    } else {
        let evaluated = evaluate_feed(&feed, &opts).map_err(|e| e.to_string())?;
        out.push_str("{\"schema\":\"model-eol-scan/eval-feed@1\",\"publisher\":");
        write_json_str(&mut out, &feed.publisher);
        out.push_str(",\"generated\":");
        write_json_str(&mut out, &feed.generated);
        out.push_str(",\"checked_at\":");
        write_json_str(&mut out, &feed.checked_at_utc());
        out.push_str(",\"via\":");
        write_opt_str(&mut out, &via);
        let _ = write!(out, ",\"days\":{},\"models\":[", days);
        for (idx, ev) in evaluated.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            write_evaluated_lifecycle(&mut out, ev);
        }
        out.push_str("]}\n");
    }

    let mut stdout = io::stdout().lock();
    stdout
        .write_all(out.as_bytes())
        .map_err(|e| format!("failed to write eval-feed stdout: {e}"))?;
    Ok(())
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let res = match args.first().map(String::as_str) {
        Some("--batch") => run_batch(),
        Some("eval-feed") => run_eval_feed(&args[1..]),
        Some("--version") => {
            println!("model-eol-scan {} ({})", env!("CARGO_PKG_VERSION"), PROTOCOL_VERSION);
            Ok(())
        }
        _ => run_standalone(&args),
    };
    if let Err(err) = res {
        eprintln!("model-eol-scan: {}", err);
        process::exit(2);
    }
}
