//! Full clean-loop orchestration (Rust host path).
//!
//! Port of the TS `runCleanup` core in `packages/cli/src/commands/prune.ts`:
//! prepare (analyze/delta/plan or current-state plan), worktree + dependency
//! linking, baseline capture/reuse, per-batch apply→verify→bisect→commit with
//! receipts. Semantics mirror the TS loop (including quarantine-and-continue
//! on inconclusive bisection); the TS wiring falls back to its own loop for
//! options this path does not take (`--pr`, build evidence, in-place,
//! removal assertions, session scope).

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command as ProcCommand, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use shrike_core::{EngineConfig, ShrikeError, ShrikeResult};
use shrike_graph::GraphSnapshot;

use crate::analyze::analyze_payload;
use crate::coverage::{CoverageOut, PlannedSpanIn};
use crate::edits::Snapshot as EditsSnapshot;
use crate::payloads::AnalyzePayload;
use crate::verify::{CheckResultOut, CheckSpecIn, VerifyBatchPayload, verify_batch};

// ---------- payload / outcome ----------

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct CleanLoopPayload {
    pub(crate) root: String,
    pub(crate) config: EngineConfig,
    pub(crate) cache_dir: Option<String>,
    /// "branch" (`--base` delta) or "current" (`--all`).
    pub(crate) scope: String,
    pub(crate) base_ref: Option<String>,
    pub(crate) dirty: bool,
    pub(crate) checks: Vec<CheckSpecIn>,
    pub(crate) timeout_ms: Option<u64>,
    pub(crate) accept_baseline_failures: bool,
    pub(crate) tier: String,
    pub(crate) branch_prefix: String,
    pub(crate) baseline_path: String,
    pub(crate) environment: Value,
    pub(crate) tool_version: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuarantineOut {
    pub(crate) kind: String,
    pub(crate) batch_id: String,
    pub(crate) symbols: Vec<String>,
    pub(crate) reason: String,
    pub(crate) checks: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CleanLoopOut {
    pub(crate) plan: Value,
    pub(crate) outcome: String,
    pub(crate) receipts: Vec<String>,
    pub(crate) branch: Option<String>,
    pub(crate) worktree: Option<String>,
    pub(crate) verified_symbols: u32,
    pub(crate) rejected_batches: u32,
    pub(crate) checks: Vec<String>,
    pub(crate) exit_code: i32,
    pub(crate) error: Option<String>,
    pub(crate) recovery: Option<Value>,
    pub(crate) quarantined: Vec<QuarantineOut>,
    pub(crate) human_lines: Vec<String>,
    /// Unused files left in place because they declare nothing to verify.
    pub(crate) held_files: Vec<String>,
}

// ---------- small helpers ----------

fn git(root: &Path, args: &[&str], allow_failure: bool) -> ShrikeResult<String> {
    let output = ProcCommand::new("git")
        .args(args)
        .current_dir(root)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(ShrikeError::Io)?;
    if output.status.success() || allow_failure {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(ShrikeError::Protocol(format!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        )))
    }
}

fn is_dirty(root: &Path) -> bool {
    let out = git(root, &["status", "--porcelain"], true).unwrap_or_default();
    out.lines()
        .filter(|line| !line.trim().is_empty())
        .any(|line| {
            !line[2.min(line.len())..]
                .trim_start()
                .starts_with(".shrike/")
        })
}

fn head_commit(root: &Path) -> ShrikeResult<String> {
    git(root, &["rev-parse", "HEAD"], false)
}

fn resolve_default_base(root: &Path, explicit: Option<&str>) -> ShrikeResult<String> {
    if let Some(explicit) = explicit {
        return Ok(explicit.to_string());
    }
    for candidate in ["origin/main", "main", "origin/master", "master"] {
        if !git(root, &["rev-parse", "--verify", candidate], true)
            .unwrap_or_default()
            .is_empty()
        {
            return Ok(candidate.to_string());
        }
    }
    Err(ShrikeError::Protocol(
        "could not find a base branch; pass --base <ref>".to_string(),
    ))
}

fn merge_base(root: &Path, base: &str) -> ShrikeResult<String> {
    let merged = git(root, &["merge-base", base, "HEAD"], true).unwrap_or_default();
    if !merged.is_empty() {
        return Ok(merged);
    }
    let fallback = git(root, &["rev-parse", base], true).unwrap_or_default();
    if !fallback.is_empty() {
        return Ok(fallback);
    }
    Err(ShrikeError::Protocol(format!(
        "could not resolve base ref {base}"
    )))
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn iso_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.000Z",
        tod / 3600,
        (tod % 3600) / 60,
        tod % 60
    )
}

fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(number) => {
            if let Some(i) = number.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = number.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = number.as_f64() {
                if f.fract() == 0.0 && f.abs() < 9.007_199_254_740_992e15 {
                    out.push_str(&(f as i64).to_string());
                } else {
                    out.push_str(&serde_json::to_string(&Value::from(f)).unwrap_or_default());
                }
            }
        }
        Value::String(s) => {
            out.push_str(&serde_json::to_string(&Value::String(s.clone())).unwrap_or_default())
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(
                    &serde_json::to_string(&Value::String((*key).clone())).unwrap_or_default(),
                );
                out.push(':');
                write_canonical(&map[*key], out);
            }
            out.push('}');
        }
    }
}

fn stable_stringify(value: &Value, indent: usize) -> String {
    let mut out = String::new();
    write_pretty(value, indent, 0, &mut out);
    out
}

fn write_pretty(value: &Value, indent: usize, level: usize, out: &mut String) {
    match value {
        Value::Object(map) if !map.is_empty() => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push('\n');
                out.push_str(&" ".repeat(indent * (level + 1)));
                out.push_str(
                    &serde_json::to_string(&Value::String((*key).clone())).unwrap_or_default(),
                );
                out.push_str(": ");
                write_pretty(&map[*key], indent, level + 1, out);
            }
            out.push('\n');
            out.push_str(&" ".repeat(indent * level));
            out.push('}');
        }
        Value::Array(items) if !items.is_empty() => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push('\n');
                out.push_str(&" ".repeat(indent * (level + 1)));
                write_pretty(item, indent, level + 1, out);
            }
            out.push('\n');
            out.push_str(&" ".repeat(indent * level));
            out.push(']');
        }
        _ => {
            let mut cell = String::new();
            write_canonical(value, &mut cell);
            out.push_str(&cell);
        }
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest.iter() {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

// ---------- git / worktree plumbing ----------

struct WorktreeCleanup {
    root: PathBuf,
    directory: PathBuf,
}

impl WorktreeCleanup {
    fn cleanup(&self) {
        let _ = ProcCommand::new("git")
            .args(["worktree", "remove", "--force"])
            .arg(&self.directory)
            .current_dir(&self.root)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(Stdio::null())
            .status();
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

fn branch_worktree_directory(root: &Path, branch: &str) -> ShrikeResult<PathBuf> {
    let directory = root.join(".shrike").join("worktrees");
    std::fs::create_dir_all(&directory)?;
    let _ = git(root, &["worktree", "prune"], true);
    let label: String = branch
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let target = directory.join(label);
    if target.exists() {
        return Err(ShrikeError::Protocol(format!(
            "worktree directory already exists: {}; remove it and retry",
            target.display()
        )));
    }
    Ok(target)
}

fn create_branch_worktree(
    root: &Path,
    branch: &str,
    commit: &str,
) -> ShrikeResult<WorktreeCleanup> {
    let directory = branch_worktree_directory(root, branch)?;
    let exists = !git(root, &["rev-parse", "--verify", branch], true)
        .unwrap_or_default()
        .is_empty();
    let result = if exists {
        git(
            root,
            &[
                "worktree",
                "add",
                directory.to_str().unwrap_or_default(),
                branch,
            ],
            false,
        )
    } else {
        git(
            root,
            &[
                "worktree",
                "add",
                "-b",
                branch,
                directory.to_str().unwrap_or_default(),
                commit,
            ],
            false,
        )
    };
    if let Err(error) = result {
        let _ = std::fs::remove_dir_all(&directory);
        return Err(error);
    }
    Ok(WorktreeCleanup {
        root: root.to_path_buf(),
        directory,
    })
}

fn workspace_roots(root: &Path) -> Vec<String> {
    let mut roots: BTreeSet<String> = BTreeSet::from([".".to_string()]);
    let config_path = root.join("pnpm-workspace.yaml");
    let Ok(text) = std::fs::read_to_string(&config_path) else {
        return roots.into_iter().collect();
    };
    let mut in_packages = false;
    for line in text.lines() {
        if line.starts_with("packages:") {
            in_packages = true;
            continue;
        }
        if !in_packages {
            continue;
        }
        if !line.starts_with(char::is_whitespace) {
            break;
        }
        let trimmed = line.trim_start();
        let Some(rest) = trimmed.strip_prefix('-') else {
            continue;
        };
        let pattern_raw = rest.trim().trim_matches(|c| c == '"' || c == '\'');
        let pattern = pattern_raw.split('#').next().unwrap_or("").trim();
        if pattern.is_empty() || pattern.contains("**") {
            continue;
        }
        let pattern = pattern.trim_end_matches('/');
        if let Some(parent) = pattern.strip_suffix("/*") {
            let parent_path = root.join(parent);
            if let Ok(entries) = std::fs::read_dir(&parent_path) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if entry.path().is_dir() && name != "node_modules" && !name.starts_with('.') {
                        roots.insert(format!("{parent}/{name}"));
                    }
                }
            }
            continue;
        }
        if !pattern.contains('*') {
            roots.insert(pattern.to_string());
        }
    }
    roots.into_iter().collect()
}

fn ensure_dependency_exclude(root: &Path) {
    let Ok(reported) = git(root, &["rev-parse", "--git-path", "info/exclude"], true) else {
        return;
    };
    if reported.is_empty() {
        return;
    }
    let path = if Path::new(&reported).is_absolute() {
        PathBuf::from(&reported)
    } else {
        root.join(&reported)
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    if current
        .lines()
        .any(|line| line.trim() == "node_modules" || line.trim() == "/node_modules")
    {
        return;
    }
    let separator = if current.is_empty() || current.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&path)
    {
        let _ = writeln!(file, "{separator}node_modules");
    }
}

fn link_worktree_dependencies(root: &Path, directory: &Path) -> ShrikeResult<()> {
    ensure_dependency_exclude(root);
    let installs: Vec<String> = workspace_roots(root)
        .iter()
        .map(|workspace| {
            if workspace == "." {
                "node_modules".to_string()
            } else {
                format!("{workspace}/node_modules")
            }
        })
        .filter(|path| root.join(path).exists())
        .collect();
    for relative in &installs {
        let target = directory.join(relative);
        if target.exists() {
            continue;
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(root.join(relative), &target).map_err(ShrikeError::Io)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join(relative), &target).map_err(ShrikeError::Io)?;
    }
    let unlinked: Vec<&str> = installs
        .iter()
        .filter(|path| !directory.join(path).exists())
        .map(String::as_str)
        .collect();
    if !unlinked.is_empty() {
        return Err(ShrikeError::Protocol(format!(
            "worktree-environment: worktree is missing installed dependencies: {}",
            unlinked.join(", ")
        )));
    }
    Ok(())
}

fn commit_all(root: &Path, message: &str) -> ShrikeResult<()> {
    git(root, &["add", "-A", "--", "."], false)?;
    if !git(root, &["rev-parse", "--verify", "HEAD"], true)
        .unwrap_or_default()
        .is_empty()
    {
        git(root, &["reset", "--quiet", "--", ".shrike"], false)?;
    } else {
        git(
            root,
            &[
                "rm",
                "-r",
                "--cached",
                "--quiet",
                "--ignore-unmatch",
                ".shrike",
            ],
            false,
        )?;
    }
    git(root, &["commit", "-m", message], false)?;
    Ok(())
}

fn restore_all(root: &Path) -> ShrikeResult<()> {
    git(root, &["checkout", "--", "."], false)?;
    git(
        root,
        &["clean", "-fd", "--", ".", ":(exclude).shrike"],
        false,
    )?;
    Ok(())
}

fn exec_git_diff(root: &Path) -> String {
    match ProcCommand::new("git")
        .args(["diff", "--", ".", ":(exclude).shrike"])
        .current_dir(root)
        .output()
    {
        Ok(output) => String::from_utf8_lossy(&output.stdout).into_owned(),
        Err(_) => String::new(),
    }
}

// ---------- classification (port of verifier classify.ts) ----------

#[derive(Clone, Debug)]
#[allow(dead_code)]
struct Compared {
    result: CheckResultOut,
    baseline_status: String,
    baseline_signature: Option<String>,
    classification: String,
}

fn classify(result: &CheckResultOut, baseline: Option<&CheckResultOut>) -> String {
    let baseline_status = baseline.map_or("missing", |b| b.status.as_str());
    if result.status == "skipped" {
        return "skipped".to_string();
    }
    if result.flaky {
        return "flaky".to_string();
    }
    if result.status == "pass" {
        if matches!(baseline_status, "fail" | "timeout" | "error") {
            return "improvement".to_string();
        }
        return "pass".to_string();
    }
    let same_signature = result.signature.is_some()
        && baseline.is_some_and(|b| b.signature.is_some())
        && result.signature == baseline.unwrap().signature;
    if result.status == "timeout" {
        if baseline_status == "timeout" && same_signature {
            return "known-failure".to_string();
        }
        if baseline_status == "fail" && same_signature {
            return "known-failure".to_string();
        }
        return "timeout".to_string();
    }
    if result.status == "error" {
        return "error".to_string();
    }
    if matches!(baseline_status, "fail" | "timeout" | "error") {
        return if same_signature {
            "known-failure".to_string()
        } else {
            "new-failure".to_string()
        };
    }
    "fail".to_string()
}

fn compare_checks(checks: &[CheckResultOut], baseline: &[CheckResultOut]) -> Vec<Compared> {
    checks
        .iter()
        .map(|check| {
            let base = baseline
                .iter()
                .find(|candidate| candidate.name == check.name);
            Compared {
                baseline_status: base.map_or_else(|| "missing".to_string(), |b| b.status.clone()),
                baseline_signature: base.and_then(|b| b.signature.clone()),
                classification: classify(check, base),
                result: check.clone(),
            }
        })
        .collect()
}

fn is_blocking(compared: &Compared) -> bool {
    compared.result.required
        && matches!(
            compared.classification.as_str(),
            "new-failure" | "fail" | "timeout" | "error" | "flaky"
        )
}

fn blocking_checks(compared: &[Compared]) -> Vec<Compared> {
    compared
        .iter()
        .filter(|c| is_blocking(c))
        .cloned()
        .collect()
}

fn is_unverified_classification(classification: &str) -> bool {
    matches!(classification, "known-failure" | "skipped")
}

// ---------- baseline ----------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaselineCheck {
    name: String,
    command: String,
    status: String,
    exit_code: Option<i32>,
    duration_ms: u64,
    output: String,
    signature: Option<String>,
    timed_out: bool,
    reruns: u32,
    flaky: bool,
    required: bool,
}

impl From<&CheckResultOut> for BaselineCheck {
    fn from(check: &CheckResultOut) -> Self {
        Self {
            name: check.name.clone(),
            command: check.command.clone(),
            status: check.status.clone(),
            exit_code: check.exit_code,
            duration_ms: check.duration_ms,
            output: check.output.clone(),
            signature: check.signature.clone(),
            timed_out: check.timed_out,
            reruns: check.reruns,
            flaky: check.flaky,
            required: check.required,
        }
    }
}

impl From<&BaselineCheck> for CheckResultOut {
    fn from(check: &BaselineCheck) -> Self {
        Self {
            name: check.name.clone(),
            command: check.command.clone(),
            status: check.status.clone(),
            exit_code: check.exit_code,
            duration_ms: check.duration_ms,
            output: check.output.clone(),
            signature: check.signature.clone(),
            timed_out: check.timed_out,
            reruns: check.reruns,
            flaky: check.flaky,
            required: check.required,
        }
    }
}

fn baseline_config_hash(checks: &[CheckSpecIn]) -> String {
    let normalized: Vec<Value> = checks
        .iter()
        .map(|check| {
            json!({
                "name": check.name,
                "command": check.command,
                "cwd": check.cwd,
                "timeoutMs": check.timeout_ms,
                "reruns": check.reruns,
                "required": check.required.unwrap_or(true),
            })
        })
        .collect();
    format!(
        "sha256:{}",
        sha256_hex(
            serde_json::to_string(&normalized)
                .unwrap_or_default()
                .as_bytes()
        )
    )
}

fn load_or_capture_baseline(
    root: &Path,
    working_root: &Path,
    head: &str,
    checks: &[CheckSpecIn],
    baseline_path_rel: &str,
) -> ShrikeResult<Vec<CheckResultOut>> {
    let path = crate::edits::resolve_inside_public(root, baseline_path_rel)?;
    let config_hash = baseline_config_hash(checks);
    if path.exists()
        && let Ok(text) = std::fs::read_to_string(&path)
        && let Ok(parsed) = serde_json::from_str::<Value>(&text)
        && parsed.get("schemaVersion").and_then(Value::as_str) == Some("1.0")
        && parsed.get("head").and_then(Value::as_str) == Some(head)
        && parsed.get("configHash").and_then(Value::as_str) == Some(config_hash.as_str())
        && let Some(items) = parsed.get("checks").and_then(Value::as_array)
    {
        let mut out = Vec::new();
        let mut ok = true;
        for item in items {
            match serde_json::from_value::<BaselineCheck>(item.clone()) {
                Ok(check) => out.push(CheckResultOut::from(&check)),
                Err(_) => {
                    ok = false;
                    break;
                }
            }
        }
        if ok {
            return Ok(out);
        }
    }
    let results: Vec<CheckResultOut> = checks
        .iter()
        .map(|spec| crate::verify::run_check_with_reruns(spec, working_root, working_root))
        .collect();
    let persistable = Map::from_iter([
        ("schemaVersion".to_string(), json!("1.0")),
        ("head".to_string(), json!(head)),
        ("capturedAt".to_string(), json!("")),
        (
            "checks".to_string(),
            Value::Array(
                results
                    .iter()
                    .map(|check| {
                        let mut stored = BaselineCheck::from(check);
                        stored.duration_ms = 0;
                        serde_json::to_value(stored).unwrap_or(Value::Null)
                    })
                    .collect(),
            ),
        ),
        ("configHash".to_string(), json!(config_hash)),
    ]);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(
        &path,
        format!(
            "{}\n",
            serde_json::to_string_pretty(&Value::Object(persistable)).unwrap_or_default()
        ),
    )?;
    Ok(results)
}

// ---------- recovery snapshots ----------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryRefOut {
    snapshot_path: String,
    restore_command: String,
}

fn write_recovery_snapshot(
    root: &Path,
    head_commit: &str,
    files: &[String],
) -> ShrikeResult<RecoveryRefOut> {
    let mut unique: BTreeSet<String> = BTreeSet::new();
    for file in files {
        let clean = file.replace('\\', "/").trim_start_matches("./").to_string();
        if !clean.is_empty() {
            unique.insert(clean);
        }
    }
    let mut entries: Vec<Value> = Vec::new();
    for path in &unique {
        let full = crate::edits::resolve_inside_public(root, path)?;
        if !full.exists() {
            continue;
        }
        let bytes = std::fs::read(&full)?;
        let content = String::from_utf8_lossy(&bytes).into_owned();
        let hash = format!("sha256:{}", sha256_hex(content.as_bytes()));
        entries.push(json!({"path": path, "contentHash": hash, "content": content}));
    }
    let identity = canonical_json(&json!({"headCommit": head_commit, "files": entries}));
    let id = format!("rec_{}", &sha256_hex(identity.as_bytes())[..16]);
    let snapshot = json!({
        "schemaVersion": "1.0",
        "id": id,
        "createdAt": iso_now(),
        "headCommit": head_commit,
        "files": entries,
    });
    let directory = root.join(".shrike").join("recovery");
    std::fs::create_dir_all(&directory)?;
    let snapshot_path = directory.join(format!("{id}.json"));
    std::fs::write(
        &snapshot_path,
        format!("{}\n", stable_stringify(&snapshot, 2)),
    )?;
    let rel = format!(".shrike/recovery/{id}.json");
    Ok(RecoveryRefOut {
        restore_command: format!("shrike recover {rel}"),
        snapshot_path: rel,
    })
}

// ---------- redaction (port of @shrike/receipts redact.ts) ----------

fn redact_replace_path(input: &str, value: &str, replacement: &str) -> String {
    if value.len() < 2 {
        return input.to_string();
    }
    let forward = value.replace('\\', "/");
    let backward = forward.replace('/', "\\");
    input
        .replace(&forward, replacement)
        .replace(&backward, replacement)
}

fn redact_text(input: &str, root: &str) -> String {
    let mut text = input.replace("\r\n", "\n").replace('\r', "\n");
    text = crate::verify::strip_ansi_pub(&text);
    text = text
        .chars()
        .filter(
            |c| !matches!(c, '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}'),
        )
        .collect();
    if !root.is_empty() {
        text = redact_replace_path(&text, root, "<repo>");
    }
    let home = std::env::var("HOME").unwrap_or_default();
    if !home.is_empty() {
        text = redact_replace_path(&text, &home, "~");
    }
    text = mask_token_passes(&text);
    text
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn mask_pass<F: Fn(&[u8], usize) -> Option<usize>>(text: &str, matcher: F) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if let Some(end) = matcher(bytes, i) {
            out.push_str("[redacted]");
            i = end;
        } else {
            let ch_len = utf8_len(bytes[i]);
            out.push_str(&text[i..i + ch_len]);
            i += ch_len;
        }
    }
    out
}

fn utf8_len(first: u8) -> usize {
    if first < 0x80 {
        1
    } else if first >= 0xF0 {
        4
    } else if first >= 0xE0 {
        3
    } else {
        2
    }
}

fn run_of(bytes: &[u8], start: usize, pred: impl Fn(u8) -> bool) -> usize {
    let mut i = start;
    while i < bytes.len() && pred(bytes[i]) {
        i += 1;
    }
    i
}

fn mask_token_passes(text: &str) -> String {
    let text = mask_pass(text, |bytes, i| {
        // gh[pousr]_[A-Za-z0-9]{20,}
        if i + 3 < bytes.len()
            && &bytes[i..i + 2] == b"gh"
            && matches!(bytes[i + 2], b'p' | b'o' | b'u' | b's' | b'r')
            && bytes[i + 3] == b'_'
            && (i == 0 || !is_word_byte(bytes[i - 1]))
        {
            let end = run_of(bytes, i + 4, |b| b.is_ascii_alphanumeric());
            if end - (i + 4) >= 20 {
                return Some(end);
            }
        }
        None
    });
    let text = mask_pass(&text, |bytes, i| {
        if text_starts(bytes, i, b"github_pat_") && (i == 0 || !is_word_byte(bytes[i - 1])) {
            let end = run_of(bytes, i + 11, |b| b.is_ascii_alphanumeric() || b == b'_');
            if end - (i + 11) >= 20 {
                return Some(end);
            }
        }
        None
    });
    let text = mask_pass(&text, |bytes, i| {
        if text_starts(bytes, i, b"sk-") && (i == 0 || !is_word_byte(bytes[i - 1])) {
            let end = run_of(bytes, i + 3, |b| {
                b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
            });
            if end - (i + 3) >= 20 {
                return Some(end);
            }
        }
        None
    });
    let text = mask_pass(&text, |bytes, i| {
        if text_starts(bytes, i, b"AKIA") && (i == 0 || !is_word_byte(bytes[i - 1])) {
            let end = i + 4 + 16;
            if end <= bytes.len()
                && bytes[i + 4..end]
                    .iter()
                    .all(|b| b.is_ascii_digit() || b.is_ascii_uppercase())
                && (end >= bytes.len() || !is_word_byte(bytes[end]))
            {
                return Some(end);
            }
        }
        None
    });
    let text = mask_pass(&text, |bytes, i| {
        // Bearer\s+[A-Za-z0-9._~+/=-]{8,} (case-insensitive keyword)
        if i + 6 <= bytes.len()
            && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer")
            && (i == 0 || !is_word_byte(bytes[i - 1]))
        {
            let mut j = i + 6;
            let ws_start = j;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > ws_start {
                let end = run_of(bytes, j, |b| {
                    b.is_ascii_alphanumeric()
                        || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
                });
                if end - j >= 8 {
                    return Some(end);
                }
            }
        }
        None
    });
    mask_env_secrets(&text)
}

fn text_starts(bytes: &[u8], i: usize, prefix: &[u8]) -> bool {
    bytes.len() >= i + prefix.len() && &bytes[i..i + prefix.len()] == prefix
}

fn mask_env_secrets(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        // NAME=VALUE at a word boundary, NAME matching the secret shape.
        let name_start = i;
        if (i == 0 || !is_word_byte(bytes[i - 1]))
            && bytes.get(i).is_some_and(u8::is_ascii_uppercase)
        {
            let mut j = i + 1;
            while j < bytes.len()
                && (bytes[j].is_ascii_uppercase() || bytes[j].is_ascii_digit() || bytes[j] == b'_')
            {
                j += 1;
            }
            let name = &text[name_start..j];
            let secretish = ["TOKEN", "SECRET", "PASSWORD", "PASSWD", "KEY", "CREDENTIAL"]
                .iter()
                .any(|marker| name.contains(marker));
            if secretish && bytes.get(j) == Some(&b'=') {
                let value_start = j + 1;
                let value_end = run_of(bytes, value_start, |b| !b.is_ascii_whitespace());
                if value_end > value_start {
                    out.push_str(&text[i..=j]);
                    out.push_str("[redacted]");
                    i = value_end;
                    continue;
                }
            }
        }
        let ch_len = utf8_len(bytes[i]);
        out.push_str(&text[i..i + ch_len]);
        i += ch_len;
    }
    out
}

// ---------- receipts ----------

#[derive(Clone, Debug)]
struct BatchLike {
    id: String,
    symbols: Vec<String>,
    files: Vec<String>,
    lines: u32,
}

fn to_receipt_checks(compared: &[Compared], root: &Path) -> Vec<Value> {
    let root_text = root.to_string_lossy();
    compared
        .iter()
        .map(|check| {
            let mut obj = Map::new();
            obj.insert("name".to_string(), json!(check.result.name));
            obj.insert(
                "command".to_string(),
                json!(redact_text(&check.result.command, &root_text)),
            );
            obj.insert("status".to_string(), json!(check.result.status));
            obj.insert(
                "baselineStatus".to_string(),
                json!(if check.baseline_status == "missing" {
                    "unknown"
                } else {
                    &check.baseline_status
                }),
            );
            obj.insert("durationMs".to_string(), json!(check.result.duration_ms));
            obj.insert("reruns".to_string(), json!(check.result.reruns));
            obj.insert("classification".to_string(), json!(check.classification));
            if let Some(signature) = &check.result.signature {
                obj.insert("failureSignature".to_string(), json!(signature));
            }
            obj.insert("required".to_string(), json!(check.result.required));
            Value::Object(obj)
        })
        .collect()
}

struct ReceiptContext {
    tool_version: String,
    base_ref: String,
    base_commit: String,
    base_graph_hash: String,
    head_commit: String,
    head_graph_hash: String,
    dirty: bool,
    environment: Value,
}

#[allow(clippy::too_many_arguments)]
fn write_receipt(
    root: &Path,
    ctx: &ReceiptContext,
    plan: &shrike_plan::DeletionPlan,
    batch: &BatchLike,
    checks: &[Compared],
    outcome: &str,
    patch_path: &str,
    rejected: &[Value],
    recovery: Option<&RecoveryRefOut>,
    coverage: Option<&CoverageOut>,
) -> ShrikeResult<String> {
    let patch_entry = if patch_path.is_empty() {
        format!(".shrike/patches/{}.patch", batch.id)
    } else {
        patch_path.to_string()
    };
    let mut payload = Map::new();
    payload.insert("schemaVersion".to_string(), json!("1.1"));
    payload.insert(
        "tool".to_string(),
        json!({"name": "shrike", "version": ctx.tool_version}),
    );
    payload.insert(
        "base".to_string(),
        json!({"ref": ctx.base_ref, "commit": ctx.base_commit, "graphHash": ctx.base_graph_hash}),
    );
    payload.insert(
        "head".to_string(),
        json!({"commit": ctx.head_commit, "graphHash": ctx.head_graph_hash, "dirty": ctx.dirty}),
    );
    payload.insert(
        "plan".to_string(),
        json!({"id": plan.id, "hash": plan.delta_hash}),
    );
    payload.insert(
        "batch".to_string(),
        json!({
            "id": batch.id,
            "symbols": batch.symbols,
            "files": batch.files,
            "linesRemoved": batch.lines,
            "patches": [patch_entry],
        }),
    );
    payload.insert(
        "checks".to_string(),
        Value::Array(to_receipt_checks(checks, root)),
    );
    payload.insert("outcome".to_string(), json!(outcome));
    payload.insert("rejected".to_string(), Value::Array(rejected.to_vec()));
    payload.insert(
        "policy".to_string(),
        json!({
            "entryPolicy": plan.policy.entry_policy,
            "maxSymbols": plan.policy.max_symbols,
            "maxFiles": plan.policy.max_files,
            "allowOversized": plan.policy.allow_oversized,
        }),
    );
    payload.insert("environment".to_string(), ctx.environment.clone());
    // The TS loop always records a build block (absent-evidence default);
    // mirror it so receipts stay byte-identical across hosts.
    payload.insert(
        "build".to_string(),
        json!({
            "source": "static",
            "snapshotHash": "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "version": "unknown",
            "status": "absent",
        }),
    );
    if let Some(recovery) = recovery {
        payload.insert(
            "recovery".to_string(),
            json!({"snapshotPath": recovery.snapshot_path, "restoreCommand": recovery.restore_command}),
        );
    }
    if let Some(coverage) = coverage {
        payload.insert(
            "deletionCoverage".to_string(),
            serde_json::to_value(coverage).unwrap_or(Value::Null),
        );
    }
    let payload_value = Value::Object(payload);
    let content_hash = format!(
        "sha256:{}",
        sha256_hex(canonical_json(&payload_value).as_bytes())
    );
    let id = format!("rcpt_{}", &content_hash["sha256:".len()..][..24]);
    let mut receipt = match &payload_value {
        Value::Object(map) => map.clone(),
        _ => Map::new(),
    };
    receipt.insert("id".to_string(), json!(id));
    receipt.insert("createdAt".to_string(), json!(iso_now()));
    receipt.insert("contentHash".to_string(), json!(content_hash));
    let directory = root.join(".shrike").join("receipts");
    std::fs::create_dir_all(&directory)?;
    let path = directory.join(format!("{id}.json"));
    std::fs::write(
        &path,
        format!("{}\n", stable_stringify(&Value::Object(receipt), 2)),
    )?;
    Ok(path.to_string_lossy().into_owned())
}

fn rejection_value(
    symbols: &[String],
    files: &[String],
    check: &str,
    signature: &str,
    reason: &str,
) -> Value {
    json!({
        "symbols": symbols,
        "files": files,
        "check": check,
        "signature": signature,
        "reason": reason,
    })
}

fn rejections_for(
    symbols: &[String],
    files: &[String],
    blocking: &[Compared],
    reason: &str,
) -> Vec<Value> {
    blocking
        .iter()
        .map(|check| {
            rejection_value(
                symbols,
                files,
                &check.result.name,
                check
                    .result
                    .signature
                    .as_deref()
                    .unwrap_or(&format!("status:{}", check.result.status)),
                reason,
            )
        })
        .collect()
}

fn deletion_coverage_rejection(
    symbols: &[String],
    files: &[String],
    deletion: &CoverageOut,
) -> Value {
    rejection_value(
        symbols,
        files,
        "deletion-coverage",
        &deletion.verdict,
        &format!(
            "planned {} line(s), removed {}, retained {}",
            deletion.planned_lines, deletion.removed_lines, deletion.retained_lines
        ),
    )
}

fn unverified_rejections(batch: &BatchLike, checks: &[Compared]) -> Vec<Value> {
    checks
        .iter()
        .map(|check| {
            rejection_value(
                &batch.symbols,
                &batch.files,
                &check.result.name,
                check.result.signature.as_deref().unwrap_or(&format!("status:{}", check.result.status)),
                if check.classification == "known-failure" {
                    "the check was already failing at the baseline, so the deletion was not verified"
                } else {
                    "the check did not run, so the deletion was not verified"
                },
            )
        })
        .collect()
}

fn unverified_outcome(checks: &[Compared]) -> &'static str {
    if checks.iter().any(|c| c.classification == "known-failure") {
        "known-failure"
    } else {
        "skipped"
    }
}

fn subset_batch(
    snapshot: &GraphSnapshot,
    batch: &BatchLike,
    symbols: &[String],
    id: &str,
) -> BatchLike {
    let by_key: std::collections::HashMap<&str, &shrike_graph::SymbolRecord> = snapshot
        .symbols
        .iter()
        .map(|s| (s.key.as_str(), s))
        .collect();
    let mut files: Vec<String> = Vec::new();
    let mut lines = 0u32;
    for key in symbols {
        if let Some(symbol) = by_key.get(key.as_str()) {
            if !files.contains(&symbol.file) {
                files.push(symbol.file.clone());
            }
            lines += symbol.lines;
        } else {
            lines += 1;
        }
    }
    if files.is_empty() {
        files = batch.files.clone();
    }
    BatchLike {
        id: id.to_string(),
        symbols: symbols.to_vec(),
        files,
        lines,
    }
}

// ---------- prepare ----------

struct PairData {
    base_ref: String,
    base_commit: String,
    head_commit: String,
    base_graph_hash: String,
    head_graph_hash: String,
    dirty: bool,
}

fn analyze_snapshot(
    root: &Path,
    config: &EngineConfig,
    cache_dir: &Option<String>,
    git_commit: Option<String>,
) -> ShrikeResult<GraphSnapshot> {
    let payload = AnalyzePayload {
        root: root.to_string_lossy().into_owned(),
        config: config.clone(),
        cache_dir: cache_dir.clone(),
        git_commit,
        include_graph: true,
    };
    let analyzed = analyze_payload(&payload)?;
    Ok(analyzed.snapshot)
}

fn edits_snapshot(snapshot: &GraphSnapshot) -> ShrikeResult<EditsSnapshot> {
    let value = serde_json::to_value(snapshot)?;
    Ok(serde_json::from_value(value)?)
}

fn is_eligible_file(file: &shrike_graph::FileRecord) -> bool {
    file.parse_status == shrike_syntax::ParseStatus::Ok
        && !file.generated
        && matches!(
            file.module_kind.as_str(),
            "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "dts"
        )
}

fn group_directory(path: &str) -> String {
    let normalized = path.trim_start_matches("./");
    let segments: Vec<&str> = normalized.split('/').collect();
    for index in 0..segments.len() {
        if (segments[index] == "features" || segments[index] == "modules")
            && index + 1 < segments.len().saturating_sub(1)
        {
            return segments[..=index + 1].join("/");
        }
    }
    let directory_of = |p: &str| -> String {
        match p.rfind('/') {
            None => ".".to_string(),
            Some(0) => "/".to_string(),
            Some(idx) => p[..idx].to_string(),
        }
    };
    if segments.first() == Some(&"app") || segments.first() == Some(&"pages") {
        return directory_of(normalized);
    }
    if (segments.first() == Some(&"packages") || segments.first() == Some(&"apps"))
        && segments.len() >= 3
    {
        return segments[..2].join("/");
    }
    directory_of(normalized)
}

fn merge_intervals(intervals: &mut Vec<(u32, u32)>) -> Vec<(u32, u32)> {
    intervals.retain(|(start, end)| end >= start);
    intervals.sort();
    let mut merged: Vec<(u32, u32)> = Vec::new();
    for &(start, end) in intervals.iter() {
        if let Some(last) = merged.last_mut()
            && start <= last.1.saturating_add(1)
        {
            last.1 = last.1.max(end);
            continue;
        }
        merged.push((start, end));
    }
    merged
}

/// Take unused files that declare nothing out of a current-state cleanup plan,
/// together with everything they reach, and return those files.
///
/// Such a file only has side effects: a server start, a polyfill, a script
/// something outside the graph runs. Checks that pass without it say nothing
/// about whether it was used, so deleting it would be reported as verified with
/// no evidence. What it imports stays too, because the kept file still needs
/// it. The scan lists all of it as unused either way.
fn hold_undeclared_files(
    plan: &mut shrike_plan::DeletionPlan,
    snapshot: &GraphSnapshot,
) -> Vec<String> {
    // A re-export-only barrel declares nothing itself but is not a script: its
    // module only forwards names.
    let declaring: BTreeSet<&str> = snapshot
        .symbols
        .iter()
        .filter(|symbol| symbol.kind != "module")
        .map(|symbol| symbol.file.as_str())
        .chain(
            snapshot
                .edges
                .iter()
                .filter(|edge| edge.kind == "re-export")
                .map(|edge| shrike_core::file_of_symbol_key(&edge.source)),
        )
        .collect();
    let held: Vec<String> = plan
        .batches
        .iter()
        .flat_map(|batch| &batch.files)
        .filter(|file| !declaring.contains(file.as_str()))
        .cloned()
        .collect::<BTreeSet<String>>()
        .into_iter()
        .collect();
    if held.is_empty() {
        return held;
    }
    let mut outgoing: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for edge in &snapshot.edges {
        outgoing
            .entry(edge.source.as_str())
            .or_default()
            .push(edge.target.as_str());
    }
    let mut kept: BTreeSet<String> = held
        .iter()
        .map(|file| shrike_core::module_symbol_key(file))
        .collect();
    let mut pending: Vec<String> = kept.iter().cloned().collect();
    while let Some(key) = pending.pop() {
        for target in outgoing.get(key.as_str()).into_iter().flatten() {
            // A file with a kept symbol is a kept file.
            let module = shrike_core::module_symbol_key(shrike_core::file_of_symbol_key(target));
            for reached in [(*target).to_string(), module] {
                if kept.insert(reached.clone()) {
                    pending.push(reached);
                }
            }
        }
    }
    let symbol_lines: BTreeMap<&str, u32> = snapshot
        .symbols
        .iter()
        .map(|symbol| (symbol.key.as_str(), symbol.lines))
        .collect();
    let file_lines: BTreeMap<&str, u32> = snapshot
        .files
        .iter()
        .map(|file| (file.path.as_str(), file.lines))
        .collect();
    for batch in &mut plan.batches {
        let whole: BTreeSet<String> = batch
            .symbols
            .iter()
            .filter_map(|key| key.strip_suffix("#__module__"))
            .map(ToString::to_string)
            .collect();
        let (removed, symbols): (Vec<String>, Vec<String>) = std::mem::take(&mut batch.symbols)
            .into_iter()
            .partition(|key| kept.contains(key));
        batch.symbols = symbols;
        if removed.is_empty() {
            continue;
        }
        let remaining: BTreeSet<&str> = batch
            .symbols
            .iter()
            .map(|key| shrike_core::file_of_symbol_key(key))
            .collect();
        batch.files.retain(|file| remaining.contains(file.as_str()));
        // Lines of a removed whole file already include its symbols.
        let lines: u32 = removed
            .iter()
            .map(|key| {
                let file = shrike_core::file_of_symbol_key(key);
                if key.ends_with("#__module__") {
                    file_lines.get(file).copied().unwrap_or(0)
                } else if whole.contains(file) {
                    0
                } else {
                    symbol_lines.get(key.as_str()).copied().unwrap_or(0)
                }
            })
            .sum();
        batch.lines = batch.lines.saturating_sub(lines);
    }
    plan.batches.retain(|batch| !batch.symbols.is_empty());
    plan.totals = shrike_plan::PlanTotals {
        symbols: plan
            .batches
            .iter()
            .flat_map(|batch| &batch.symbols)
            .filter(|key| !key.ends_with("#__module__"))
            .count(),
        files: plan.batches.iter().map(|batch| batch.files.len()).sum(),
        lines: plan.batches.iter().map(|batch| batch.lines).sum(),
    };
    held
}

fn recount_current_plan(
    mut plan: shrike_plan::DeletionPlan,
    snapshot: &GraphSnapshot,
) -> shrike_plan::DeletionPlan {
    let files: BTreeMap<&str, &shrike_graph::FileRecord> = snapshot
        .files
        .iter()
        .map(|f| (f.path.as_str(), f))
        .collect();
    let symbols: BTreeMap<&str, &shrike_graph::SymbolRecord> = snapshot
        .symbols
        .iter()
        .map(|s| (s.key.as_str(), s))
        .collect();
    let unused: BTreeSet<String> = snapshot
        .unused_files
        .iter()
        .filter(|path| {
            files
                .get(path.as_str())
                .is_some_and(|f| is_eligible_file(f))
        })
        .cloned()
        .collect();
    let mut assigned: BTreeSet<String> = BTreeSet::new();
    for batch in &mut plan.batches {
        for path in batch.files.clone() {
            if unused.contains(&path) {
                let key = format!("{path}#__module__");
                if !batch.symbols.contains(&key) {
                    batch.symbols.push(key);
                }
                assigned.insert(path);
            }
        }
        for key in batch.symbols.clone() {
            if let Some(path) = key.strip_suffix("#__module__")
                && unused.contains(path)
            {
                if !batch.files.iter().any(|f| f == path) {
                    batch.files.push(path.to_string());
                }
                assigned.insert(path.to_string());
            }
        }
    }
    let mut remaining: Vec<String> = unused
        .iter()
        .filter(|path| !assigned.contains(*path))
        .cloned()
        .collect();
    remaining.sort();
    for path in remaining {
        let directory = group_directory(&path);
        let mut target_index: Option<usize> = None;
        let mut target_count = 0usize;
        for (index, batch) in plan.batches.iter().enumerate() {
            let count = batch
                .files
                .iter()
                .filter(|f| group_directory(f) == directory)
                .count();
            let better = count > target_count
                || (count == target_count
                    && count > 0
                    && target_index.is_some_and(|t| batch.id < plan.batches[t].id));
            if better {
                target_index = Some(index);
                target_count = count;
            }
        }
        let index = match target_index {
            Some(index) => index,
            None => {
                let mut highest = 0u32;
                for batch in &plan.batches {
                    if let Some(rest) = batch.id.strip_prefix("batch_")
                        && let Ok(n) = rest.parse::<u32>()
                    {
                        highest = highest.max(n);
                    }
                }
                let mut sequence = highest + 1;
                while plan
                    .batches
                    .iter()
                    .any(|b| b.id == format!("batch_{sequence}"))
                {
                    sequence += 1;
                }
                let id = format!("batch_{sequence}");
                plan.batches.push(shrike_plan::PlanBatch {
                    id: id.clone(),
                    symbols: Vec::new(),
                    files: Vec::new(),
                    lines: 0,
                    patch: format!(".shrike/patches/{id}.patch"),
                });
                plan.batches.len() - 1
            }
        };
        plan.batches[index]
            .symbols
            .push(format!("{path}#__module__"));
        plan.batches[index].files.push(path.clone());
        assigned.insert(path);
    }
    for batch in &mut plan.batches {
        let mut batch_files: BTreeSet<String> = batch.files.iter().cloned().collect();
        for key in &batch.symbols {
            if let Some(symbol) = symbols.get(key.as_str()) {
                batch_files.insert(symbol.file.clone());
            }
        }
        batch.files = batch_files.into_iter().collect();
        let mut deduped: Vec<String> = Vec::new();
        for key in &batch.symbols {
            if !deduped.contains(key) {
                deduped.push(key.clone());
            }
        }
        deduped.sort();
        batch.symbols = deduped;
        let mut lines = 0u32;
        for file in &batch.files {
            let Some(record) = files.get(file.as_str()) else {
                continue;
            };
            if unused.contains(file) {
                lines += record.lines;
                continue;
            }
            let mut intervals: Vec<(u32, u32)> = Vec::new();
            for key in &batch.symbols {
                let Some(symbol) = symbols.get(key.as_str()) else {
                    continue;
                };
                if symbol.file != *file || key.ends_with("#__module__") {
                    continue;
                }
                let start = symbol.span.line.max(1);
                let end = record.lines.min(start + symbol.lines.saturating_sub(1));
                if end >= start {
                    intervals.push((start, end));
                }
            }
            lines += merge_intervals(&mut intervals)
                .iter()
                .map(|(s, e)| e - s + 1)
                .sum::<u32>();
        }
        batch.lines = lines;
    }
    plan.totals.symbols = plan.batches.iter().map(|b| b.symbols.len()).sum();
    plan.totals.files = plan
        .batches
        .iter()
        .flat_map(|b| b.files.iter())
        .collect::<BTreeSet<_>>()
        .len();
    plan.totals.lines = plan.batches.iter().map(|b| b.lines).sum();
    plan
}

fn build_current_delta(
    snapshot: &GraphSnapshot,
    head: &str,
    dirty: bool,
) -> shrike_delta::DeltaReport {
    const DELTA_KINDS: &[&str] = &[
        "export",
        "function",
        "class",
        "variable",
        "type",
        "interface",
        "enum",
        "namespace",
        "default",
        "re-export",
        "file",
    ];
    let by_key: BTreeMap<&str, &shrike_graph::SymbolRecord> = snapshot
        .symbols
        .iter()
        .map(|s| (s.key.as_str(), s))
        .collect();
    let eligible: BTreeMap<&str, &shrike_graph::FileRecord> = snapshot
        .files
        .iter()
        .filter(|f| is_eligible_file(f))
        .map(|f| (f.path.as_str(), f))
        .collect();
    let trigger_for = |symbol: &shrike_graph::SymbolRecord| shrike_delta::Trigger {
        file: symbol.file.clone(),
        kind: "indirect".to_string(),
        change: "dead at head with no witness from any entry".to_string(),
        certainty: "certain".to_string(),
    };
    let mut newly_dead: Vec<shrike_delta::DeltaItem> = Vec::new();
    let mut represented: BTreeSet<String> = BTreeSet::new();
    let mut candidates: Vec<&str> = snapshot.candidates.iter().map(String::as_str).collect();
    candidates.sort();
    for key in candidates {
        let Some(symbol) = by_key.get(key) else {
            continue;
        };
        if !eligible.contains_key(symbol.file.as_str()) {
            continue;
        }
        represented.insert(symbol.file.clone());
        newly_dead.push(shrike_delta::DeltaItem {
            symbol: symbol.key.clone(),
            kind: if symbol.kind == "module" {
                "file".to_string()
            } else if DELTA_KINDS.contains(&symbol.kind.as_str()) {
                symbol.kind.clone()
            } else {
                "export".to_string()
            },
            file: symbol.file.clone(),
            last_witness: Vec::new(),
            trigger: trigger_for(symbol),
            confidence: "certain".to_string(),
            estimated_lines: symbol.lines,
        });
    }
    let mut unused_files: Vec<String> = snapshot
        .unused_files
        .iter()
        .filter(|path| eligible.contains_key(path.as_str()))
        .cloned()
        .collect();
    unused_files.sort();
    unused_files.dedup();
    for path in &unused_files {
        if represented.contains(path) {
            continue;
        }
        let Some(file) = eligible.get(path.as_str()) else {
            continue;
        };
        represented.insert(path.clone());
        newly_dead.push(shrike_delta::DeltaItem {
            symbol: format!("{path}#__module__"),
            kind: "file".to_string(),
            file: path.clone(),
            last_witness: Vec::new(),
            trigger: shrike_delta::Trigger {
                file: path.clone(),
                kind: "indirect".to_string(),
                change: "dead at head with no witness from any entry".to_string(),
                certainty: "certain".to_string(),
            },
            confidence: "certain".to_string(),
            estimated_lines: file.lines,
        });
    }
    let files: BTreeSet<&str> = newly_dead.iter().map(|item| item.file.as_str()).collect();
    shrike_delta::DeltaReport {
        schema_version: shrike_core::DEFAULT_REPORT_SCHEMA_VERSION.to_string(),
        base: shrike_delta::CommitRef {
            r#ref: None,
            commit: head.to_string(),
        },
        head: shrike_delta::HeadRef {
            commit: head.to_string(),
            dirty,
        },
        newly_dead_files: unused_files,
        cascade: shrike_delta::Cascade {
            symbols: newly_dead.len(),
            files: files.len(),
            lines: newly_dead.iter().map(|item| item.estimated_lines).sum(),
        },
        newly_dead,
        batches: Vec::new(),
        incomparable: None,
        diagnostics: snapshot.diagnostics.clone(),
    }
}

fn content_line_count(text: &str) -> u32 {
    let lines = text.split('\n').count() as u32;
    if text.ends_with('\n') {
        lines.saturating_sub(1)
    } else {
        lines
    }
}

fn computed_plans(
    snapshot: &GraphSnapshot,
    symbols: &[String],
    batch_whole_files: &[String],
    working_root: &Path,
) -> Vec<PlannedSpanIn> {
    let by_key: BTreeMap<&str, &shrike_graph::SymbolRecord> = snapshot
        .symbols
        .iter()
        .map(|s| (s.key.as_str(), s))
        .collect();
    let mut planned: Vec<PlannedSpanIn> = symbols
        .iter()
        .filter_map(|key| {
            let symbol = by_key.get(key.as_str())?;
            let start = symbol.span.line.max(1);
            let declared_end = symbol.span.end_line;
            let end = if declared_end >= start {
                declared_end
            } else {
                start + symbol.lines.max(1) - 1
            };
            Some(PlannedSpanIn {
                file: symbol.file.clone(),
                start_line: start,
                end_line: end,
                partial_start: false,
                partial_end: false,
            })
        })
        .collect();
    let file_lines = |file: &str, record: &shrike_graph::FileRecord| -> u32 {
        std::fs::read_to_string(working_root.join(file))
            .map(|text| content_line_count(&text))
            .unwrap_or(record.lines)
    };
    for file in batch_whole_files {
        if let Some(record) = snapshot.files.iter().find(|f| &f.path == file) {
            planned.push(PlannedSpanIn {
                file: file.clone(),
                start_line: 1,
                end_line: file_lines(file, record).max(1),
                partial_start: false,
                partial_end: false,
            });
        }
    }
    let deleting: BTreeSet<&str> = symbols.iter().map(String::as_str).collect();
    let live: BTreeSet<&str> = snapshot.live.iter().map(String::as_str).collect();
    let mut symbols_by_file: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for symbol in &snapshot.symbols {
        symbols_by_file
            .entry(symbol.file.as_str())
            .or_default()
            .push(symbol.key.as_str());
    }
    for (file, keys) in &symbols_by_file {
        if batch_whole_files.contains(&file.to_string()) {
            continue;
        }
        let file_symbols: Vec<&&str> = keys
            .iter()
            .filter(|key| !key.ends_with("#__module__"))
            .collect();
        if file_symbols.is_empty() || !file_symbols.iter().all(|k| deleting.contains(**k)) {
            continue;
        }
        if live.contains(format!("{file}#__module__").as_str()) {
            continue;
        }
        let Some(record) = snapshot.files.iter().find(|f| f.path == *file) else {
            continue;
        };
        if record.public_api
            || record.generated
            || record.parse_status != shrike_syntax::ParseStatus::Ok
        {
            continue;
        }
        planned.push(PlannedSpanIn {
            file: (*file).to_string(),
            start_line: 1,
            end_line: file_lines(file, record).max(1),
            partial_start: false,
            partial_end: false,
        });
    }
    planned
}

fn prepare_branch(
    payload: &CleanLoopPayload,
    root: &Path,
) -> ShrikeResult<(shrike_plan::DeletionPlan, PairData, GraphSnapshot)> {
    let base_ref = resolve_default_base(root, payload.base_ref.as_deref())?;
    let base_commit = merge_base(root, &base_ref)?;
    let head_commit = head_commit(root)?;
    let base_snapshot = analyze_snapshot(
        root,
        &payload.config,
        &payload.cache_dir,
        Some(base_commit.clone()),
    )?;
    let head_snapshot = analyze_snapshot(root, &payload.config, &payload.cache_dir, None)?;
    let delta = shrike_delta::compute_delta(
        &base_snapshot,
        &head_snapshot,
        Some(base_ref.clone()),
        base_commit.clone(),
        head_commit.clone(),
        payload.dirty,
    );
    let plan = shrike_plan::build_plan(&head_snapshot, &delta, &payload.config);
    Ok((
        plan,
        PairData {
            base_ref,
            base_commit,
            head_commit,
            base_graph_hash: base_snapshot.graph_hash.clone(),
            head_graph_hash: head_snapshot.graph_hash.clone(),
            dirty: payload.dirty,
        },
        head_snapshot,
    ))
}

fn prepare_current(
    payload: &CleanLoopPayload,
    root: &Path,
) -> ShrikeResult<(shrike_plan::DeletionPlan, PairData, GraphSnapshot)> {
    let head_snapshot = analyze_snapshot(root, &payload.config, &payload.cache_dir, None)?;
    let head = head_commit(root)?;
    let dirty = is_dirty(root);
    let delta = build_current_delta(&head_snapshot, &head, dirty);
    let plan = shrike_plan::build_plan(&head_snapshot, &delta, &payload.config);
    let plan = recount_current_plan(plan, &head_snapshot);
    Ok((
        plan,
        PairData {
            base_ref: "HEAD".to_string(),
            base_commit: head.clone(),
            head_commit: head,
            base_graph_hash: head_snapshot.graph_hash.clone(),
            head_graph_hash: head_snapshot.graph_hash.clone(),
            dirty,
        },
        head_snapshot,
    ))
}

fn store_plan_artifact(
    root: &Path,
    pair: &PairData,
    plan: &shrike_plan::DeletionPlan,
    tier: &str,
) -> ShrikeResult<()> {
    let artifact = json!({
        "schemaVersion": "1.0",
        "createdAt": iso_now(),
        "baseRef": pair.base_ref,
        "baseCommit": pair.base_commit,
        "headCommit": pair.head_commit,
        "headDirty": pair.dirty,
        "tier": tier,
        "plan": serde_json::to_value(plan)?,
    });
    let directory = root.join(".shrike").join("plans");
    std::fs::create_dir_all(&directory)?;
    std::fs::write(
        directory.join(format!("{}.json", plan.id)),
        format!(
            "{}\n",
            serde_json::to_string_pretty(&artifact).unwrap_or_default()
        ),
    )?;
    Ok(())
}

// ---------- loop state ----------

enum FlowErr {
    RevertFailed,
    Other(ShrikeError),
}

impl From<ShrikeError> for FlowErr {
    fn from(error: ShrikeError) -> Self {
        FlowErr::Other(error)
    }
}

#[allow(dead_code)]
struct Applied {
    compared: Vec<Compared>,
    blocking: Vec<Compared>,
    lines: u32,
    planned: Vec<PlannedSpanIn>,
    selected_tests: Vec<String>,
    coverage: Option<CoverageOut>,
}

struct LoopState {
    root: PathBuf,
    working_root: PathBuf,
    config: EngineConfig,
    cache_dir: Option<String>,
    checks: Vec<CheckSpecIn>,
    baseline: Vec<CheckResultOut>,
    timeout_ms: Option<u64>,
    accept_baseline_failures: bool,
    test_script: Option<String>,
    head_commit: String,
    snapshot_cache: Option<(String, GraphSnapshot)>,
    active_batch: Option<BatchLike>,
    active_compared: Vec<Compared>,
    active_patch: String,
    active_recovery: Option<RecoveryRefOut>,
    whole_files: BTreeSet<String>,
    last_compared: Vec<Compared>,
    last_reason: String,
    human_lines: Vec<String>,
}

impl LoopState {
    fn snapshot_batch(&mut self, batch: &BatchLike) -> Result<(), FlowErr> {
        self.active_batch = Some(batch.clone());
        let snapshot = write_recovery_snapshot(&self.root, &self.head_commit, &batch.files)?;
        self.active_recovery = Some(snapshot);
        Ok(())
    }

    fn restore(&self) -> Result<(), FlowErr> {
        restore_all(&self.working_root).map_err(|_| FlowErr::RevertFailed)?;
        if std::env::var("SHRIKE_TEST_FAIL_REVERT").as_deref() == Ok("1") {
            return Err(FlowErr::RevertFailed);
        }
        let out = git(&self.working_root, &["status", "--porcelain"], true).unwrap_or_default();
        let dirty = out
            .lines()
            .filter(|line| !line.trim().is_empty())
            .any(|line| {
                let rest: String = line.chars().skip(3).collect();
                !rest.starts_with(".shrike/")
            });
        if dirty {
            return Err(FlowErr::RevertFailed);
        }
        Ok(())
    }

    fn restore_and_analyze(&mut self) -> Result<GraphSnapshot, FlowErr> {
        self.restore()?;
        let head =
            git(&self.working_root, &["rev-parse", "HEAD"], false).map_err(FlowErr::Other)?;
        if let Some((cached_head, snapshot)) = &self.snapshot_cache
            && *cached_head == head
        {
            return Ok(snapshot.clone());
        }
        let snapshot = analyze_snapshot(
            &self.working_root.clone(),
            &self.config.clone(),
            &self.cache_dir,
            None,
        )?;
        self.snapshot_cache = Some((head, snapshot.clone()));
        Ok(snapshot)
    }

    fn write_patch(&self, batch_id: &str) -> String {
        let safe_id: String = batch_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let relative = format!(".shrike/patches/{safe_id}.patch");
        let directory = self.root.join(".shrike").join("patches");
        let _ = std::fs::create_dir_all(&directory);
        let _ = std::fs::write(self.root.join(&relative), exec_git_diff(&self.working_root));
        relative
    }

    fn measure_current(&self, planned: &[PlannedSpanIn]) -> CoverageOut {
        crate::coverage::measure(&exec_git_diff(&self.working_root), planned, None)
    }

    fn apply_and_compare(
        &mut self,
        symbols: &[String],
        batch: &BatchLike,
    ) -> Result<Applied, FlowErr> {
        let snapshot = self.restore_and_analyze()?;
        let batch_whole_files: Vec<String> = batch
            .files
            .iter()
            .filter(|f| self.whole_files_contains(f))
            .cloned()
            .collect();
        let computed = computed_plans(&snapshot, symbols, &batch_whole_files, &self.working_root);
        let selected = select_tests(&snapshot, symbols);
        let selection =
            selected_test_check(&self.working_root, self.test_script.as_deref(), &selected);
        let payload = VerifyBatchPayload {
            root: self.working_root.to_string_lossy().into_owned(),
            snapshot: edits_snapshot(&snapshot)?,
            symbols: symbols.to_vec(),
            whole_files: batch_whole_files,
            checks: self.checks.clone(),
            selected_check: selection,
            measure: true,
        };
        let verified = verify_batch(&payload)?;
        let planned: Vec<PlannedSpanIn> = if verified.planned_spans.is_empty() {
            computed
        } else {
            verified
                .planned_spans
                .iter()
                .map(|span| PlannedSpanIn {
                    file: span.file.clone(),
                    start_line: span.start_line,
                    end_line: span.end_line,
                    partial_start: false,
                    partial_end: false,
                })
                .collect()
        };
        if verified.lines_removed == 0 {
            return Ok(Applied {
                compared: Vec::new(),
                blocking: Vec::new(),
                lines: 0,
                planned,
                selected_tests: selected,
                coverage: None,
            });
        }
        if let Some(selected_result) = verified.selected {
            let check = Compared {
                baseline_status: "missing".to_string(),
                baseline_signature: None,
                classification: classify(&selected_result, None),
                result: selected_result,
            };
            if check.classification != "pass" {
                let blocking = if is_blocking(&check) {
                    vec![check.clone()]
                } else {
                    Vec::new()
                };
                return Ok(Applied {
                    compared: vec![check],
                    blocking,
                    lines: verified.lines_removed,
                    planned,
                    selected_tests: selected,
                    coverage: None,
                });
            }
            let mut compared = compare_checks(&verified.results, &self.baseline);
            let blocking = blocking_checks(&compared);
            compared.insert(0, check);
            return Ok(Applied {
                compared,
                blocking,
                lines: verified.lines_removed,
                planned,
                selected_tests: selected,
                coverage: verified.coverage,
            });
        }
        let compared = compare_checks(&verified.results, &self.baseline);
        let blocking = blocking_checks(&compared);
        Ok(Applied {
            compared,
            blocking,
            lines: verified.lines_removed,
            planned,
            selected_tests: selected,
            coverage: verified.coverage,
        })
    }

    fn whole_files_contains(&self, _file: &str) -> bool {
        self.whole_files.contains(_file)
    }

    fn try_subset(
        &mut self,
        subset: &[BisectUnit],
        bisect_checks: &[CheckSpecIn],
        snapshot: &GraphSnapshot,
    ) -> Result<bool, FlowErr> {
        restore_all(&self.working_root).map_err(FlowErr::Other)?;
        let result = (|| -> Result<bool, FlowErr> {
            let symbols: Vec<String> = subset.iter().map(|u| u.id.clone()).collect();
            let payload = VerifyBatchPayload {
                root: self.working_root.to_string_lossy().into_owned(),
                snapshot: edits_snapshot(snapshot)?,
                symbols,
                whole_files: Vec::new(),
                checks: bisect_checks.to_vec(),
                selected_check: None,
                measure: false,
            };
            let verified = verify_batch(&payload)?;
            if verified.lines_removed == 0 {
                return Ok(true);
            }
            let compared = compare_checks(&verified.results, &self.baseline);
            self.last_compared = compared.clone();
            let blocking = blocking_checks(&compared);
            if !blocking.is_empty() {
                self.last_reason = blocking
                    .iter()
                    .map(|c| c.result.name.clone())
                    .collect::<Vec<_>>()
                    .join(", ");
            }
            Ok(blocking.is_empty())
        })();
        restore_all(&self.working_root).map_err(FlowErr::Other)?;
        result
    }

    fn bisect_batch(
        &mut self,
        snapshot: &GraphSnapshot,
        batch: &BatchLike,
    ) -> Result<BisectOutcome, FlowErr> {
        let bisect_checks: Vec<CheckSpecIn> = match self.timeout_ms {
            None => self.checks.clone(),
            Some(timeout) => self
                .checks
                .iter()
                .map(|check| {
                    let mut mapped = check.clone();
                    mapped.timeout_ms = Some(mapped.timeout_ms.unwrap_or(600_000).min(timeout));
                    mapped
                })
                .collect(),
        };
        let by_key: BTreeMap<&str, &str> = snapshot
            .symbols
            .iter()
            .map(|s| (s.key.as_str(), s.file.as_str()))
            .collect();
        let units: Vec<BisectUnit> = batch
            .symbols
            .iter()
            .filter_map(|key| {
                by_key.get(key.as_str()).map(|file| BisectUnit {
                    id: key.clone(),
                    files: vec![(*file).to_string()],
                })
            })
            .collect();
        self.last_compared = Vec::new();
        self.last_reason = String::new();
        // Recursion via a helper struct would fight the borrow checker; the
        // verify step is a method call, so drive the search manually with an
        // explicit stack mirroring bisect_set's control flow.
        let mut attempts = 0usize;
        let max_attempts = 16usize;
        let mut units_sorted = units;
        units_sorted.sort_by(|a, b| a.id.cmp(&b.id));
        if units_sorted.is_empty() {
            return Ok(BisectOutcome {
                status: "pass".to_string(),
                rejected: Vec::new(),
                reason: "empty batch".to_string(),
            });
        }
        attempts += 1;
        if self.try_subset(&units_sorted.clone(), &bisect_checks, snapshot)? {
            return Ok(BisectOutcome {
                status: "pass".to_string(),
                rejected: Vec::new(),
                reason: "full batch passes".to_string(),
            });
        }
        let outcome = self.bisect_set(
            units_sorted,
            &bisect_checks,
            snapshot,
            &mut attempts,
            max_attempts,
        )?;
        let reason = if outcome.reason.is_empty() {
            if self.last_reason.is_empty() {
                "check regression".to_string()
            } else {
                self.last_reason.clone()
            }
        } else {
            outcome.reason.clone()
        };
        Ok(BisectOutcome {
            status: outcome.status,
            rejected: outcome.rejected,
            reason,
        })
    }

    fn bisect_set(
        &mut self,
        units: Vec<BisectUnit>,
        bisect_checks: &[CheckSpecIn],
        snapshot: &GraphSnapshot,
        attempts: &mut usize,
        max_attempts: usize,
    ) -> Result<BisectOutcome, FlowErr> {
        if units.len() <= 1 {
            return Ok(BisectOutcome {
                status: "failed".to_string(),
                rejected: units.iter().map(|u| u.id.clone()).collect(),
                reason: "single unit".to_string(),
            });
        }
        if *attempts >= max_attempts {
            return Ok(BisectOutcome {
                status: "inconclusive".to_string(),
                rejected: units.iter().map(|u| u.id.clone()).collect(),
                reason: format!("bisection exceeded {max_attempts} attempts"),
            });
        }
        let clusters = cluster_units(&units);
        if clusters.len() <= 1 {
            return Ok(BisectOutcome {
                status: "failed".to_string(),
                rejected: units.iter().map(|u| u.id.clone()).collect(),
                reason: "units share files and cannot be split safely".to_string(),
            });
        }
        let (left, right) = split_clusters(clusters);
        if left.is_empty() || right.is_empty() {
            return Ok(BisectOutcome {
                status: "failed".to_string(),
                rejected: units.iter().map(|u| u.id.clone()).collect(),
                reason: "no independent split available".to_string(),
            });
        }
        *attempts += 1;
        let left_passes = self.try_subset(&left, bisect_checks, snapshot)?;
        *attempts += 1;
        let right_passes = self.try_subset(&right, bisect_checks, snapshot)?;
        if left_passes && right_passes {
            return Ok(BisectOutcome {
                status: "interaction-failure".to_string(),
                rejected: units.iter().map(|u| u.id.clone()).collect(),
                reason: "each half passes but the full batch fails".to_string(),
            });
        }
        if left_passes && !right_passes {
            return self.bisect_set(right, bisect_checks, snapshot, attempts, max_attempts);
        }
        if !left_passes && right_passes {
            return self.bisect_set(left, bisect_checks, snapshot, attempts, max_attempts);
        }
        let left_result = self.bisect_set(left, bisect_checks, snapshot, attempts, max_attempts)?;
        let right_result =
            self.bisect_set(right, bisect_checks, snapshot, attempts, max_attempts)?;
        if left_result.status == "inconclusive" || right_result.status == "inconclusive" {
            return Ok(BisectOutcome {
                status: "inconclusive".to_string(),
                rejected: units.iter().map(|u| u.id.clone()).collect(),
                reason: "both halves failed and bisection was inconclusive".to_string(),
            });
        }
        let mut rejected = left_result.rejected;
        rejected.extend(right_result.rejected);
        Ok(BisectOutcome {
            status: "failed".to_string(),
            rejected,
            reason: "multiple failing units".to_string(),
        })
    }
}

// ---------- prepare: branch pair and current-state plan ----------

// ---------- test-impact selection (port of verifier test-impact.ts) ----------

fn is_test_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains(".test.")
        || lower.contains(".spec.")
        || lower.contains("__tests__/")
        || lower.contains("/tests/")
        || lower.contains("/test/")
        || lower.starts_with("tests/")
        || lower.starts_with("test/")
        || lower.starts_with("cypress/")
        || lower.starts_with("e2e/")
}

fn candidate_files(snapshot: &GraphSnapshot, subject: &str) -> BTreeSet<String> {
    let mut files = BTreeSet::new();
    if let Some(symbol) = snapshot.symbols.iter().find(|s| s.key == subject) {
        files.insert(symbol.file.clone());
        for scc in &snapshot.sccs {
            if scc.iter().any(|key| key == subject) {
                for key in scc {
                    if let Some(member) = snapshot.symbols.iter().find(|s| &s.key == key) {
                        files.insert(member.file.clone());
                    }
                }
            }
        }
    } else if snapshot.files.iter().any(|file| file.path == subject) {
        files.insert(subject.to_string());
    }
    files
}

fn select_tests(snapshot: &GraphSnapshot, subjects: &[String]) -> Vec<String> {
    let mut targets: BTreeSet<String> = BTreeSet::new();
    for subject in subjects {
        targets.extend(candidate_files(snapshot, subject));
    }
    if targets.is_empty() {
        return Vec::new();
    }
    let file_by_symbol: BTreeMap<&str, &str> = snapshot
        .symbols
        .iter()
        .map(|s| (s.key.as_str(), s.file.as_str()))
        .collect();
    let mut importers: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for edge in &snapshot.edges {
        let (Some(source), Some(target)) = (
            file_by_symbol.get(edge.source.as_str()),
            file_by_symbol.get(edge.target.as_str()),
        ) else {
            continue;
        };
        if source == target {
            continue;
        }
        importers.entry(target).or_default().insert(source);
    }
    let mut seen: BTreeSet<String> = targets.clone();
    let mut queue: Vec<String> = targets.into_iter().collect();
    while let Some(file) = queue.pop() {
        if let Some(parents) = importers.get(file.as_str()) {
            for parent in parents {
                if seen.insert((*parent).to_string()) {
                    queue.push((*parent).to_string());
                }
            }
        }
    }
    seen.into_iter().filter(|f| is_test_path(f)).collect()
}

fn word_contains(text: &str, word: &str) -> bool {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i + word.len() <= bytes.len() {
        if &bytes[i..i + word.len()] == word.as_bytes()
            && (i == 0 || !is_word_byte(bytes[i - 1]))
            && (i + word.len() >= bytes.len() || !is_word_byte(bytes[i + word.len()]))
        {
            return true;
        }
        i += 1;
    }
    false
}

fn detect_test_runner(script: Option<&str>) -> Option<&'static str> {
    let script = script?;
    if word_contains(script, "vitest") {
        return Some("vitest");
    }
    if word_contains(script, "jest") {
        return Some("jest");
    }
    if word_contains(script, "mocha") {
        return Some("mocha");
    }
    // \bnode\s+--test\b
    let bytes = script.as_bytes();
    let mut i = 0usize;
    while i + 4 <= bytes.len() {
        if &bytes[i..i + 4] == b"node" && (i == 0 || !is_word_byte(bytes[i - 1])) {
            let mut j = i + 4;
            let ws_start = j;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > ws_start
                && bytes[j..].starts_with(b"--test")
                && (j + 6 >= bytes.len() || !is_word_byte(bytes[j + 6]))
            {
                return Some("node-test");
            }
        }
        i += 1;
    }
    None
}

fn detect_package_manager(root: &Path) -> String {
    let manifest = root.join("package.json");
    if let Ok(text) = std::fs::read_to_string(&manifest)
        && let Ok(parsed) = serde_json::from_str::<Value>(&text)
        && let Some(pm) = parsed.get("packageManager").and_then(Value::as_str)
    {
        let name = pm.split('@').next().unwrap_or("");
        if ["pnpm", "npm", "yarn", "bun"].contains(&name) {
            return name.to_string();
        }
    }
    for (file, name) in [
        ("pnpm-lock.yaml", "pnpm"),
        ("package-lock.json", "npm"),
        ("yarn.lock", "yarn"),
        ("bun.lockb", "bun"),
        ("bun.lock", "bun"),
    ] {
        if root.join(file).exists() {
            return name.to_string();
        }
    }
    "pnpm".to_string()
}

fn quote_test_path(path: &str) -> String {
    if path
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '@' | '-'))
    {
        path.to_string()
    } else {
        format!("\"{}\"", path.replace('"', "\\\""))
    }
}

fn selected_test_check(
    root: &Path,
    test_script: Option<&str>,
    tests: &[String],
) -> Option<CheckSpecIn> {
    if tests.is_empty() {
        return None;
    }
    let runner = detect_test_runner(test_script)?;
    let quoted = tests
        .iter()
        .map(|t| quote_test_path(t))
        .collect::<Vec<_>>()
        .join(" ");
    if runner == "node-test" {
        return Some(CheckSpecIn {
            name: "test:selected".to_string(),
            command: format!("node --test {quoted}"),
            cwd: None,
            timeout_ms: Some(300_000),
            required: Some(true),
            reruns: Some(0),
            env: None,
        });
    }
    let binary = root.join("node_modules").join(".bin").join(runner);
    if !binary.exists() {
        return None;
    }
    let manager = detect_package_manager(root);
    let exec_prefix = match manager.as_str() {
        "npm" => "npx",
        "yarn" => "yarn",
        "bun" => "bunx",
        _ => "pnpm exec",
    };
    let args = if runner == "vitest" {
        format!("run {quoted}")
    } else {
        quoted
    };
    Some(CheckSpecIn {
        name: "test:selected".to_string(),
        command: format!("{exec_prefix} {runner} {args}"),
        cwd: None,
        timeout_ms: Some(300_000),
        required: Some(true),
        reruns: Some(0),
        env: None,
    })
}

fn read_test_script(root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(root.join("package.json")).ok()?;
    let parsed: Value = serde_json::from_str(&text).ok()?;
    parsed
        .get("scripts")?
        .get("test")?
        .as_str()
        .map(str::to_string)
}

// ---------- bisect (port of verifier bisect/search.ts) ----------

#[derive(Clone, Debug)]
struct BisectUnit {
    id: String,
    files: Vec<String>,
}

struct BisectOutcome {
    status: String,
    rejected: Vec<String>,
    reason: String,
}

fn cluster_units(units: &[BisectUnit]) -> Vec<Vec<BisectUnit>> {
    let mut parent: Vec<usize> = (0..units.len()).collect();
    fn find(parent: &mut [usize], mut i: usize) -> usize {
        while parent[i] != i {
            let next = parent[i];
            parent[i] = parent[next];
            i = next;
        }
        i
    }
    for left in 0..units.len() {
        for right in (left + 1)..units.len() {
            if units[right]
                .files
                .iter()
                .any(|f| units[left].files.contains(f))
            {
                let (a, b) = {
                    let ra = find(&mut parent, left);
                    let rb = find(&mut parent, right);
                    (ra, rb)
                };
                if a != b {
                    parent[b] = a;
                }
            }
        }
    }
    let mut groups: BTreeMap<usize, Vec<BisectUnit>> = BTreeMap::new();
    for (index, unit) in units.iter().enumerate() {
        let root = find(&mut parent, index);
        groups.entry(root).or_default().push(unit.clone());
    }
    let mut clusters: Vec<Vec<BisectUnit>> = groups.into_values().collect();
    for cluster in &mut clusters {
        cluster.sort_by(|a, b| a.id.cmp(&b.id));
    }
    clusters.sort_by(|a, b| {
        a.first()
            .map_or("", |u| u.id.as_str())
            .cmp(b.first().map_or("", |u| u.id.as_str()))
    });
    clusters
}

fn split_clusters(clusters: Vec<Vec<BisectUnit>>) -> (Vec<BisectUnit>, Vec<BisectUnit>) {
    let (mut left, mut right) = (Vec::new(), Vec::new());
    for cluster in clusters {
        if left.len() <= right.len() {
            left.extend(cluster);
        } else {
            right.extend(cluster);
        }
    }
    (left, right)
}

fn quarantine_hint(symbols: &[String]) -> String {
    let shown = symbols
        .iter()
        .take(5)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    let more = if symbols.len() > 5 {
        format!(", +{} more", symbols.len() - 5)
    } else {
        String::new()
    };
    let first = symbols.first().cloned().unwrap_or_default();
    format!(
        "  Quarantined: {shown}{more}. Inspect with `shrike explain {first}`; suppress with // shrike-ignore-next-line unused-export -- <reason> above the declaration."
    )
}

fn plural_symbols(n: usize) -> String {
    if n == 1 {
        "1 symbol".to_string()
    } else {
        format!("{n} symbols")
    }
}

pub(crate) fn clean_loop(payload: &CleanLoopPayload) -> ShrikeResult<CleanLoopOut> {
    if payload.checks.is_empty() {
        return Err(ShrikeError::Protocol(
            "no-checks: no verification checks were found; configure checks or add typecheck/lint/test scripts"
                .to_string(),
        ));
    }
    let root = PathBuf::from(&payload.root);
    let (mut plan, pair, head_snapshot) = if payload.scope == "current" {
        prepare_current(payload, &root)?
    } else {
        prepare_branch(payload, &root)?
    };
    let branch = format!(
        "{}-{}",
        payload.branch_prefix,
        plan.id.strip_prefix("plan_").unwrap_or(&plan.id)
    );
    let held_files = if payload.scope == "current" {
        hold_undeclared_files(&mut plan, &head_snapshot)
    } else {
        Vec::new()
    };
    store_plan_artifact(&root, &pair, &plan, &payload.tier)?;
    let check_names: Vec<String> = payload.checks.iter().map(|c| c.name.clone()).collect();
    let plan_value = serde_json::to_value(&plan)?;
    if plan.batches.is_empty() {
        return Ok(CleanLoopOut {
            plan: plan_value,
            outcome: "clean".to_string(),
            receipts: Vec::new(),
            branch: Some(branch),
            worktree: None,
            verified_symbols: 0,
            rejected_batches: 0,
            checks: check_names,
            exit_code: 0,
            error: None,
            recovery: None,
            quarantined: Vec::new(),
            human_lines: Vec::new(),
            held_files,
        });
    }
    let whole_files: BTreeSet<String> = if payload.scope == "current" {
        head_snapshot
            .unused_files
            .iter()
            .filter(|path| {
                head_snapshot
                    .files
                    .iter()
                    .find(|f| &f.path == *path)
                    .is_some_and(is_eligible_file)
            })
            .cloned()
            .collect()
    } else {
        BTreeSet::new()
    };
    let worktree = create_branch_worktree(&root, &branch, &pair.head_commit)?;
    let working_root = worktree.directory.clone();
    if let Err(error) = link_worktree_dependencies(&root, &working_root) {
        worktree.cleanup();
        return Err(error);
    }
    let baseline = match load_or_capture_baseline(
        &root,
        &working_root,
        &pair.head_commit,
        &payload.checks,
        &payload.baseline_path,
    ) {
        Ok(baseline) => baseline,
        Err(error) => {
            worktree.cleanup();
            return Err(error);
        }
    };
    let ctx = ReceiptContext {
        tool_version: payload.tool_version.clone(),
        base_ref: pair.base_ref.clone(),
        base_commit: pair.base_commit.clone(),
        base_graph_hash: pair.base_graph_hash.clone(),
        head_commit: pair.head_commit.clone(),
        head_graph_hash: pair.head_graph_hash.clone(),
        dirty: pair.dirty,
        environment: payload.environment.clone(),
    };
    let mut state = LoopState {
        root: root.clone(),
        working_root: working_root.clone(),
        config: payload.config.clone(),
        cache_dir: payload.cache_dir.clone(),
        checks: payload.checks.clone(),
        baseline,
        timeout_ms: payload.timeout_ms,
        accept_baseline_failures: payload.accept_baseline_failures,
        test_script: read_test_script(&root),
        head_commit: pair.head_commit.clone(),
        snapshot_cache: None,
        active_batch: None,
        active_compared: Vec::new(),
        active_patch: String::new(),
        active_recovery: None,
        whole_files,
        last_compared: Vec::new(),
        last_reason: String::new(),
        human_lines: Vec::new(),
    };
    let mut out = run_batches(&mut state, &ctx, &plan, &branch, &working_root, check_names);
    worktree.cleanup();
    out.held_files = held_files;
    Ok(out)
}

fn run_batches(
    state: &mut LoopState,
    ctx: &ReceiptContext,
    plan: &shrike_plan::DeletionPlan,
    branch: &str,
    working_root: &Path,
    check_names: Vec<String>,
) -> CleanLoopOut {
    let mut outcome = "verified".to_string();
    let mut had_rejection = false;
    let mut rejected_batches = 0u32;
    let mut verified_symbols = 0u32;
    let mut receipts: Vec<String> = Vec::new();
    let mut quarantined: Vec<QuarantineOut> = Vec::new();
    let plan_value = serde_json::to_value(plan).unwrap_or(Value::Null);

    let result: Result<(), FlowErr> = (|| {
        for batch in &plan.batches {
            let batch_like = BatchLike {
                id: batch.id.clone(),
                symbols: batch.symbols.clone(),
                files: batch.files.clone(),
                lines: batch.lines,
            };
            state.snapshot_batch(&batch_like)?;
            let applied = state.apply_and_compare(&batch_like.symbols.clone(), &batch_like)?;
            state.active_compared = applied.compared.clone();
            state.active_patch = state.write_patch(&batch.id);
            if applied.lines == 0 {
                continue;
            }
            let deletion = applied
                .coverage
                .clone()
                .unwrap_or_else(|| state.measure_current(&applied.planned));
            if deletion.verdict != "complete" {
                state.restore()?;
                let mut receipt_batch = batch_like.clone();
                receipt_batch.lines = applied.lines;
                let receipt = write_receipt(
                    &state.root,
                    ctx,
                    plan,
                    &receipt_batch,
                    &applied.compared,
                    "rejected",
                    &state.active_patch.clone(),
                    &[deletion_coverage_rejection(
                        &batch.symbols,
                        &batch.files,
                        &deletion,
                    )],
                    None,
                    Some(&deletion),
                )?;
                receipts.push(receipt);
                had_rejection = true;
                rejected_batches += 1;
                outcome = "rejected".to_string();
                state.human_lines.push(format!(
                    "Shrike: rejected {} ({}: {} planned line(s) retained).",
                    batch.id, deletion.verdict, deletion.retained_lines
                ));
                continue;
            }
            if applied.blocking.is_empty() {
                let unverified: Vec<Compared> = applied
                    .compared
                    .iter()
                    .filter(|c| {
                        c.result.required && is_unverified_classification(&c.classification)
                    })
                    .cloned()
                    .collect();
                if !unverified.is_empty() && !state.accept_baseline_failures {
                    state.restore()?;
                    let downgraded = unverified_outcome(&unverified).to_string();
                    let mut receipt_batch = batch_like.clone();
                    receipt_batch.lines = applied.lines;
                    let receipt = write_receipt(
                        &state.root,
                        ctx,
                        plan,
                        &receipt_batch,
                        &applied.compared,
                        &downgraded,
                        &state.active_patch.clone(),
                        &unverified_rejections(&batch_like, &unverified),
                        None,
                        Some(&deletion),
                    )?;
                    receipts.push(receipt);
                    had_rejection = true;
                    rejected_batches += 1;
                    outcome = downgraded.clone();
                    state.human_lines.push(format!(
                        "Shrike: rejected {} ({}: {}); changes reverted.",
                        batch.id,
                        downgraded,
                        unverified
                            .iter()
                            .map(|c| c.result.name.clone())
                            .collect::<Vec<_>>()
                            .join(", ")
                    ));
                    continue;
                }
                commit_all(
                    &state.working_root,
                    &format!(
                        "shrike: remove {} dead symbol{} ({})",
                        batch.symbols.len(),
                        if batch.symbols.len() == 1 { "" } else { "s" },
                        batch.id
                    ),
                )?;
                verified_symbols += batch.symbols.len() as u32;
                let committed_outcome = if unverified.is_empty() {
                    "verified".to_string()
                } else {
                    unverified_outcome(&unverified).to_string()
                };
                if committed_outcome != "verified" {
                    outcome = committed_outcome.clone();
                }
                let mut receipt_batch = batch_like.clone();
                receipt_batch.lines = applied.lines;
                let rej = if unverified.is_empty() {
                    Vec::new()
                } else {
                    unverified_rejections(&batch_like, &unverified)
                };
                let receipt = write_receipt(
                    &state.root,
                    ctx,
                    plan,
                    &receipt_batch,
                    &applied.compared,
                    &committed_outcome,
                    &state.active_patch.clone(),
                    &rej,
                    None,
                    Some(&deletion),
                )?;
                receipts.push(receipt);
                if unverified.is_empty() {
                    state.human_lines.push(format!(
                        "Verified {}: {} symbols, {} files.",
                        batch.id,
                        batch.symbols.len(),
                        batch.files.len()
                    ));
                } else {
                    state.human_lines.push(format!(
                        "Shrike: committed {} with unverified checks accepted ({}).",
                        batch.id,
                        unverified
                            .iter()
                            .map(|c| c.result.name.clone())
                            .collect::<Vec<_>>()
                            .join(", ")
                    ));
                }
                continue;
            }

            // Blocking failure: bisect before giving up on the batch.
            let bisect_snapshot = state.restore_and_analyze()?;
            let bisection = state.bisect_batch(&bisect_snapshot, &batch_like)?;
            if bisection.status == "inconclusive" {
                state.restore()?;
                let checks_for_receipt = if state.last_compared.is_empty() {
                    applied.compared.clone()
                } else {
                    state.last_compared.clone()
                };
                let mut receipt_batch = batch_like.clone();
                receipt_batch.lines = applied.lines;
                let receipt = write_receipt(
                    &state.root,
                    ctx,
                    plan,
                    &receipt_batch,
                    &checks_for_receipt,
                    "error",
                    &state.active_patch.clone(),
                    &rejections_for(
                        &batch.symbols,
                        &batch.files,
                        &applied.blocking,
                        &bisection.reason,
                    ),
                    None,
                    None,
                )?;
                receipts.push(receipt);
                had_rejection = true;
                rejected_batches += 1;
                outcome = "error".to_string();
                state.human_lines.push(format!(
                    "Shrike: batch {} could not be bisected ({}); skipped, continuing with remaining batches.",
                    batch.id, bisection.reason
                ));
                state.human_lines.push(quarantine_hint(&batch.symbols));
                quarantined.push(QuarantineOut {
                    kind: "inconclusive".to_string(),
                    batch_id: batch.id.clone(),
                    symbols: batch.symbols.clone(),
                    reason: bisection.reason.clone(),
                    checks: Vec::new(),
                });
                continue;
            }
            if bisection.status == "pass" {
                let retry = state.apply_and_compare(&batch.symbols.clone(), &batch_like)?;
                state.active_compared = retry.compared.clone();
                let retry_unverified: Vec<Compared> = retry
                    .compared
                    .iter()
                    .filter(|c| {
                        c.result.required && is_unverified_classification(&c.classification)
                    })
                    .cloned()
                    .collect();
                if retry.blocking.is_empty()
                    && !retry_unverified.is_empty()
                    && !state.accept_baseline_failures
                {
                    state.restore()?;
                    let downgraded = unverified_outcome(&retry_unverified).to_string();
                    let mut receipt_batch = batch_like.clone();
                    receipt_batch.lines = retry.lines;
                    let receipt = write_receipt(
                        &state.root,
                        ctx,
                        plan,
                        &receipt_batch,
                        &retry.compared,
                        &downgraded,
                        &state.active_patch.clone(),
                        &unverified_rejections(&batch_like, &retry_unverified),
                        None,
                        None,
                    )?;
                    receipts.push(receipt);
                    had_rejection = true;
                    rejected_batches += 1;
                    outcome = downgraded;
                    continue;
                }
                if retry.blocking.is_empty() {
                    state.active_patch = state.write_patch(&batch.id);
                    let retry_deletion = retry
                        .coverage
                        .clone()
                        .unwrap_or_else(|| state.measure_current(&retry.planned));
                    if retry_deletion.verdict != "complete" {
                        state.restore()?;
                        let mut receipt_batch = batch_like.clone();
                        receipt_batch.lines = retry.lines;
                        let receipt = write_receipt(
                            &state.root,
                            ctx,
                            plan,
                            &receipt_batch,
                            &retry.compared,
                            "rejected",
                            &state.active_patch.clone(),
                            &[deletion_coverage_rejection(
                                &batch.symbols,
                                &batch.files,
                                &retry_deletion,
                            )],
                            None,
                            Some(&retry_deletion),
                        )?;
                        receipts.push(receipt);
                        had_rejection = true;
                        rejected_batches += 1;
                        outcome = "rejected".to_string();
                        continue;
                    }
                    commit_all(
                        &state.working_root,
                        &format!(
                            "shrike: remove {} dead symbol{} ({})",
                            batch.symbols.len(),
                            if batch.symbols.len() == 1 { "" } else { "s" },
                            batch.id
                        ),
                    )?;
                    verified_symbols += batch.symbols.len() as u32;
                    let retry_outcome = if retry_unverified.is_empty() {
                        "flaky".to_string()
                    } else {
                        unverified_outcome(&retry_unverified).to_string()
                    };
                    if matches!(retry_outcome.as_str(), "known-failure" | "skipped") {
                        outcome = retry_outcome.clone();
                    }
                    let mut receipt_batch = batch_like.clone();
                    receipt_batch.lines = retry.lines;
                    let rej = if retry_unverified.is_empty() {
                        Vec::new()
                    } else {
                        unverified_rejections(&batch_like, &retry_unverified)
                    };
                    let receipt = write_receipt(
                        &state.root,
                        ctx,
                        plan,
                        &receipt_batch,
                        &retry.compared,
                        &retry_outcome,
                        &state.active_patch.clone(),
                        &rej,
                        None,
                        Some(&retry_deletion),
                    )?;
                    receipts.push(receipt);
                    state
                        .human_lines
                        .push(format!("Verified {} (flaky on first attempt).", batch.id));
                    continue;
                }
                state.restore()?;
            }
            if bisection.status == "interaction-failure"
                || bisection.rejected.is_empty()
                || bisection.rejected.len() == batch.symbols.len()
            {
                let mut receipt_batch = batch_like.clone();
                receipt_batch.lines = applied.lines;
                let receipt_outcome = if bisection.status == "interaction-failure" {
                    "interaction-failure"
                } else {
                    "rejected"
                };
                let receipt = write_receipt(
                    &state.root,
                    ctx,
                    plan,
                    &receipt_batch,
                    &applied.compared,
                    receipt_outcome,
                    &state.active_patch.clone(),
                    &rejections_for(
                        &batch.symbols,
                        &batch.files,
                        &applied.blocking,
                        &bisection.reason,
                    ),
                    None,
                    None,
                )?;
                receipts.push(receipt);
                had_rejection = true;
                rejected_batches += 1;
                outcome = receipt_outcome.to_string();
                state.human_lines.push(format!(
                    "Shrike: batch {} rejected ({}); changes reverted.",
                    batch.id, bisection.reason
                ));
                state.human_lines.push(quarantine_hint(&batch.symbols));
                quarantined.push(QuarantineOut {
                    kind: receipt_outcome.to_string(),
                    batch_id: batch.id.clone(),
                    symbols: batch.symbols.clone(),
                    reason: bisection.reason.clone(),
                    checks: Vec::new(),
                });
                continue;
            }

            // Culprit path: reject the failing subset, verify the remainder.
            let culprit = bisection.rejected.clone();
            let culprit_batch = subset_batch(
                &bisect_snapshot,
                &batch_like,
                &culprit,
                &format!("{}-rejected", batch.id),
            );
            let culprit_run = state.apply_and_compare(&culprit.clone(), &culprit_batch)?;
            state.active_compared = culprit_run.compared.clone();
            state.active_patch = state.write_patch(&culprit_batch.id);
            state.restore()?;
            let mut culprit_receipt_batch = culprit_batch.clone();
            culprit_receipt_batch.lines = culprit_run.lines;
            let receipt = write_receipt(
                &state.root,
                ctx,
                plan,
                &culprit_receipt_batch,
                &culprit_run.compared,
                "rejected",
                &state.active_patch.clone(),
                &rejections_for(
                    &culprit,
                    &culprit_batch.files,
                    &culprit_run.blocking,
                    &bisection.reason,
                ),
                None,
                None,
            )?;
            receipts.push(receipt);
            had_rejection = true;
            rejected_batches += 1;
            outcome = "rejected".to_string();
            state.human_lines.push(format!(
                "Shrike: rejected {} from {} ({}).",
                plural_symbols(culprit.len()),
                batch.id,
                culprit_run
                    .blocking
                    .iter()
                    .map(|c| c.result.name.clone())
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
            state.human_lines.push(quarantine_hint(&culprit));
            quarantined.push(QuarantineOut {
                kind: "culprit".to_string(),
                batch_id: batch.id.clone(),
                symbols: culprit.clone(),
                reason: bisection.reason.clone(),
                checks: culprit_run
                    .blocking
                    .iter()
                    .map(|c| c.result.name.clone())
                    .collect(),
            });
            let remainder: Vec<String> = batch
                .symbols
                .iter()
                .filter(|s| !culprit.contains(s))
                .cloned()
                .collect();
            if remainder.is_empty() {
                continue;
            }
            state.snapshot_batch(&batch_like)?;
            let remainder_run = state.apply_and_compare(&remainder.clone(), &batch_like)?;
            state.active_compared = remainder_run.compared.clone();
            let rem_unverified: Vec<Compared> = remainder_run
                .compared
                .iter()
                .filter(|c| c.result.required && is_unverified_classification(&c.classification))
                .cloned()
                .collect();
            if !remainder_run.blocking.is_empty()
                || (!rem_unverified.is_empty() && !state.accept_baseline_failures)
            {
                state.restore()?;
                let (receipt_outcome, rej) = if !remainder_run.blocking.is_empty() {
                    (
                        "rejected".to_string(),
                        rejections_for(
                            &batch.symbols,
                            &batch.files,
                            &remainder_run.blocking,
                            "remainder failed after bisection",
                        ),
                    )
                } else {
                    (
                        unverified_outcome(&rem_unverified).to_string(),
                        unverified_rejections(&batch_like, &rem_unverified),
                    )
                };
                let mut receipt_batch = batch_like.clone();
                receipt_batch.lines = remainder_run.lines;
                let receipt = write_receipt(
                    &state.root,
                    ctx,
                    plan,
                    &receipt_batch,
                    &remainder_run.compared,
                    &receipt_outcome,
                    &state.active_patch.clone(),
                    &rej,
                    None,
                    None,
                )?;
                receipts.push(receipt);
                had_rejection = true;
                rejected_batches += 1;
                outcome = receipt_outcome;
                continue;
            }
            let remainder_batch = subset_batch(
                &bisect_snapshot,
                &batch_like,
                &remainder,
                &format!("{}-verified", batch.id),
            );
            state.active_patch = state.write_patch(&remainder_batch.id);
            let remainder_deletion = remainder_run
                .coverage
                .clone()
                .unwrap_or_else(|| state.measure_current(&remainder_run.planned));
            if remainder_deletion.verdict != "complete" {
                state.restore()?;
                let mut receipt_batch = remainder_batch.clone();
                receipt_batch.lines = remainder_run.lines;
                let receipt = write_receipt(
                    &state.root,
                    ctx,
                    plan,
                    &receipt_batch,
                    &remainder_run.compared,
                    "rejected",
                    &state.active_patch.clone(),
                    &[deletion_coverage_rejection(
                        &remainder_batch.symbols,
                        &remainder_batch.files,
                        &remainder_deletion,
                    )],
                    None,
                    Some(&remainder_deletion),
                )?;
                receipts.push(receipt);
                had_rejection = true;
                rejected_batches += 1;
                outcome = "rejected".to_string();
                continue;
            }
            commit_all(
                &state.working_root,
                &format!(
                    "shrike: remove {} dead symbol{} ({})",
                    remainder.len(),
                    if remainder.len() == 1 { "" } else { "s" },
                    batch.id
                ),
            )?;
            verified_symbols += remainder.len() as u32;
            let rem_outcome = if rem_unverified.is_empty() {
                "verified".to_string()
            } else {
                unverified_outcome(&rem_unverified).to_string()
            };
            if rem_outcome != "verified" {
                outcome = rem_outcome.clone();
            }
            let mut receipt_batch = remainder_batch.clone();
            receipt_batch.lines = remainder_run.lines;
            let rej = if rem_unverified.is_empty() {
                Vec::new()
            } else {
                unverified_rejections(&remainder_batch, &rem_unverified)
            };
            let receipt = write_receipt(
                &state.root,
                ctx,
                plan,
                &receipt_batch,
                &remainder_run.compared,
                &rem_outcome,
                &state.active_patch.clone(),
                &rej,
                None,
                Some(&remainder_deletion),
            )?;
            receipts.push(receipt);
            state.human_lines.push(format!(
                "Verified {} of {} symbols from {}.",
                remainder.len(),
                batch.symbols.len(),
                batch.id
            ));
        }
        Ok(())
    })();

    match result {
        Ok(()) => CleanLoopOut {
            plan: plan_value,
            outcome: outcome.clone(),
            receipts,
            branch: Some(branch.to_string()),
            worktree: Some(working_root.to_string_lossy().into_owned()),
            verified_symbols,
            rejected_batches,
            checks: check_names,
            exit_code: if had_rejection { 3 } else { 0 },
            error: None,
            recovery: None,
            quarantined,
            human_lines: state.human_lines.clone(),
            held_files: Vec::new(),
        },
        Err(FlowErr::RevertFailed) => {
            let recovery = state.active_recovery.clone();
            let message = format!(
                "revert failed; recovery snapshot: {}",
                recovery
                    .as_ref()
                    .map_or("unavailable", |r| r.snapshot_path.as_str())
            );
            if let Some(active) = &state.active_batch {
                let patch = state.active_patch.clone();
                if let Ok(receipt) = write_receipt(
                    &state.root,
                    ctx,
                    plan,
                    active,
                    &state.active_compared,
                    "revert-failed",
                    &patch,
                    &[],
                    recovery.as_ref(),
                    None,
                ) {
                    receipts.push(receipt);
                }
            }
            CleanLoopOut {
                plan: plan_value,
                outcome: "revert-failed".to_string(),
                receipts,
                branch: Some(branch.to_string()),
                worktree: Some(working_root.to_string_lossy().into_owned()),
                verified_symbols,
                rejected_batches,
                checks: check_names,
                exit_code: 5,
                error: Some(message),
                recovery: recovery.map(|r| {
                    json!({"snapshotPath": r.snapshot_path, "restoreCommand": r.restore_command})
                }),
                quarantined,
                human_lines: state.human_lines.clone(),
                held_files: Vec::new(),
            }
        }
        Err(FlowErr::Other(error)) => CleanLoopOut {
            plan: plan_value,
            outcome: "error".to_string(),
            receipts,
            branch: Some(branch.to_string()),
            worktree: Some(working_root.to_string_lossy().into_owned()),
            verified_symbols,
            rejected_batches,
            checks: check_names,
            exit_code: 4,
            error: Some(error.to_string()),
            recovery: None,
            quarantined,
            human_lines: state.human_lines.clone(),
            held_files: Vec::new(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_loop_holds_a_file_that_declares_nothing() {
        let temp = tempfile::tempdir().expect("tempdir");
        for (path, source) in [
            ("package.json", r#"{"name":"held","private":true}"#),
            (
                "src/start.js",
                "import { listen } from \"./listen.js\";\nlisten();\n",
            ),
            ("src/listen.js", "export function listen() {}\n"),
            ("old/unused.js", "export const unused = 1;\n"),
            ("old/barrel.js", "export * from \"./unused.js\";\n"),
        ] {
            let full = temp.path().join(path);
            std::fs::create_dir_all(full.parent().expect("parent")).expect("directories");
            std::fs::write(full, source).expect("fixture");
        }
        let config = EngineConfig::default();
        let cache = Some(temp.path().join("cache").to_string_lossy().into_owned());
        let snapshot = analyze_snapshot(temp.path(), &config, &cache, None).expect("analysis");
        let delta = build_current_delta(&snapshot, "head", false);
        let plan = shrike_plan::build_plan(&snapshot, &delta, &config);
        let mut plan = recount_current_plan(plan, &snapshot);
        let planned = |plan: &shrike_plan::DeletionPlan| -> BTreeSet<String> {
            plan.batches
                .iter()
                .flat_map(|batch| batch.files.iter().cloned())
                .collect()
        };
        assert!(planned(&plan).contains("src/start.js"), "{plan:?}");

        let held = hold_undeclared_files(&mut plan, &snapshot);
        assert_eq!(held, ["src/start.js"]);
        assert_eq!(
            planned(&plan),
            BTreeSet::from(["old/barrel.js".to_string(), "old/unused.js".to_string()]),
            "the held script keeps what it imports; dead declarations still go"
        );
        assert_eq!(plan.totals.symbols, 1);
        assert_eq!(plan.totals.files, 2);
    }
}
