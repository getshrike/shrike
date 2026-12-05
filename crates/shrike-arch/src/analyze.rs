use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::types::{
    ArchDiagnostic, ArchOptions, ArchReport, ArchSummary, CycleRecord, PolicyRule, ViolationRecord,
    ZoneRule,
};
use globset::{Glob, GlobMatcher, GlobSet, GlobSetBuilder};
use shrike_core::{
    DEFAULT_REPORT_SCHEMA_VERSION, FastMap, FastSet, fast_map, fast_map_with_capacity, fast_set,
    hash_bytes, module_symbol_key,
};
use shrike_graph::GraphSnapshot;

struct ZoneMatcher {
    name: String,
    include: GlobSet,
    allow: BTreeSet<String>,
    deny: BTreeSet<String>,
}

fn build_matcher(rule: &ZoneRule) -> Option<ZoneMatcher> {
    let mut builder = GlobSetBuilder::new();
    for pattern in &rule.include {
        builder.add(Glob::new(pattern).ok()?);
    }
    Some(ZoneMatcher {
        name: rule.name.clone(),
        include: builder.build().ok()?,
        allow: rule.allow.iter().cloned().collect(),
        deny: rule.deny.iter().cloned().collect(),
    })
}

struct PolicyMatcher {
    name: String,
    include: GlobSet,
    deny_imports: Vec<GlobMatcher>,
}

fn build_policy(rule: &PolicyRule) -> Option<PolicyMatcher> {
    let mut builder = GlobSetBuilder::new();
    for pattern in &rule.include {
        builder.add(Glob::new(pattern).ok()?);
    }
    let mut deny_imports = Vec::new();
    for pattern in &rule.deny_imports {
        deny_imports.push(Glob::new(pattern).ok()?.compile_matcher());
    }
    if deny_imports.is_empty() {
        return None;
    }
    Some(PolicyMatcher {
        name: rule.name.clone(),
        include: builder.build().ok()?,
        deny_imports,
    })
}

impl PolicyMatcher {
    fn matches(&self, specifier: &str) -> bool {
        let bare = specifier.strip_prefix("node:").unwrap_or(specifier);
        self.deny_imports
            .iter()
            .any(|pattern| pattern.is_match(specifier) || pattern.is_match(bare))
    }
}

fn preset_rules(preset: &str) -> Vec<ZoneRule> {
    match preset {
        "layered" => vec![
            ZoneRule::new(
                "ui",
                &["src/ui/**", "src/components/**", "app/**"],
                &["features", "services", "data", "core"],
                &[],
            ),
            ZoneRule::new(
                "features",
                &["src/features/**"],
                &["services", "data", "core"],
                &[],
            ),
            ZoneRule::new(
                "services",
                &["src/services/**", "src/server/**"],
                &["data", "core"],
                &[],
            ),
            ZoneRule::new("data", &["src/data/**", "src/db/**"], &["core"], &[]),
            ZoneRule::new(
                "core",
                &["src/core/**", "src/lib/**", "src/shared/**"],
                &[],
                &[],
            ),
        ],
        "hexagonal" => vec![
            ZoneRule::new(
                "adapters",
                &["src/adapters/**", "src/infra/**"],
                &["application", "domain"],
                &[],
            ),
            ZoneRule::new(
                "application",
                &["src/application/**", "src/usecases/**"],
                &["domain"],
                &[],
            ),
            ZoneRule::new("domain", &["src/domain/**"], &[], &[]),
        ],
        "feature-sliced" => vec![
            ZoneRule::new(
                "app",
                &["src/app/**"],
                &["pages", "widgets", "features", "entities", "shared"],
                &[],
            ),
            ZoneRule::new(
                "pages",
                &["src/pages/**"],
                &["widgets", "features", "entities", "shared"],
                &[],
            ),
            ZoneRule::new(
                "widgets",
                &["src/widgets/**"],
                &["features", "entities", "shared"],
                &[],
            ),
            ZoneRule::new(
                "features",
                &["src/features/**"],
                &["entities", "shared"],
                &[],
            ),
            ZoneRule::new("entities", &["src/entities/**"], &["shared"], &[]),
            ZoneRule::new("shared", &["src/shared/**"], &[], &[]),
        ],
        "deep-modules" => vec![
            ZoneRule::new(
                "public",
                &["src/**/index.ts", "src/index.ts", "src/**/public.ts"],
                &["internal"],
                &[],
            ),
            ZoneRule::new("internal", &["src/**"], &["internal"], &[]),
        ],
        _ => Vec::new(),
    }
}

fn zone_for<'a>(matchers: &'a [ZoneMatcher], file: &str) -> Option<&'a ZoneMatcher> {
    matchers
        .iter()
        .find(|matcher| matcher.include.is_match(file))
}

fn cycle_id(symbols: &BTreeSet<String>) -> String {
    let joined = symbols.iter().cloned().collect::<Vec<_>>().join("\u{0}");
    let hash = hash_bytes(joined.as_bytes());
    let hex = hash.split_once(':').map_or(hash.as_str(), |(_, hex)| hex);
    format!("cyc:{}", &hex[..16])
}

/// Shortest closed walk through `start` inside one cycle. The walk starts and
/// ends at the smallest symbol key so the path is deterministic.
fn shortest_cycle_path(
    cycle_edges: &FastMap<&str, Vec<&str>>,
    symbols: &BTreeSet<String>,
) -> Vec<String> {
    let Some(start) = symbols.iter().next().cloned() else {
        return Vec::new();
    };

    let mut parent: FastMap<&str, &str> = fast_map();
    let mut visited: FastSet<&str> = fast_set();
    let mut queue: VecDeque<&str> = VecDeque::new();
    visited.insert(start.as_str());
    queue.push_back(start.as_str());
    while let Some(node) = queue.pop_front() {
        let Some(targets) = cycle_edges.get(node) else {
            continue;
        };
        for &target in targets {
            if !symbols.contains(target) {
                continue;
            }
            if target == start {
                if node == start {
                    return vec![start.clone(), start];
                }
                let mut middle = vec![node.to_string()];
                let mut cursor = node;
                while let Some(previous) = parent.get(cursor) {
                    if *previous == start {
                        break;
                    }
                    middle.push((*previous).to_string());
                    cursor = previous;
                }
                let mut path = vec![start.clone()];
                path.extend(middle.into_iter().rev());
                path.push(start.clone());
                return path;
            }
            if visited.insert(target) {
                parent.insert(target, node);
                queue.push_back(target);
            }
        }
    }
    vec![start]
}

/// Analyze cycles and boundary violations.
#[must_use]
pub fn analyze(snapshot: &GraphSnapshot, options: &ArchOptions) -> ArchReport {
    let mut diagnostics = Vec::new();
    let mut rules = options.zones.clone();
    if let Some(preset) = &options.preset {
        let preset_rules = preset_rules(preset);
        if preset_rules.is_empty() {
            diagnostics.push(ArchDiagnostic {
                code: "unknown_preset".to_string(),
                message: format!("unknown architecture preset: {preset}"),
                category: shrike_core::DiagnosticCategory::Other,
                actionable: true,
                file: None,
            });
        } else {
            rules.extend(preset_rules);
        }
    }
    let matchers: Vec<ZoneMatcher> = rules.iter().filter_map(build_matcher).collect();

    let mut symbol_files = fast_map_with_capacity(snapshot.symbols.len());
    for symbol in &snapshot.symbols {
        symbol_files
            .entry(symbol.key.as_str())
            .or_insert(symbol.file.as_str());
    }

    let need_self_loops = snapshot.sccs.iter().any(|scc| scc.len() == 1);
    let mut self_loops = fast_set();
    if need_self_loops {
        for edge in &snapshot.edges {
            if edge.source == edge.target {
                self_loops.insert(edge.source.as_str());
            }
        }
    }

    // The graph reports an SCC per symbol layer: a module cycle and a function
    // cycle between the same files are two SCCs. Architecture cycles are file
    // cycles, so merge them by file set instead of reporting the same boundary
    // twice.
    let mut by_files: BTreeMap<Vec<String>, BTreeSet<String>> = BTreeMap::new();
    for scc in &snapshot.sccs {
        // A single-symbol SCC is a cycle only when it has a self-loop.
        if scc.len() < 2
            && !scc
                .first()
                .is_some_and(|key| self_loops.contains(key.as_str()))
        {
            continue;
        }
        let symbols: BTreeSet<String> = scc.iter().cloned().collect();
        let files: Vec<String> = symbols
            .iter()
            .filter_map(|key| symbol_files.get(key.as_str()).copied())
            .map(ToString::to_string)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        by_files.entry(files).or_default().extend(symbols);
    }

    let mut cycles: Vec<CycleRecord> = if by_files.is_empty() {
        Vec::new()
    } else {
        let mut file_packages = fast_map_with_capacity(snapshot.files.len());
        for file in &snapshot.files {
            if let Some(pkg) = file.package.as_deref() {
                file_packages.insert(file.path.as_str(), pkg);
            }
        }
        let mut all_cycle_symbols = fast_set();
        for symbols in by_files.values() {
            for symbol in symbols {
                all_cycle_symbols.insert(symbol.as_str());
            }
        }
        let mut cycle_edges: FastMap<&str, Vec<&str>> = fast_map();
        for edge in &snapshot.edges {
            if all_cycle_symbols.contains(edge.source.as_str())
                && all_cycle_symbols.contains(edge.target.as_str())
            {
                cycle_edges
                    .entry(edge.source.as_str())
                    .or_default()
                    .push(edge.target.as_str());
            }
        }
        for targets in cycle_edges.values_mut() {
            targets.sort_unstable();
            targets.dedup();
        }
        by_files
            .into_iter()
            .map(|(files, symbols)| {
                let packages: Vec<String> = files
                    .iter()
                    .filter_map(|file| file_packages.get(file.as_str()).copied())
                    .map(ToString::to_string)
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect();
                CycleRecord {
                    id: cycle_id(&symbols),
                    size: u32::try_from(symbols.len()).unwrap_or(u32::MAX),
                    files,
                    packages,
                    path: shortest_cycle_path(&cycle_edges, &symbols),
                    symbols: symbols.into_iter().collect(),
                }
            })
            .collect()
    };
    cycles.sort_by(|left, right| {
        right
            .size
            .cmp(&left.size)
            .then_with(|| left.files.first().cmp(&right.files.first()))
            .then_with(|| left.id.cmp(&right.id))
    });

    let mut violations = Vec::new();
    let mut unknown: BTreeMap<String, u32> = BTreeMap::new();
    let mut file_zones: FastMap<&str, Option<&ZoneMatcher>> = fast_map();
    if !matchers.is_empty() {
        for edge in &snapshot.edges {
            let Some(&source_file) = symbol_files.get(edge.source.as_str()) else {
                continue;
            };
            let Some(&target_file) = symbol_files.get(edge.target.as_str()) else {
                continue;
            };
            let source_zone = *file_zones
                .entry(source_file)
                .or_insert_with(|| zone_for(&matchers, source_file));
            let target_zone = *file_zones
                .entry(target_file)
                .or_insert_with(|| zone_for(&matchers, target_file));
            let Some(source_zone) = source_zone else {
                *unknown.entry(source_file.to_string()).or_default() += 1;
                continue;
            };
            let Some(target_zone) = target_zone else {
                *unknown.entry(target_file.to_string()).or_default() += 1;
                continue;
            };
            if source_zone.name == target_zone.name {
                continue;
            }
            let denied = source_zone.deny.contains(&target_zone.name);
            let allowed = source_zone.allow.contains(&target_zone.name);
            if denied || !allowed {
                violations.push(ViolationRecord {
                    source: edge.source.clone(),
                    target: edge.target.clone(),
                    source_file: source_file.to_string(),
                    target_file: target_file.to_string(),
                    source_zone: source_zone.name.clone(),
                    target_zone: target_zone.name.clone(),
                    rule: if denied {
                        format!("{} denies {}", source_zone.name, target_zone.name)
                    } else {
                        format!("{} may not import {}", source_zone.name, target_zone.name)
                    },
                });
            }
        }
    }

    // Policy rules are independent of the zone join: they can forbid a
    // specifier in any file that matches `include`, even when no zone does.
    let policies: Vec<PolicyMatcher> = options.policies.iter().filter_map(build_policy).collect();
    for module in &snapshot.modules {
        for policy in &policies {
            if !policy.include.is_match(&module.file) {
                continue;
            }
            let source_zone = zone_for(&matchers, &module.file)
                .map_or_else(|| "unzoned".to_string(), |zone| zone.name.clone());
            for specifier in &module.specifiers {
                if !policy.matches(specifier) {
                    continue;
                }
                violations.push(ViolationRecord {
                    source: module_symbol_key(&module.file),
                    target: module_symbol_key(specifier),
                    source_file: module.file.clone(),
                    target_file: specifier.clone(),
                    source_zone: source_zone.clone(),
                    target_zone: "external".to_string(),
                    rule: format!("{} forbids import {}", policy.name, specifier),
                });
            }
        }
    }
    violations.sort_by(|left, right| {
        left.source_file
            .cmp(&right.source_file)
            .then_with(|| left.target_file.cmp(&right.target_file))
            .then_with(|| left.rule.cmp(&right.rule))
            .then_with(|| left.source.cmp(&right.source))
    });
    // One file pair is one boundary violation. Several symbol edges between
    // the same files must not inflate the count.
    violations.dedup_by(|left, right| {
        left.source_file == right.source_file
            && left.target_file == right.target_file
            && left.rule == right.rule
    });

    if !matchers.is_empty() {
        for (file, count) in unknown {
            diagnostics.push(ArchDiagnostic {
                code: "unknown_zone".to_string(),
                message: format!("{count} edge(s) from {file} have no matching zone"),
                category: shrike_core::DiagnosticCategory::Other,
                actionable: true,
                file: Some(file),
            });
        }
    }

    ArchReport {
        schema_version: DEFAULT_REPORT_SCHEMA_VERSION.to_string(),
        graph_hash: snapshot.graph_hash.clone(),
        summary: ArchSummary {
            cycles: u32::try_from(cycles.len()).unwrap_or(0),
            violations: u32::try_from(violations.len()).unwrap_or(0),
        },
        cycles,
        violations,
        diagnostics,
    }
}

/// Pre-change check for one file: existing cycles and violations that touch it.
#[must_use]
pub fn guard_file(snapshot: &GraphSnapshot, options: &ArchOptions, file: &str) -> ArchReport {
    let mut report = analyze(snapshot, options);
    report
        .cycles
        .retain(|cycle| cycle.files.iter().any(|value| value == file));
    report
        .violations
        .retain(|violation| violation.source_file == file || violation.target_file == file);
    report.summary.cycles = u32::try_from(report.cycles.len()).unwrap_or(0);
    report.summary.violations = u32::try_from(report.violations.len()).unwrap_or(0);
    report
}
