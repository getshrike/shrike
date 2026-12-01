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

const SOURCE_EXTENSIONS: &[&str] = &["ts", "tsx", "js", "jsx", "mjs", "cjs"];
const STYLE_EXTENSIONS: &[&str] = &[
    "css", "scss", "sass", "less", "ts", "tsx", "js", "jsx", "mjs", "cjs", "vue", "svelte", "astro",
];
const STYLE_CONFIG_INCLUDE: &[&str] = &["**/*.css", "**/*.scss", "**/*.sass", "**/*.less"];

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

/// Everything the shared cached run needs from an analyzer, as data.
#[derive(Clone, Copy)]
struct AnalysisSpec {
    name: &'static str,
    version: &'static str,
    extensions: &'static [&'static str],
    config_include: &'static [&'static str],
}

impl AnalysisSpec {
    fn new(name: &'static str, version: &'static str) -> Self {
        Self {
            name,
            version,
            extensions: &[],
            config_include: &[],
        }
    }

    fn with_sources(mut self, extensions: &'static [&'static str]) -> Self {
        self.extensions = extensions;
        self
    }

    fn with_config_include(mut self, patterns: &'static [&'static str]) -> Self {
        self.config_include = patterns;
        self
    }
}

/// The one cache/load/analyze sequence. An adapter supplies the spec, a source
/// mapping and a compute step; adding a seventh analyzer adds one small
/// `run_cached` call rather than another copy of this ritual.
fn run_cached<T, O, I, M, C>(
    spec: AnalysisSpec,
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
    options: &O,
    map: M,
    compute: C,
) -> ShrikeResult<T>
where
    T: Serialize + DeserializeOwned,
    O: Serialize,
    M: Fn(inputs::SourceInput) -> I,
    C: FnOnce(&Analyzed, Vec<I>) -> ShrikeResult<T>,
{
    let dir = cache_root(root, cache_dir.as_deref());
    let mut config = config;
    for pattern in spec.config_include {
        if !config.include.iter().any(|value| value == pattern) {
            config.include.push((*pattern).to_string());
        }
    }
    let analyzed = analyzed(root, config, cache_dir)?;
    let key = analysis_key(
        spec.name,
        spec.version,
        &analyzed.snapshot.graph_hash,
        options,
    )?;
    cached(&dir, spec.name, &key, || {
        let mapped = inputs::load(Path::new(root), &analyzed.snapshot, spec.extensions)
            .into_iter()
            .map(&map)
            .collect();
        compute(&analyzed, mapped)
    })
}

pub(crate) fn dupes(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
    options: &shrike_clones::DuplicationOptions,
) -> ShrikeResult<shrike_clones::DuplicationReport> {
    run_cached(
        AnalysisSpec::new("dupes", shrike_clones::CLONE_ANALYSIS_VERSION)
            .with_sources(SOURCE_EXTENSIONS),
        root,
        config,
        cache_dir,
        options,
        |source| {
            shrike_clones::CloneInput::new(
                source.path,
                source.source,
                source.generated,
                source.parse_status,
                source.lines,
            )
        },
        |analyzed, inputs: Vec<shrike_clones::CloneInput>| {
            Ok(shrike_clones::detect(
                &inputs,
                options,
                &analyzed.snapshot.graph_hash,
            ))
        },
    )
}

pub(crate) fn health(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
    options: &shrike_health::HealthOptions,
) -> ShrikeResult<shrike_health::HealthReport> {
    run_cached(
        AnalysisSpec::new("health", shrike_health::HEALTH_ANALYSIS_VERSION)
            .with_sources(SOURCE_EXTENSIONS),
        root,
        config,
        cache_dir,
        options,
        |source| {
            shrike_health::HealthInput::new(
                source.path,
                source.source,
                source.generated,
                source.parse_status,
                source.lines,
            )
        },
        |analyzed, inputs: Vec<shrike_health::HealthInput>| {
            Ok(shrike_health::analyze(
                &inputs,
                options,
                &analyzed.snapshot.graph_hash,
            ))
        },
    )
}

pub(crate) fn arch(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
    options: &shrike_arch::ArchOptions,
) -> ShrikeResult<shrike_arch::ArchReport> {
    run_cached(
        AnalysisSpec::new("arch", shrike_arch::ARCH_ANALYSIS_VERSION),
        root,
        config,
        cache_dir,
        options,
        |source| source.path,
        |analyzed, _inputs: Vec<String>| Ok(shrike_arch::analyze(&analyzed.snapshot, options)),
    )
}

pub(crate) fn flags(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
    options: &shrike_flags::FlagsOptions,
) -> ShrikeResult<shrike_flags::FlagsReport> {
    run_cached(
        AnalysisSpec::new("flags", shrike_flags::FLAGS_ANALYSIS_VERSION)
            .with_sources(SOURCE_EXTENSIONS),
        root,
        config,
        cache_dir,
        options,
        |source| {
            shrike_flags::FlagInput::new(
                source.path,
                source.source,
                source.generated,
                source.parse_status,
                source.test_file,
            )
        },
        |analyzed, inputs: Vec<shrike_flags::FlagInput>| {
            let mut report = shrike_flags::analyze(&inputs, options, &analyzed.snapshot.graph_hash);
            let dead: Vec<(String, shrike_core::Span)> = analyzed
                .snapshot
                .candidates
                .iter()
                .filter_map(|key| analyzed.snapshot.symbol(key))
                .map(|symbol| (symbol.file.clone(), symbol.span))
                .collect();
            shrike_flags::annotate_dead_guards(&mut report, &dead);
            Ok(report)
        },
    )
}

pub(crate) fn style(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
    options: &shrike_css::StyleOptions,
) -> ShrikeResult<shrike_css::StyleReport> {
    // `shrike style` is the one command that must see stylesheets. The
    // default include is source-only, so the spec extends it here instead of
    // asking every project to add CSS globs to its config. This changes
    // discovery only for the opt-in command; the default analyze path is
    // untouched.
    run_cached(
        AnalysisSpec::new("style", shrike_css::CSS_ANALYSIS_VERSION)
            .with_sources(STYLE_EXTENSIONS)
            .with_config_include(STYLE_CONFIG_INCLUDE),
        root,
        config,
        cache_dir,
        options,
        |source| {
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
        },
        |analyzed, inputs: Vec<shrike_css::CssInput>| {
            Ok(shrike_css::analyze(
                &inputs,
                options,
                &analyzed.snapshot.graph_hash,
            ))
        },
    )
}

pub(crate) fn security(
    root: &str,
    config: EngineConfig,
    cache_dir: Option<String>,
) -> ShrikeResult<shrike_security::SecurityReport> {
    run_cached(
        AnalysisSpec::new("security", shrike_security::SECURITY_ANALYSIS_VERSION)
            .with_sources(SOURCE_EXTENSIONS),
        root,
        config,
        cache_dir,
        &(),
        |source| {
            shrike_security::SecurityInput::new(
                source.path,
                source.source,
                source.generated,
                source.parse_status,
            )
        },
        |analyzed, inputs: Vec<shrike_security::SecurityInput>| {
            Ok(shrike_security::analyze(
                &inputs,
                &analyzed.snapshot.graph_hash,
            ))
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use tempfile::tempdir;

    const CASES: &[(&str, &str, &[&str], &[&str])] = &[
        (
            "dupes",
            shrike_clones::CLONE_ANALYSIS_VERSION,
            SOURCE_EXTENSIONS,
            &[],
        ),
        (
            "health",
            shrike_health::HEALTH_ANALYSIS_VERSION,
            SOURCE_EXTENSIONS,
            &[],
        ),
        ("arch", shrike_arch::ARCH_ANALYSIS_VERSION, &[], &[]),
        (
            "flags",
            shrike_flags::FLAGS_ANALYSIS_VERSION,
            SOURCE_EXTENSIONS,
            &[],
        ),
        (
            "style",
            shrike_css::CSS_ANALYSIS_VERSION,
            STYLE_EXTENSIONS,
            STYLE_CONFIG_INCLUDE,
        ),
        (
            "security",
            shrike_security::SECURITY_ANALYSIS_VERSION,
            SOURCE_EXTENSIONS,
            &[],
        ),
    ];

    #[test]
    fn keys_are_stable_option_sensitive_and_distinct_per_analyzer() {
        let options = serde_json::json!({"a": 1});
        let changed = serde_json::json!({"a": 2});
        let mut keys = Vec::new();
        for &(name, version, _, _) in CASES {
            let first = analysis_key(name, version, "blake3:00", &options).expect("key");
            assert_eq!(
                first,
                analysis_key(name, version, "blake3:00", &options).expect("key")
            );
            assert_ne!(
                first,
                analysis_key(name, version, "blake3:00", &changed).expect("key")
            );
            assert!(first.starts_with("blake3:"));
            keys.push(first);
        }
        keys.sort();
        keys.dedup();
        assert_eq!(keys.len(), CASES.len());
    }

    #[test]
    fn cached_analyses_recompute_only_on_a_miss_or_corruption() {
        for &(name, version, _, _) in CASES {
            let directory = tempdir().expect("tempdir");
            let key = analysis_key(name, version, "blake3:00", &()).expect("key");
            let mut calls = 0;
            let first: serde_json::Value = cached(directory.path(), name, &key, || {
                calls += 1;
                Ok(serde_json::json!({"value": 1}))
            })
            .expect("first");
            let second: serde_json::Value = cached(directory.path(), name, &key, || {
                calls += 1;
                Ok(serde_json::json!({"value": 2}))
            })
            .expect("second");
            assert_eq!(calls, 1, "{name}");
            assert_eq!(first, second, "{name}");

            let hex = key.split_once(':').map_or(key.as_str(), |(_, hex)| hex);
            let path = directory
                .path()
                .join("analyses")
                .join(name)
                .join(format!("{hex}.json"));
            fs::write(&path, b"not json").expect("corrupt");
            let third: serde_json::Value = cached(directory.path(), name, &key, || {
                calls += 1;
                Ok(serde_json::json!({"value": 3}))
            })
            .expect("third");
            assert_eq!(calls, 2, "{name}");
            assert_eq!(third, serde_json::json!({"value": 3}), "{name}");
        }
    }

    #[test]
    fn each_spec_loads_only_its_declared_extensions() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        fs::create_dir_all(root.join("src")).expect("create src");
        fs::write(root.join("package.json"), r#"{"name":"optin-app"}"#).expect("manifest");
        fs::write(root.join("src/a.ts"), "export const a = 1;\n").expect("source");
        fs::write(root.join("src/a.css"), ".a { color: red; }\n").expect("stylesheet");
        let root = root.to_string_lossy().into_owned();
        let cache = cache.to_string_lossy().into_owned();

        for &(name, version, extensions, config_include) in CASES {
            let spec = AnalysisSpec::new(name, version)
                .with_sources(extensions)
                .with_config_include(config_include);
            let seen = RefCell::new(Vec::new());
            let mut loaded: Vec<String> = run_cached(
                spec,
                &root,
                EngineConfig::default(),
                Some(cache.clone()),
                &(),
                |source| source.path,
                |_, paths: Vec<String>| {
                    *seen.borrow_mut() = paths.clone();
                    Ok(paths)
                },
            )
            .expect("cached run");
            loaded.sort();
            let mut expected = Vec::new();
            if name != "arch" {
                expected.push("src/a.ts".to_string());
            }
            if name == "style" {
                expected.push("src/a.css".to_string());
            }
            expected.sort();
            assert_eq!(loaded, expected, "{name}");
            assert!(
                seen.borrow()
                    .iter()
                    .all(|path| inputs::has_extension(path, extensions))
            );
        }
    }
}
