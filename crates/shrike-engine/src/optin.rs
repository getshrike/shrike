//! Opt-in analyses that read source after the cached graph snapshot is built.
//!
//! Each command is separate from `analyze`, is never part of the default path,
//! and returns a deterministic report. None of these analyses can authorize a
//! deletion; they emit evidence that the cleanup projection may consume.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::de::DeserializeOwned;
use shrike_core::{EngineConfig, ShrikeResult, hash_bytes};

use crate::analyze::{Analyzed, analyze_payload};
use crate::inputs;
use crate::payloads::AnalyzePayload;

/// Bumped when the analysis-cache layout or key derivation changes. It is
/// deliberately separate from `ANALYSIS_VERSION`: an analyzer may change its
/// output while the graph stays identical, and each crate carries its own
/// `*_ANALYSIS_VERSION` for that.
const ANALYSIS_CACHE_VERSION: &str = "1";

fn analyzed(root: &str, config: EngineConfig, cache_dir: Option<String>) -> ShrikeResult<Analyzed> {
    analyze_payload(&AnalyzePayload {
        root: root.to_string(),
        config,
        cache_dir,
        git_commit: None,
    })
}

fn cache_root(root: &str, cache_dir: Option<&str>) -> PathBuf {
    cache_dir.map_or_else(
        || Path::new(root).join(".shrike").join("cache"),
        PathBuf::from,
    )
}

/// Content-addressed analysis key: cache version, analysis name, analyzer
/// version, input graph hash, and the serialized options. Two runs with the
/// same inputs produce the same key and therefore byte-identical reports.
fn analysis_key(
    name: &str,
    version: &str,
    graph_hash: &str,
    options: &impl Serialize,
) -> ShrikeResult<String> {
    let options = serde_json::to_vec(options)?;
    let mut input = Vec::new();
    input.extend_from_slice(ANALYSIS_CACHE_VERSION.as_bytes());
    input.push(0);
    input.extend_from_slice(name.as_bytes());
    input.push(0);
    input.extend_from_slice(version.as_bytes());
    input.push(0);
    input.extend_from_slice(graph_hash.as_bytes());
    input.push(0);
    input.extend_from_slice(&options);
    Ok(hash_bytes(&input))
}

/// Read a cached analysis or compute, serialize, and store it. The cache is
/// disposable: a missing, unreadable, or invalid entry recomputes and never
/// changes the answer.
fn cached<T>(
    cache_dir: &Path,
    name: &str,
    key: &str,
    compute: impl FnOnce() -> ShrikeResult<T>,
) -> ShrikeResult<T>
where
    T: Serialize + DeserializeOwned,
{
    let hex = key.split_once(':').map_or(key, |(_, hex)| hex);
    let path = cache_dir
        .join("analyses")
        .join(name)
        .join(format!("{hex}.json"));
    if let Ok(bytes) = fs::read(&path)
        && let Ok(value) = serde_json::from_slice::<T>(&bytes)
    {
        return Ok(value);
    }
    let value = compute()?;
    let bytes = serde_json::to_vec(&value)?;
    // A read-only checkout or a full disk must not fail an analysis.
    let _ = crate::cache::atomic_write(&path, &bytes);
    Ok(value)
}

pub(crate) fn dupes(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
    options: &shrike_clones::DuplicationOptions,
) -> ShrikeResult<shrike_clones::DuplicationReport> {
    let dir = cache_root(root, cache_dir.as_deref());
    let analyzed = analyzed(root, config, cache_dir)?;
    let key = analysis_key(
        "dupes",
        shrike_clones::CLONE_ANALYSIS_VERSION,
        &analyzed.snapshot.graph_hash,
        options,
    )?;
    cached(&dir, "dupes", &key, || {
        let sources = inputs::load(
            Path::new(root),
            &analyzed.snapshot,
            &["ts", "tsx", "js", "jsx", "mjs", "cjs"],
        );
        let clone_inputs: Vec<shrike_clones::CloneInput> = sources
            .into_iter()
            .map(|source| {
                shrike_clones::CloneInput::new(
                    source.path,
                    source.source,
                    source.generated,
                    source.parse_status,
                    source.lines,
                )
            })
            .collect();
        Ok(shrike_clones::detect(
            &clone_inputs,
            options,
            &analyzed.snapshot.graph_hash,
        ))
    })
}

pub(crate) fn health(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
    options: &shrike_health::HealthOptions,
) -> ShrikeResult<shrike_health::HealthReport> {
    let dir = cache_root(root, cache_dir.as_deref());
    let analyzed = analyzed(root, config, cache_dir)?;
    let key = analysis_key(
        "health",
        shrike_health::HEALTH_ANALYSIS_VERSION,
        &analyzed.snapshot.graph_hash,
        options,
    )?;
    cached(&dir, "health", &key, || {
        let sources = inputs::load(
            Path::new(root),
            &analyzed.snapshot,
            &["ts", "tsx", "js", "jsx", "mjs", "cjs"],
        );
        let health_inputs: Vec<shrike_health::HealthInput> = sources
            .into_iter()
            .map(|source| {
                shrike_health::HealthInput::new(
                    source.path,
                    source.source,
                    source.generated,
                    source.parse_status,
                    source.lines,
                )
            })
            .collect();
        Ok(shrike_health::analyze(
            &health_inputs,
            options,
            &analyzed.snapshot.graph_hash,
        ))
    })
}

pub(crate) fn arch(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
    options: &shrike_arch::ArchOptions,
) -> ShrikeResult<shrike_arch::ArchReport> {
    let dir = cache_root(root, cache_dir.as_deref());
    let analyzed = analyzed(root, config, cache_dir)?;
    let key = analysis_key(
        "arch",
        shrike_arch::ARCH_ANALYSIS_VERSION,
        &analyzed.snapshot.graph_hash,
        options,
    )?;
    cached(&dir, "arch", &key, || {
        Ok(shrike_arch::analyze(&analyzed.snapshot, options))
    })
}

pub(crate) fn flags(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
    options: &shrike_flags::FlagsOptions,
) -> ShrikeResult<shrike_flags::FlagsReport> {
    let dir = cache_root(root, cache_dir.as_deref());
    let analyzed = analyzed(root, config, cache_dir)?;
    let key = analysis_key(
        "flags",
        shrike_flags::FLAGS_ANALYSIS_VERSION,
        &analyzed.snapshot.graph_hash,
        options,
    )?;
    cached(&dir, "flags", &key, || {
        let sources = inputs::load(
            Path::new(root),
            &analyzed.snapshot,
            &["ts", "tsx", "js", "jsx", "mjs", "cjs"],
        );
        let flag_inputs: Vec<shrike_flags::FlagInput> = sources
            .into_iter()
            .map(|source| {
                shrike_flags::FlagInput::new(
                    source.path,
                    source.source,
                    source.generated,
                    source.parse_status,
                    source.test_file,
                )
            })
            .collect();
        let mut report =
            shrike_flags::analyze(&flag_inputs, options, &analyzed.snapshot.graph_hash);
        let dead: Vec<(String, shrike_core::Span)> = analyzed
            .snapshot
            .candidates
            .iter()
            .filter_map(|key| analyzed.snapshot.symbol(key))
            .map(|symbol| (symbol.file.clone(), symbol.span))
            .collect();
        shrike_flags::annotate_dead_guards(&mut report, &dead);
        Ok(report)
    })
}

pub(crate) fn style(
    root: &str,
    mut config: EngineConfig,
    cache_dir: Option<String>,
    options: &shrike_css::StyleOptions,
) -> ShrikeResult<shrike_css::StyleReport> {
    // `shrike style` is the one command that must see stylesheets. The
    // default include is source-only, so extend it here instead of asking
    // every project to add CSS globs to its config. This changes discovery
    // only for the opt-in command; the default analyze path is untouched.
    for pattern in ["**/*.css", "**/*.scss", "**/*.sass", "**/*.less"] {
        if !config.include.iter().any(|value| value == pattern) {
            config.include.push(pattern.to_string());
        }
    }
    let dir = cache_root(root, cache_dir.as_deref());
    let analyzed = analyzed(root, config, cache_dir)?;
    let key = analysis_key(
        "style",
        shrike_css::CSS_ANALYSIS_VERSION,
        &analyzed.snapshot.graph_hash,
        options,
    )?;
    cached(&dir, "style", &key, || {
        let sources = inputs::load(
            Path::new(root),
            &analyzed.snapshot,
            &[
                "css", "scss", "sass", "less", "ts", "tsx", "js", "jsx", "mjs", "cjs", "vue",
                "svelte", "astro",
            ],
        );
        let css_inputs: Vec<shrike_css::CssInput> = sources
            .into_iter()
            .map(|source| {
                let extension = source
                    .path
                    .rsplit_once('.')
                    .map_or("", |(_, extension)| extension)
                    .to_ascii_lowercase();
                let stylesheet = matches!(extension.as_str(), "css" | "scss" | "sass" | "less");
                let kind = if stylesheet {
                    if source.path.contains(".module.") {
                        "module"
                    } else {
                        "css"
                    }
                } else {
                    extension.as_str()
                };
                // Stylesheets are not TypeScript modules, so the graph parser
                // marks them skipped. The CSS parser is the authority here; its
                // own findings are reported through the styling diagnostics.
                let parse_status = if stylesheet {
                    "ok"
                } else {
                    source.parse_status
                };
                shrike_css::CssInput::new(source.path, source.source, kind, parse_status)
            })
            .collect();
        Ok(shrike_css::analyze(
            &css_inputs,
            options,
            &analyzed.snapshot.graph_hash,
        ))
    })
}

pub(crate) fn security(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
) -> ShrikeResult<shrike_security::SecurityReport> {
    let dir = cache_root(root, cache_dir.as_deref());
    let analyzed = analyzed(root, config, cache_dir)?;
    let key = analysis_key(
        "security",
        shrike_security::SECURITY_ANALYSIS_VERSION,
        &analyzed.snapshot.graph_hash,
        &(),
    )?;
    cached(&dir, "security", &key, || {
        let sources = inputs::load(
            Path::new(root),
            &analyzed.snapshot,
            &["ts", "tsx", "js", "jsx", "mjs", "cjs"],
        );
        let security_inputs: Vec<shrike_security::SecurityInput> = sources
            .into_iter()
            .map(|source| {
                shrike_security::SecurityInput::new(
                    source.path,
                    source.source,
                    source.generated,
                    source.parse_status,
                )
            })
            .collect();
        Ok(shrike_security::analyze(
            &security_inputs,
            &analyzed.snapshot.graph_hash,
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn analysis_key_is_stable_and_option_sensitive() {
        let first =
            analysis_key("dupes", "1", "blake3:00", &serde_json::json!({"a": 1})).expect("key");
        let second =
            analysis_key("dupes", "1", "blake3:00", &serde_json::json!({"a": 1})).expect("key");
        let changed =
            analysis_key("dupes", "1", "blake3:00", &serde_json::json!({"a": 2})).expect("key");
        assert_eq!(first, second);
        assert_ne!(first, changed);
        assert!(first.starts_with("blake3:"));
    }

    #[test]
    fn cached_analysis_recomputes_only_on_a_miss_or_corruption() {
        let directory = tempfile::tempdir().expect("tempdir");
        let key = analysis_key("test", "1", "blake3:00", &()).expect("key");
        let mut calls = 0;
        let first: serde_json::Value = cached(directory.path(), "test", &key, || {
            calls += 1;
            Ok(serde_json::json!({"value": 1}))
        })
        .expect("first");
        let second: serde_json::Value = cached(directory.path(), "test", &key, || {
            calls += 1;
            Ok(serde_json::json!({"value": 2}))
        })
        .expect("second");
        assert_eq!(calls, 1);
        assert_eq!(first, second);

        let hex = key.split_once(':').map_or(key.as_str(), |(_, hex)| hex);
        let path = directory
            .path()
            .join("analyses")
            .join("test")
            .join(format!("{hex}.json"));
        fs::write(&path, b"not json").expect("corrupt");
        let third: serde_json::Value = cached(directory.path(), "test", &key, || {
            calls += 1;
            Ok(serde_json::json!({"value": 3}))
        })
        .expect("third");
        assert_eq!(calls, 2);
        assert_eq!(third, serde_json::json!({"value": 3}));
    }
}
