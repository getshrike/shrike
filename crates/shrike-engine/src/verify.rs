//! Project check execution and per-batch verification (Rust host path).
//!
//! Port of `packages/verifier/src/run/*` + `normalize.ts`: same safe
//! environment, shell, timeout/kill, output normalization, failure
//! signatures, and rerun semantics, so `verifyBatch` results are identical
//! to the TS verifier's for the same inputs.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::coverage::CoverageOut;

const DEFAULT_TIMEOUT_MS: u64 = 300_000;
const MAX_CAPTURE_BYTES: usize = 1_048_576;

const SAFE_ENV_KEYS: &[&str] = &[
    "PATH",
    "Path",
    "PATHEXT",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "ComSpec",
    "COMSPEC",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "NO_COLOR",
    "FORCE_COLOR",
    "CI",
];

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct CheckSpecIn {
    pub(crate) name: String,
    pub(crate) command: String,
    pub(crate) cwd: Option<String>,
    pub(crate) timeout_ms: Option<u64>,
    pub(crate) required: Option<bool>,
    pub(crate) reruns: Option<u32>,
    pub(crate) env: Option<BTreeMap<String, String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckResultOut {
    pub(crate) name: String,
    pub(crate) command: String,
    pub(crate) status: String,
    pub(crate) exit_code: Option<i32>,
    pub(crate) duration_ms: u64,
    pub(crate) output: String,
    pub(crate) signature: Option<String>,
    pub(crate) timed_out: bool,
    pub(crate) reruns: u32,
    pub(crate) flaky: bool,
    pub(crate) required: bool,
}

struct RawResult {
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    duration_ms: u64,
    timed_out: bool,
    spawn_error: Option<String>,
}

fn base_environment() -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for key in SAFE_ENV_KEYS {
        if let Some(value) = std::env::var_os(key) {
            env.insert((*key).to_string(), value.to_string_lossy().into_owned());
        }
    }
    env
}

fn shell_command() -> (String, Vec<String>) {
    if cfg!(windows) {
        let file = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
        (
            file,
            vec!["/d".to_string(), "/s".to_string(), "/c".to_string()],
        )
    } else {
        ("/bin/sh".to_string(), vec!["-c".to_string()])
    }
}

fn kill_group(child: &mut std::process::Child, signal: &str) {
    #[cfg(unix)]
    {
        if let Ok(pid) = i32::try_from(child.id()) {
            let _ = Command::new("kill")
                .args([signal, &format!("-{pid}")])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            return;
        }
    }
    let _ = child.kill();
}

fn execute_command(
    command: &str,
    cwd: &Path,
    timeout_ms: u64,
    extra_env: &BTreeMap<String, String>,
) -> RawResult {
    let started = Instant::now();
    let (file, prefix_args) = shell_command();
    let mut env = base_environment();
    env.extend(extra_env.iter().map(|(k, v)| (k.clone(), v.clone())));
    let mut cmd = Command::new(&file);
    cmd.args(&prefix_args)
        .arg(command)
        .current_dir(cwd)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            return RawResult {
                exit_code: None,
                stdout: String::new(),
                stderr: String::new(),
                duration_ms: started.elapsed().as_millis() as u64,
                timed_out: false,
                spawn_error: Some(error.to_string()),
            };
        }
    };
    let mut stdout_handle = child.stdout.take();
    let mut stderr_handle = child.stderr.take();
    let (stdout, stderr, status, timed_out) = std::thread::scope(|scope| {
        let stdout_thread = scope.spawn(move || {
            let mut buf = String::new();
            if let Some(mut pipe) = stdout_handle.take() {
                let mut bytes: Vec<u8> = Vec::new();
                let mut chunk = [0u8; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if bytes.len() < MAX_CAPTURE_BYTES {
                                let keep = (MAX_CAPTURE_BYTES - bytes.len()).min(n);
                                bytes.extend_from_slice(&chunk[..keep]);
                            }
                        }
                    }
                }
                buf = String::from_utf8_lossy(&bytes).into_owned();
            }
            buf
        });
        let stderr_thread = scope.spawn(move || {
            let mut buf = String::new();
            if let Some(mut pipe) = stderr_handle.take() {
                let mut bytes: Vec<u8> = Vec::new();
                let mut chunk = [0u8; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if bytes.len() < MAX_CAPTURE_BYTES {
                                let keep = (MAX_CAPTURE_BYTES - bytes.len()).min(n);
                                bytes.extend_from_slice(&chunk[..keep]);
                            }
                        }
                    }
                }
                buf = String::from_utf8_lossy(&bytes).into_owned();
            }
            buf
        });
        // Poll for exit with a hard timeout inside the scope so reader
        // threads always join after the child dies.
        let mut timed_out = false;
        let mut term_sent_at: Option<Instant> = None;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {
                    let elapsed = started.elapsed();
                    if timeout_ms > 0 && !timed_out && elapsed.as_millis() as u64 >= timeout_ms {
                        timed_out = true;
                        kill_group(&mut child, "-TERM");
                        term_sent_at = Some(Instant::now());
                    } else if timed_out
                        && term_sent_at.is_some_and(|at| at.elapsed() >= Duration::from_secs(1))
                    {
                        kill_group(&mut child, "-KILL");
                        term_sent_at = None;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break child.wait().expect("wait after try_wait error"),
            }
        };
        let stdout = stdout_thread.join().unwrap_or_default();
        let stderr = stderr_thread.join().unwrap_or_default();
        (stdout, stderr, status, timed_out)
    });
    RawResult {
        exit_code: status.code(),
        stdout,
        stderr,
        duration_ms: started.elapsed().as_millis() as u64,
        timed_out,
        spawn_error: None,
    }
}

fn combined_output(raw: &RawResult) -> String {
    let mut parts: Vec<&str> = Vec::new();
    if !raw.stdout.is_empty() {
        parts.push(&raw.stdout);
    }
    if !raw.stderr.is_empty() {
        parts.push(&raw.stderr);
    }
    if let Some(error) = &raw.spawn_error {
        parts.push(error);
    }
    parts.join("\n")
}

// ---- output normalization (port of verifier normalize.ts) ----

pub(crate) fn strip_ansi_pub(input: &str) -> String {
    strip_ansi(input)
}

fn strip_ansi(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\u{1b}' && i + 1 < chars.len() {
            let next = chars[i + 1];
            if next == ']' {
                // OSC: consume until BEL or ESC \
                i += 2;
                while i < chars.len() {
                    if chars[i] == '\u{7}' {
                        i += 1;
                        break;
                    }
                    if chars[i] == '\u{1b}' && i + 1 < chars.len() && chars[i + 1] == '\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            if next == '[' {
                i += 2;
                while i < chars.len() && ('\u{20}'..='\u{3f}').contains(&chars[i]) {
                    i += 1;
                }
                if i < chars.len() && ('\u{40}'..='\u{7e}').contains(&chars[i]) {
                    i += 1;
                }
                continue;
            }
            if ('\u{40}'..='\u{5f}').contains(&next) {
                i += 2;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

fn replace_literal_all(input: &str, needle: &str) -> String {
    if needle.is_empty() {
        return input.to_string();
    }
    let forward = needle.replace('\\', "/");
    let backward = forward.replace('/', "\\");
    input.replace(&forward, "").replace(&backward, "")
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_path_char(b: u8) -> bool {
    !(b.is_ascii_whitespace()
        || matches!(
            b,
            b';' | b':' | b'"' | b'\'' | b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}'
        ))
}

fn replace_absolute_paths(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut last = 0usize;
    while i < bytes.len() {
        let preceded_ok = i == 0 || !(is_word_byte(bytes[i - 1]) || bytes[i - 1] == b':');
        let prefix_len = if bytes[i] == b'/' {
            Some(1)
        } else if bytes[i].is_ascii_alphabetic()
            && bytes.get(i + 1) == Some(&b':')
            && matches!(bytes.get(i + 2), Some(b'/') | Some(b'\\'))
        {
            Some(3)
        } else {
            None
        };
        if preceded_ok && let Some(prefix) = prefix_len {
            let mut j = i + prefix;
            while j < bytes.len() && is_path_char(bytes[j]) {
                j += 1;
            }
            if j - i > prefix {
                let token = &input[i..j];
                let normalized = token.replace('\\', "/");
                let base = normalized.rsplit('/').next().unwrap_or("");
                out.push_str(&input[last..i]);
                out.push_str(base);
                i = j;
                last = j;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&input[last..]);
    out
}

fn digits(bytes: &[u8], mut i: usize, count: usize) -> Option<usize> {
    for _ in 0..count {
        if !bytes.get(i).is_some_and(u8::is_ascii_digit) {
            return None;
        }
        i += 1;
    }
    Some(i)
}

fn scan_replacement<F>(input: &str, replacement: &str, matcher: F) -> String
where
    F: Fn(&[u8], usize) -> Option<usize>,
{
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut last = 0usize;
    while i < bytes.len() {
        if let Some(end) = matcher(bytes, i) {
            out.push_str(&input[last..i]);
            out.push_str(replacement);
            i = end;
            last = end;
        } else {
            i += 1;
        }
    }
    out.push_str(&input[last..]);
    out
}

fn match_iso_timestamp(bytes: &[u8], start: usize) -> Option<usize> {
    if start > 0 && is_word_byte(bytes[start - 1]) {
        return None;
    }
    let mut i = digits(bytes, start, 4)?;
    if bytes.get(i) != Some(&b'-') {
        return None;
    }
    i = digits(bytes, i + 1, 2)?;
    if bytes.get(i) != Some(&b'-') {
        return None;
    }
    i = digits(bytes, i + 1, 2)?;
    if bytes.get(i) != Some(&b'T') {
        return None;
    }
    i = digits(bytes, i + 1, 2)?;
    if bytes.get(i) != Some(&b':') {
        return None;
    }
    i = digits(bytes, i + 1, 2)?;
    if bytes.get(i) != Some(&b':') {
        return None;
    }
    i = digits(bytes, i + 1, 2)?;
    if bytes.get(i) == Some(&b'.') {
        let frac_start = i + 1;
        i = digits(bytes, frac_start, 1)?;
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    match bytes.get(i) {
        Some(b'Z') => i += 1,
        Some(b'+') | Some(b'-') => {
            let tz = digits(bytes, i + 1, 2)?;
            i = if bytes.get(tz) == Some(&b':') {
                digits(bytes, tz + 1, 2)?
            } else {
                digits(bytes, tz, 2)?
            };
        }
        _ => {}
    }
    if i < bytes.len() && is_word_byte(bytes[i]) {
        return None;
    }
    Some(i)
}

fn match_date(bytes: &[u8], start: usize) -> Option<usize> {
    if start > 0 && is_word_byte(bytes[start - 1]) {
        return None;
    }
    let mut i = digits(bytes, start, 4)?;
    if bytes.get(i) != Some(&b'-') {
        return None;
    }
    i = digits(bytes, i + 1, 2)?;
    if bytes.get(i) != Some(&b'-') {
        return None;
    }
    i = digits(bytes, i + 1, 2)?;
    if i < bytes.len() && is_word_byte(bytes[i]) {
        return None;
    }
    Some(i)
}

/// Plain-duration units (no bare `s`/`m` — matches `DURATION_PATTERN`).
const DURATION_UNITS: &[&str] = &[
    "ns", "µs", "us", "ms", "sec", "secs", "second", "seconds", "min", "mins", "minute", "minutes",
];

/// Keyword-duration units (adds bare `s` and `m` — matches
/// `DURATION_WORD_PATTERN`).
const DURATION_WORD_UNITS: &[&str] = &[
    "ns", "µs", "us", "ms", "s", "sec", "secs", "second", "seconds", "m", "min", "mins", "minute",
    "minutes",
];

fn match_number(bytes: &[u8], mut i: usize) -> Option<usize> {
    let start = i;
    while bytes.get(i).is_some_and(u8::is_ascii_digit) {
        i += 1;
    }
    if i == start {
        return None;
    }
    if bytes.get(i) == Some(&b'.') {
        let frac = i + 1;
        let mut j = frac;
        while bytes.get(j).is_some_and(u8::is_ascii_digit) {
            j += 1;
        }
        if j > frac {
            i = j;
        }
    }
    Some(i)
}

fn match_duration_at(bytes: &[u8], start: usize) -> Option<usize> {
    if start > 0 && is_word_byte(bytes[start - 1]) {
        return None;
    }
    let mut i = match_number(bytes, start)?;
    while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
        i += 1;
    }
    // Include the skipped whitespace only when a unit follows (the regex
    // match spans it); otherwise this is not a duration.
    let text = std::str::from_utf8(&bytes[i..]).ok()?;
    let lower = text.to_ascii_lowercase();
    for unit in DURATION_UNITS {
        if lower.starts_with(unit) {
            let end = i + unit.len();
            if end >= bytes.len() || !is_word_byte(bytes[end]) {
                return Some(end);
            }
        }
    }
    None
}

fn match_duration_word_at(bytes: &[u8], start: usize) -> Option<usize> {
    if start > 0 && is_word_byte(bytes[start - 1]) {
        return None;
    }
    let text = std::str::from_utf8(&bytes[start..]).ok()?;
    let lower = text.to_ascii_lowercase();
    let keywords = ["duration", "elapsed", "time", "took", "finished"];
    let mut after_keyword: Option<usize> = None;
    for keyword in keywords {
        if lower.starts_with(keyword) {
            let mut i = start + keyword.len();
            if keyword == "finished" {
                // Optional `\s+in`.
                let save = i;
                while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
                    i += 1;
                }
                if i > save
                    && lower[start..]
                        .get(i - start..)
                        .is_some_and(|rest| rest.starts_with("in"))
                {
                    i += 2;
                } else {
                    i = save;
                }
            }
            after_keyword = Some(i);
            break;
        }
    }
    let mut i = after_keyword?;
    while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
        i += 1;
    }
    if matches!(bytes.get(i), Some(b':') | Some(b'=')) {
        i += 1;
    }
    while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
        i += 1;
    }
    let num_end = match_number(bytes, i)?;
    let mut j = num_end;
    while bytes.get(j).is_some_and(u8::is_ascii_whitespace) {
        j += 1;
    }
    let rest = std::str::from_utf8(&bytes[j..]).ok()?;
    let rest_lower = rest.to_ascii_lowercase();
    for unit in DURATION_WORD_UNITS {
        if rest_lower.starts_with(unit) {
            let end = j + unit.len();
            if end >= bytes.len() || !is_word_byte(bytes[end]) {
                return Some(end);
            }
        }
    }
    None
}

pub(crate) fn normalize_output(input: &str, cwd: &str, root: &str) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut text = input.replace("\r\n", "\n").replace('\r', "\n");
    text = strip_ansi(&text);
    text = text.replace('\0', "");
    for root_part in [cwd, root, home.as_str()] {
        if root_part.len() > 1 {
            text = replace_literal_all(&text, root_part);
        }
    }
    text = replace_absolute_paths(&text);
    text = scan_replacement(&text, "<timestamp>", match_iso_timestamp);
    text = scan_replacement(&text, "<date>", match_date);
    text = scan_replacement(&text, "<duration>", match_duration_word_at);
    text = scan_replacement(&text, "<duration>", match_duration_at);
    let mut lines: Vec<String> = Vec::new();
    for raw_line in text.split('\n') {
        let collapsed: String = {
            let mut out = String::with_capacity(raw_line.len());
            let mut in_space = false;
            for ch in raw_line.chars() {
                if ch == ' ' || ch == '\t' {
                    if !in_space {
                        out.push(' ');
                        in_space = true;
                    }
                } else {
                    out.push(ch);
                    in_space = false;
                }
            }
            out
        };
        let line = collapsed.trim();
        if line.is_empty() {
            continue;
        }
        if lines.last().is_some_and(|last: &String| last == line) {
            continue;
        }
        lines.push(line.to_string());
        if lines.len() >= 400 {
            break;
        }
    }
    lines.join("\n")
}

pub(crate) fn hash_text(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("sha256:{hex}")
}

fn failure_signature(input: &str, cwd: &str, root: &str) -> String {
    hash_text(&normalize_output(input, cwd, root))
}

fn cap_output(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let truncated = String::from_utf8_lossy(&input.as_bytes()[..max_bytes]).into_owned();
    format!("{truncated}\n[output truncated]")
}

fn run_check(spec: &CheckSpecIn, cwd: &Path, root: &Path) -> CheckResultOut {
    let check_cwd: PathBuf = match &spec.cwd {
        Some(cwd_part) if Path::new(cwd_part).is_absolute() => PathBuf::from(cwd_part),
        Some(cwd_part) => cwd.join(cwd_part),
        None => cwd.to_path_buf(),
    };
    let timeout_ms = spec.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    let extra_env: BTreeMap<String, String> = spec.env.clone().unwrap_or_default();
    let raw = execute_command(&spec.command, &check_cwd, timeout_ms, &extra_env);
    let status = if raw.spawn_error.is_some() {
        "error"
    } else if raw.timed_out {
        "timeout"
    } else if raw.exit_code == Some(0) {
        "pass"
    } else {
        "fail"
    };
    let combined = combined_output(&raw);
    let cwd_text = check_cwd.to_string_lossy();
    let root_text = root.to_string_lossy();
    let normalized = normalize_output(&combined, &cwd_text, &root_text);
    let signature = if status == "pass" {
        None
    } else {
        Some(failure_signature(&combined, &cwd_text, &root_text))
    };
    CheckResultOut {
        name: spec.name.clone(),
        command: spec.command.clone(),
        status: status.to_string(),
        exit_code: raw.exit_code,
        duration_ms: raw.duration_ms,
        output: cap_output(&normalized, 8192),
        signature,
        timed_out: raw.timed_out,
        reruns: 0,
        flaky: false,
        required: spec.required.unwrap_or(true),
    }
}

pub(crate) fn run_check_with_reruns(spec: &CheckSpecIn, cwd: &Path, root: &Path) -> CheckResultOut {
    let first = run_check(spec, cwd, root);
    if first.status == "pass" || first.status == "skipped" {
        return first;
    }
    let extra = spec.reruns.unwrap_or(0);
    if extra == 0 {
        return first;
    }
    let mut failures: Vec<CheckResultOut> = vec![first.clone()];
    let mut total_duration = first.duration_ms;
    for attempt in 1..=extra {
        let next = run_check(spec, cwd, root);
        total_duration += next.duration_ms;
        if next.status == "pass" {
            return CheckResultOut {
                duration_ms: total_duration,
                reruns: attempt,
                flaky: true,
                signature: first.signature.clone(),
                output: first.output.clone(),
                ..next
            };
        }
        failures.push(next);
    }
    let signatures: std::collections::BTreeSet<&str> = failures
        .iter()
        .filter_map(|failure| failure.signature.as_deref())
        .collect();
    let last = failures.last().cloned().unwrap_or(first.clone());
    CheckResultOut {
        duration_ms: total_duration,
        reruns: extra,
        flaky: signatures.len() > 1,
        signature: first.signature.clone(),
        output: first.output.clone(),
        ..last
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct VerifyBatchPayload {
    pub(crate) root: String,
    #[serde(default)]
    pub(crate) snapshot: crate::edits::Snapshot,
    #[serde(default)]
    pub(crate) symbols: Vec<String>,
    #[serde(default)]
    pub(crate) whole_files: Vec<String>,
    #[serde(default)]
    pub(crate) checks: Vec<CheckSpecIn>,
    #[serde(default)]
    pub(crate) selected_check: Option<CheckSpecIn>,
    #[serde(default)]
    pub(crate) measure: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VerifyBatchOut {
    pub(crate) lines_removed: u32,
    pub(crate) planned_spans: Vec<crate::edits::PlannedSpanOut>,
    pub(crate) selected: Option<CheckResultOut>,
    pub(crate) results: Vec<CheckResultOut>,
    pub(crate) coverage: Option<CoverageOut>,
}

fn git_diff(root: &Path) -> String {
    match Command::new("git")
        .args(["diff", "--", ".", ":(exclude).shrike"])
        .current_dir(root)
        .output()
    {
        Ok(output) => String::from_utf8_lossy(&output.stdout).into_owned(),
        Err(_) => String::new(),
    }
}

/// Apply a batch in `root`, run the selected/all checks, and measure
/// deletion coverage — the per-batch execution half of the TS clean loop.
pub(crate) fn verify_batch(
    payload: &VerifyBatchPayload,
) -> shrike_core::ShrikeResult<VerifyBatchOut> {
    let root = Path::new(&payload.root);
    let outcome = crate::edits::apply_batch(
        root,
        &payload.snapshot,
        &payload.symbols,
        &payload.whole_files,
    )?;
    if outcome.lines_removed == 0 {
        return Ok(VerifyBatchOut {
            lines_removed: 0,
            planned_spans: outcome.planned_spans,
            selected: None,
            results: Vec::new(),
            coverage: None,
        });
    }
    let mut selected = None;
    if let Some(spec) = &payload.selected_check {
        let result = run_check_with_reruns(spec, root, root);
        let passed = result.status == "pass";
        selected = Some(result);
        if !passed {
            return Ok(VerifyBatchOut {
                lines_removed: outcome.lines_removed,
                planned_spans: outcome.planned_spans,
                selected,
                results: Vec::new(),
                coverage: None,
            });
        }
    }
    let results: Vec<CheckResultOut> = payload
        .checks
        .iter()
        .map(|spec| run_check_with_reruns(spec, root, root))
        .collect();
    let coverage = if payload.measure {
        let patch = git_diff(root);
        let planned: Vec<crate::coverage::PlannedSpanIn> = outcome
            .planned_spans
            .iter()
            .map(|span| crate::coverage::PlannedSpanIn {
                file: span.file.clone(),
                start_line: span.start_line,
                end_line: span.end_line,
                partial_start: false,
                partial_end: false,
            })
            .collect();
        Some(crate::coverage::measure(&patch, &planned, None))
    } else {
        None
    };
    Ok(VerifyBatchOut {
        lines_removed: outcome.lines_removed,
        planned_spans: outcome.planned_spans,
        selected,
        results,
        coverage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalization_matches_golden_vectors() {
        // Generated from the TS implementation (verifier normalize.ts) with
        // cwd=/tmp/opencode/shrike-eval/projects/smoke4, root=/home/mark/code/projects/shrike.
        let cwd = "/tmp/opencode/shrike-eval/projects/smoke4";
        let root = "/home/mark/code/projects/shrike";
        let cases: &[(&str, &str, &str, &str)] = &[
            (
                "plain",
                "hello world\nsecond line\n",
                "hello world\nsecond line",
                "sha256:e4cb60423f317111c864796c8a727bcd38b41c9f7a4f9597f47c23987b9aae18",
            ),
            (
                "ansi",
                "\u{1b}[31mred error\u{1b}[0m done",
                "red error done",
                "sha256:e5cb1a953d690e63498a5eb5718c789f8ba4ac18c4c7147c0525684a2281a496",
            ),
            (
                "abs-path",
                "Error at /home/mark/code/projects/shrike/packages/cli/src/main.ts:42:7 in /tmp/opencode/worktrees/abc/src/a.ts",
                "Error at main.ts:42:7 in a.ts",
                "sha256:d26c79c6953e28e4be53ceb2be901fe1654f7b5880c7e35edf5a3b5021e6f526",
            ),
            (
                "win-path",
                "failed at C:\\Users\\mark\\proj\\src\\b.ts:10",
                "failed at b.ts:10",
                "sha256:8a82b74394a64a01372b907ba4431c919f92ad6c5f1f1625799a5f78d794894b",
            ),
            (
                "url-not-path",
                "fetch https://example.com/api/v1/items failed",
                "fetch https:/items failed",
                "sha256:007465a979ae8b2efcafb55cb9211fac748185bd49dfa7facde4a1a2e239f3c9",
            ),
            (
                "duration-words",
                "finished in 12ms, took 3.5s, elapsed: 2m, duration=500us, time 42ns",
                "<duration>, <duration>, <duration>, <duration>, <duration>",
                "sha256:7a8757431115b890cacd52cac566528c71392b4a6a3f5b4f40818eaf077db3ab",
            ),
            (
                "duration2",
                "waited 5sec and 3mins and 1s and 250ms",
                "waited <duration> and <duration> and 1s and <duration>",
                "sha256:67489b50a9eecc5c00113ad7b11da7a55333505f2f787ddf19aedfd825a8fb1b",
            ),
            (
                "timestamps",
                "at 2026-12-12T04:14:33Z on 2026-12-12 failed after 12ms",
                "at <timestamp> on <date> failed after <duration>",
                "sha256:54fda00ac15d4cd30f80c3599034ba6f074572d6f698898170417ae65fe1a27b",
            ),
            (
                "collapse",
                "  spaced   out\t\ttext  \n\n\nsame\nsame\n  same  \n",
                "spaced out text\nsame",
                "sha256:c4ce9ea26cfd33b1e264954047e5387860b35212858dd1a1240d516255a3e3e6",
            ),
            (
                "roots",
                "at /tmp/opencode/shrike-eval/projects/smoke4/src/a.ts and /home/mark/x.ts",
                "at a.ts and x.ts",
                "sha256:6a0075fec0b00dd695a56299a4d2ce9ace3964cb68fc716cd43f7e1fc4a0c16c",
            ),
        ];
        for (name, input, expected, signature) in cases {
            assert_eq!(normalize_output(input, cwd, root), *expected, "{name}");
            assert_eq!(
                failure_signature(input, cwd, root),
                *signature,
                "{name} signature"
            );
        }
    }

    #[test]
    fn strip_ansi_vectors() {
        let esc = '\u{1b}';
        assert_eq!(strip_ansi(&format!("{esc}[31mred{esc}[0m")), "red");
        assert_eq!(strip_ansi(&format!("{esc}]0;title\u{7}done")), "done");
        assert_eq!(strip_ansi(&format!("{esc}]0;title{esc}\\done")), "done");
        assert_eq!(strip_ansi(&format!("{esc}Mcursor")), "cursor");
        assert_eq!(strip_ansi(&esc.to_string().repeat(3)), "\u{1b}\u{1b}\u{1b}");
    }

    #[test]
    fn execute_command_isolates_env_and_enforces_timeout() {
        let root = std::env::temp_dir();
        // The base environment is exactly the allowlist (host secrets never
        // pass through `env_clear` + allowlist construction).
        assert!(
            base_environment()
                .keys()
                .all(|key| SAFE_ENV_KEYS.contains(&key.as_str())),
            "base environment must contain only allowlisted keys"
        );
        let env = BTreeMap::from([("ONLY_THIS".to_string(), "1".to_string())]);
        let raw = execute_command("echo \"v=[$ONLY_THIS]\"", &root, 5_000, &env);
        assert_eq!(raw.exit_code, Some(0));
        assert!(
            raw.stdout.contains("v=[1]"),
            "extra env passes explicitly: {}",
            raw.stdout
        );
        let raw = execute_command("sleep 5", &root, 150, &BTreeMap::new());
        assert!(raw.timed_out, "sleep must time out");
    }
}
