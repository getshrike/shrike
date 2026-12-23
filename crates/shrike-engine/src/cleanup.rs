//! Projection of engine facts into the unified cleanup candidate model.
//!
//! The projection only emits candidates the graph can prove. It never creates
//! deletion authority: reachability plus the host verifier remain the
//! authority. Other analyses (duplication, coverage, type-aware, flags, CSS)
//! add evidence through their own commands.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use shrike_core::{
    CandidateDetails, CleanupCandidate, CleanupKind, Confidence, DEFAULT_REPORT_SCHEMA_VERSION,
    Evidence, EvidenceGap, FastMap, FastSet, Impact, NO_WITNESS_REASON, Risk, VerificationPlan,
    confidence_from_evidence, evidence_summary, fast_map, fast_map_with_capacity, fast_set,
    fast_set_with_capacity,
};
use shrike_graph::GraphSnapshot;

/// One dependency record the host resolved from package manifests. The engine
/// turns it into a candidate so IDs and confidence stay in one place.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyCandidate {
    /// Repository-relative package.json path.
    pub file: String,
    /// Workspace package name, or the repository root package name.
    pub package: String,
    pub name: String,
    /// `dependencies` or `devDependencies`.
    pub kind: String,
    pub version: String,
}

/// A dependency declared in the wrong manifest section. Moving it is a
/// separate action from removing it: the package stays installed, only the
/// production/development boundary changes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MisplacedDependencyCandidate {
    /// Repository-relative package.json path.
    pub file: String,
    /// Workspace package name, or the repository root package name.
    pub package: String,
    pub name: String,
    /// Current section: `dependencies` or `devDependencies`.
    pub kind: String,
    /// Section the dependency should be declared in.
    pub target_kind: String,
    pub version: String,
    /// Host-side reason, deterministic and source-free.
    pub reason: String,
}

/// One flag branch the host proved removable, or could not prove.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagCandidate {
    /// Source file carrying the guard.
    pub file: String,
    pub name: String,
    /// `on`, `off`, `dynamic`, or an unknown provider state.
    pub state: String,
    pub dynamic: bool,
    /// `then` or `else`: the branch that never executes.
    pub branch: String,
    /// 1-based line of the removable span.
    pub line: u32,
    pub lines: u32,
    /// True only when the host has an exact, verified removal span.
    pub safe: bool,
    pub retirement: Vec<String>,
    pub detail: String,
}

/// One Guard-and-Go finding carried from a base/head delta.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardCandidate {
    pub symbol: String,
    pub file: String,
    pub line: u32,
    pub lines: u32,
    pub head_guard: String,
    pub base_witness: Vec<String>,
}

/// Options for the cleanup projection. Defaults are conservative.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CleanupOptions {
    /// Restrict to these kinds. Empty means every graph-provable kind.
    pub include_kinds: Vec<String>,
    /// Remove these kinds from the projection.
    pub exclude_kinds: Vec<String>,
    /// Minimum confidence for `actionable`. Blocked candidates are always
    /// reported so `explain` can show the gap.
    pub confidence_threshold: Option<String>,
    /// Add a removal assertion to every verification plan.
    pub require_removal_assertion: bool,
    /// Include guard-and-go candidates carried by a delta projection.
    pub guard_and_go: bool,
    /// Include duplicate-code candidates supplied by the clone analysis.
    pub duplicates: bool,
    /// Include test files whose imports are all cleanup candidates or unused
    /// files. Opt-in: deleting a test is a product decision, and a test can
    /// exercise behavior without importing live code.
    pub dead_tests: bool,
    /// Include story files that are not framework entries and whose imports
    /// are all cleanup candidates or unused files.
    pub dead_stories: bool,
    /// Include fixture files that are not framework entries and whose imports
    /// are all cleanup candidates or unused files.
    pub dead_fixtures: bool,
    /// Report route entries the build route manifest does not contain. A route
    /// is an entry, so this is report-only: the candidate is blocked and can
    /// never enter a deletion batch.
    pub routes: bool,
    /// Route strings from a full build evidence export.
    pub built_routes: Vec<String>,
    /// Route and file paths from a full build evidence export.
    pub built_route_files: Vec<String>,
    /// Framework routes whose only static in-repo callers are dead code. The
    /// host computes these from the graph and source AST; the projection keeps
    /// them report-only with a route gap and never deletes them automatically.
    pub orphan_routes: Vec<OrphanRouteCandidate>,
    /// Human-readable route-caller analysis reasons that failed closed.
    pub route_diagnostics: Vec<String>,
    /// Unused dependency records computed by the host from package manifests.
    pub dependencies: Vec<DependencyCandidate>,
    /// Dependencies the host found in the wrong manifest section.
    pub misplaced_dependencies: Vec<MisplacedDependencyCandidate>,
    /// Flag branches found by the host flag analysis.
    pub flags: Vec<FlagCandidate>,
    /// Guard-and-Go findings carried from a base/head delta.
    pub guards: Vec<GuardCandidate>,
    /// Coverage evidence computed by the host and joined by symbol key.
    pub coverage: Vec<CoverageEvidence>,
    /// Type-checker evidence computed by the optional host package.
    pub type_aware: Vec<TypeAwareEvidence>,
    /// Unused string-surface records computed by the host: env declarations,
    /// i18n keys, config keys, and public assets. The projection makes them
    /// report-only; a project-specific verifier transform is still required.
    pub surface: Vec<SurfaceCandidate>,
    /// Human-readable reasons the host could not complete a surface analysis.
    /// They become projection diagnostics so a blocked analysis is visible.
    pub surface_diagnostics: Vec<String>,
}

/// Explicit so the Rust default agrees with `schemas/config.schema.json` and
/// the host's cleanup projection. The derive used to leave `guard_and_go`
/// false while the schema and CLI said true; every current caller sends the
/// field, but an omitted payload option must not silently change the rule.
impl Default for CleanupOptions {
    fn default() -> Self {
        Self {
            include_kinds: Vec::new(),
            exclude_kinds: Vec::new(),
            confidence_threshold: None,
            require_removal_assertion: false,
            guard_and_go: true,
            duplicates: false,
            dead_tests: false,
            dead_stories: false,
            dead_fixtures: false,
            routes: false,
            built_routes: Vec::new(),
            built_route_files: Vec::new(),
            orphan_routes: Vec::new(),
            route_diagnostics: Vec::new(),
            dependencies: Vec::new(),
            misplaced_dependencies: Vec::new(),
            flags: Vec::new(),
            guards: Vec::new(),
            coverage: Vec::new(),
            type_aware: Vec::new(),
            surface: Vec::new(),
            surface_diagnostics: Vec::new(),
        }
    }
}

/// One framework route whose static in-repo callers are all dead.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanRouteCandidate {
    /// Route module file, relative to the repository root.
    pub file: String,
    /// Normalized route URL pattern, for example `/api/views`.
    pub route: String,
    /// Exported HTTP methods for an App Router route handler. Empty when the
    /// framework exposes a default handler or the route is a page.
    pub methods: Vec<String>,
    /// Files whose static references to the route are all dead.
    pub dead_referrers: Vec<String>,
    /// Deterministic human-readable evidence.
    pub detail: String,
}

/// One unused string-surface declaration found by the host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceCandidate {
    /// `unused-env-var`, `unused-i18n-key`, `unused-config-key`, or
    /// `unused-asset`.
    pub kind: String,
    /// Declaration file, relative to the repository root.
    pub file: String,
    /// Env name, translation key, config key, or asset path.
    pub key: String,
    /// 1-based declaration line.
    pub line: u32,
    pub lines: u32,
    /// What the host searched and what it found.
    pub detail: String,
}

/// One symbol's coverage status. The host owns file parsing; the engine owns
/// how evidence changes confidence.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageEvidence {
    pub symbol: String,
    /// `covered`, `uncovered`, `partial`, or `unknown`.
    pub status: String,
}

/// One symbol's type-aware confirmation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeAwareEvidence {
    pub symbol: String,
    /// `confirmed-dead`, `confirmed-live`, or `unknown`.
    pub status: String,
    pub reason: String,
}

/// A deterministic cleanup projection.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupProjection {
    pub schema_version: String,
    pub graph_hash: String,
    pub candidates: Vec<CleanupCandidate>,
    pub summary: CleanupSummary,
    pub evidence_summary: Vec<shrike_core::EvidenceKindCount>,
    pub diagnostics: Vec<shrike_core::Diagnostic>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupSummary {
    pub candidates: u32,
    pub actionable: u32,
    pub blocked: u32,
    pub lines: u32,
    pub context_tokens: u64,
    pub by_kind: BTreeMap<String, u32>,
    pub by_confidence: BTreeMap<String, u32>,
    pub by_action: BTreeMap<String, u32>,
}

fn verification(removal_assertion: bool) -> VerificationPlan {
    VerificationPlan {
        checks: vec!["typecheck".into(), "lint".into(), "test".into()],
        tests: Vec::new(),
        removal_assertion,
        require_evidence: vec!["reachability".into()],
        bisect: true,
    }
}

fn is_story_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains(".stories.") || lower.contains(".story.")
}

fn is_fixture_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains("__fixtures__/")
        || lower.contains("/fixtures/")
        || lower.starts_with("fixtures/")
        || lower.contains("/testdata/")
        || lower.starts_with("testdata/")
}

fn dead_file_kind(path: &str, options: &CleanupOptions) -> Option<(CleanupKind, &'static str)> {
    if options.dead_tests && crate::inputs::is_test_file(path) {
        Some((CleanupKind::DeadTest, "remove-test"))
    } else if options.dead_stories && is_story_path(path) {
        Some((CleanupKind::UnusedStory, "remove-story"))
    } else if options.dead_fixtures && is_fixture_path(path) {
        Some((CleanupKind::UnusedFixture, "remove-fixture"))
    } else {
        None
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum TestsCacheKey {
    File(u32),
    Scc(usize),
}

/// Precomputed lookup tables over a [`GraphSnapshot`] so projecting N
/// candidates takes `O(V + E + N)` instead of scanning symbols, files, edges,
/// unknowns, and reverse importers on every candidate.
struct CleanupIndex<'a> {
    snapshot: &'a GraphSnapshot,
    files: FastMap<&'a str, &'a shrike_graph::FileRecord>,
    symbols: FastMap<&'a str, &'a shrike_graph::SymbolRecord>,
    file_paths: Vec<&'a str>,
    file_ids: FastMap<&'a str, u32>,
    in_snapshot_files: Vec<bool>,
    file_is_test: Vec<bool>,
    file_importers: Vec<Vec<u32>>,
    incoming_counts: FastMap<&'a str, usize>,
    scc_of_symbol: FastMap<&'a str, usize>,
    scc_file_ids: Vec<Vec<u32>>,
    unknown_files: FastSet<&'a str>,
    unknowns_by_file: FastMap<&'a str, Vec<usize>>,
    unknowns_by_package: FastMap<&'a str, Vec<usize>>,
    dead_files: FastSet<&'a str>,
    dead_symbols: FastSet<&'a str>,
    visited_stamp: Vec<u32>,
    stamp: u32,
    queue: Vec<u32>,
    matched_tests: Vec<&'a str>,
    tests_cache: FastMap<TestsCacheKey, Vec<String>>,
    base_plan: VerificationPlan,
    base_plan_assert: VerificationPlan,
}

impl<'a> CleanupIndex<'a> {
    fn new(snapshot: &'a GraphSnapshot) -> Self {
        let mut files = fast_map_with_capacity(snapshot.files.len());
        let mut file_paths = Vec::with_capacity(snapshot.files.len());
        let mut file_ids = fast_map_with_capacity(snapshot.files.len());
        let mut in_snapshot_files = Vec::with_capacity(snapshot.files.len());
        let mut file_is_test = Vec::with_capacity(snapshot.files.len());

        let ensure_file = |file_ids: &mut FastMap<&'a str, u32>,
                           file_paths: &mut Vec<&'a str>,
                           in_snapshot_files: &mut Vec<bool>,
                           file_is_test: &mut Vec<bool>,
                           path: &'a str,
                           in_snapshot: bool|
         -> u32 {
            if let Some(&id) = file_ids.get(path) {
                if in_snapshot {
                    in_snapshot_files[id as usize] = true;
                }
                return id;
            }
            let id = file_paths.len() as u32;
            file_ids.insert(path, id);
            file_paths.push(path);
            in_snapshot_files.push(in_snapshot);
            file_is_test.push(crate::inputs::is_test_file(path));
            id
        };

        for file in &snapshot.files {
            files.insert(file.path.as_str(), file);
            ensure_file(
                &mut file_ids,
                &mut file_paths,
                &mut in_snapshot_files,
                &mut file_is_test,
                file.path.as_str(),
                true,
            );
        }

        let mut symbols = fast_map_with_capacity(snapshot.symbols.len());
        let mut symbol_file_id = fast_map_with_capacity(snapshot.symbols.len());
        for symbol in &snapshot.symbols {
            symbols.insert(symbol.key.as_str(), symbol);
            let fid = ensure_file(
                &mut file_ids,
                &mut file_paths,
                &mut in_snapshot_files,
                &mut file_is_test,
                symbol.file.as_str(),
                false,
            );
            symbol_file_id.insert(symbol.key.as_str(), fid);
        }

        let mut incoming_counts = fast_map_with_capacity(snapshot.symbols.len());
        let mut file_importers = vec![Vec::new(); file_paths.len()];
        for edge in &snapshot.edges {
            *incoming_counts.entry(edge.target.as_str()).or_default() += 1;
            if let (Some(&src), Some(&dst)) = (
                symbol_file_id.get(edge.source.as_str()),
                symbol_file_id.get(edge.target.as_str()),
            ) && src != dst
            {
                file_importers[dst as usize].push(src);
            }
        }
        for importers in &mut file_importers {
            if importers.len() > 1 {
                importers.sort_unstable();
                importers.dedup();
            }
        }

        let mut scc_of_symbol = fast_map();
        let mut scc_file_ids = Vec::with_capacity(snapshot.sccs.len());
        for (idx, scc) in snapshot.sccs.iter().enumerate() {
            let mut fids = Vec::with_capacity(scc.len());
            for key in scc {
                scc_of_symbol.entry(key.as_str()).or_insert(idx);
                if let Some(&fid) = symbol_file_id.get(key.as_str()) {
                    fids.push(fid);
                }
            }
            if fids.len() > 1 {
                fids.sort_unstable();
                fids.dedup();
            }
            scc_file_ids.push(fids);
        }

        let mut unknown_files = fast_set();
        let mut unknowns_by_file: FastMap<&'a str, Vec<usize>> = fast_map();
        let mut unknowns_by_package: FastMap<&'a str, Vec<usize>> = fast_map();
        for (idx, unknown) in snapshot.unknowns.iter().enumerate() {
            unknown_files.insert(unknown.file.as_str());
            unknowns_by_file
                .entry(unknown.file.as_str())
                .or_default()
                .push(idx);
            if let Some(pkg) = unknown.package.as_deref() {
                unknowns_by_package.entry(pkg).or_default().push(idx);
            }
        }

        let mut dead_files = fast_set_with_capacity(snapshot.unused_files.len());
        for path in &snapshot.unused_files {
            dead_files.insert(path.as_str());
        }
        let mut dead_symbols = fast_set_with_capacity(snapshot.candidates.len());
        for key in &snapshot.candidates {
            dead_symbols.insert(key.as_str());
        }

        let visited_stamp = vec![0; file_paths.len()];

        Self {
            snapshot,
            files,
            symbols,
            file_paths,
            file_ids,
            in_snapshot_files,
            file_is_test,
            file_importers,
            incoming_counts,
            scc_of_symbol,
            scc_file_ids,
            unknown_files,
            unknowns_by_file,
            unknowns_by_package,
            dead_files,
            dead_symbols,
            visited_stamp,
            stamp: 0,
            queue: Vec::new(),
            matched_tests: Vec::new(),
            tests_cache: fast_map(),
            base_plan: verification(false),
            base_plan_assert: verification(true),
        }
    }

    #[inline]
    fn symbol_package(&self, file: &str) -> Option<&'a str> {
        self.files
            .get(file)
            .and_then(|record| record.package.as_deref())
    }

    #[inline]
    fn incoming_count(&self, key: &str) -> usize {
        self.incoming_counts.get(key).copied().unwrap_or(0)
    }

    fn gap_for_unknowns(&self, file: &str, package: Option<&str>) -> Vec<EvidenceGap> {
        if self.snapshot.unknowns.is_empty() {
            return Vec::new();
        }
        let by_file = self
            .unknowns_by_file
            .get(file)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let by_pkg = package
            .and_then(|pkg| self.unknowns_by_package.get(pkg))
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if by_file.is_empty() && by_pkg.is_empty() {
            return Vec::new();
        }
        let mut gaps = Vec::with_capacity(by_file.len() + by_pkg.len());
        let mut i = 0;
        let mut j = 0;
        while i < by_file.len() || j < by_pkg.len() {
            let idx = match (by_file.get(i), by_pkg.get(j)) {
                (Some(&a), Some(&b)) if a < b => {
                    i += 1;
                    a
                }
                (Some(&a), Some(&b)) if b < a => {
                    j += 1;
                    b
                }
                (Some(&a), Some(_)) => {
                    i += 1;
                    j += 1;
                    a
                }
                (Some(&a), None) => {
                    i += 1;
                    a
                }
                (None, Some(&b)) => {
                    j += 1;
                    b
                }
                (None, None) => break,
            };
            let unknown = &self.snapshot.unknowns[idx];
            // A global access keeps every script of its package, so a candidate
            // elsewhere is an ES module that the access cannot reach.
            if unknown.reason == shrike_core::GLOBAL_ACCESS_REASON && unknown.file != file {
                continue;
            }
            gaps.push(EvidenceGap::new(
                "dynamic-import",
                format!(
                    "{} in {} makes an edge from this scope unknown",
                    unknown.reason, unknown.file
                ),
                "replace the dynamic access with a static import or add a suppression with a reason",
            ));
        }
        gaps
    }

    fn select_tests(&mut self, subject: &str) -> Vec<String> {
        let key = if let Some(symbol) = self.symbols.get(subject) {
            if let Some(&scc_idx) = self.scc_of_symbol.get(subject) {
                TestsCacheKey::Scc(scc_idx)
            } else if let Some(&fid) = self.file_ids.get(symbol.file.as_str()) {
                TestsCacheKey::File(fid)
            } else {
                return Vec::new();
            }
        } else if let Some(&fid) = self.file_ids.get(subject)
            && self.in_snapshot_files[fid as usize]
        {
            TestsCacheKey::File(fid)
        } else {
            return Vec::new();
        };

        if let Some(cached) = self.tests_cache.get(&key) {
            return cached.clone();
        }

        let single_buf;
        let targets: &[u32] = match key {
            TestsCacheKey::File(fid) => {
                single_buf = [fid];
                &single_buf
            }
            TestsCacheKey::Scc(scc_idx) => &self.scc_file_ids[scc_idx],
        };

        if targets.iter().all(|&fid| {
            self.file_importers[fid as usize].is_empty() && !self.file_is_test[fid as usize]
        }) {
            return Vec::new();
        }

        self.stamp = self.stamp.wrapping_add(1);
        if self.stamp == 0 {
            self.visited_stamp.fill(0);
            self.stamp = 1;
        }
        let stamp = self.stamp;
        self.queue.clear();
        self.matched_tests.clear();

        for &fid in targets {
            let idx = fid as usize;
            if self.visited_stamp[idx] != stamp {
                self.visited_stamp[idx] = stamp;
                if self.file_is_test[idx] {
                    self.matched_tests.push(self.file_paths[idx]);
                }
                self.queue.push(fid);
            }
        }
        while let Some(fid) = self.queue.pop() {
            for &parent in &self.file_importers[fid as usize] {
                let idx = parent as usize;
                if self.visited_stamp[idx] != stamp {
                    self.visited_stamp[idx] = stamp;
                    if self.file_is_test[idx] {
                        self.matched_tests.push(self.file_paths[idx]);
                    }
                    self.queue.push(parent);
                }
            }
        }
        self.matched_tests.sort_unstable();
        let result: Vec<String> = self
            .matched_tests
            .iter()
            .map(|path| (*path).to_string())
            .collect();
        self.tests_cache.insert(key, result.clone());
        result
    }

    fn verification_for(&mut self, subject: &str, removal_assertion: bool) -> VerificationPlan {
        let mut plan = if removal_assertion {
            self.base_plan_assert.clone()
        } else {
            self.base_plan.clone()
        };
        plan.tests = self.select_tests(subject);
        plan
    }
}

fn live_reachable<'a>(
    starts: impl Iterator<Item = &'a str>,
    adjacency: &FastMap<&'a str, Vec<&'a str>>,
    live: &FastSet<&'a str>,
) -> FastSet<&'a str> {
    let mut seen = shrike_core::fast_set();
    let mut queue: Vec<&'a str> = Vec::new();
    for start in starts {
        if live.contains(start) && seen.insert(start) {
            queue.push(start);
        }
    }
    while let Some(key) = queue.pop() {
        if let Some(targets) = adjacency.get(key) {
            for &target in targets {
                if live.contains(target) && seen.insert(target) {
                    queue.push(target);
                }
            }
        }
    }
    seen
}

/// A test, story, or fixture whose every import is either a cleanup candidate,
/// an unused file, or code that is live only because a test imports it. The
/// file is an entry (tests usually are), so this is cascade evidence, not a
/// reachability proof: the candidate stays `Probable` and the verifier still
/// runs the remaining checks.
fn project_dead_files(
    index: &mut CleanupIndex<'_>,
    options: &CleanupOptions,
    candidates: &mut Vec<CleanupCandidate>,
) {
    if !options.dead_tests && !options.dead_stories && !options.dead_fixtures {
        return;
    }
    let snapshot = index.snapshot;
    let mut framework_entry_files = fast_set();
    for entry in &snapshot.entries {
        if let Some(symbol) = index.symbols.get(entry.symbol.as_str()) {
            framework_entry_files.insert(symbol.file.as_str());
        }
    }

    // Tests first: a fixture or story imported only by a dead test can follow
    // it. Then stories, then fixtures. Sorting keeps the output deterministic.
    let rank = |kind: CleanupKind| match kind {
        CleanupKind::DeadTest => 0,
        CleanupKind::UnusedStory => 1,
        _ => 2,
    };
    let mut targets: Vec<(&shrike_graph::FileRecord, CleanupKind, &'static str)> = snapshot
        .files
        .iter()
        .filter_map(|file| {
            let (kind, action) = dead_file_kind(&file.path, options)?;
            if !kind_allowed(kind, options) {
                return None;
            }
            if index.dead_files.contains(file.path.as_str()) {
                // The unused-file candidate already covers the whole file.
                return None;
            }
            if kind != CleanupKind::DeadTest && framework_entry_files.contains(file.path.as_str()) {
                return None;
            }
            Some((file, kind, action))
        })
        .collect();
    if targets.is_empty() {
        return;
    }
    targets.sort_by(|left, right| {
        rank(left.1)
            .cmp(&rank(right.1))
            .then_with(|| left.0.path.cmp(&right.0.path))
    });

    let mut target_paths = fast_set_with_capacity(targets.len());
    for (file, _, _) in &targets {
        target_paths.insert(file.path.as_str());
    }

    let mut live = fast_set_with_capacity(snapshot.live.len());
    for key in &snapshot.live {
        live.insert(key.as_str());
    }
    let mut adjacency: FastMap<&str, Vec<&str>> = fast_map();
    let mut incoming_by_target: FastMap<&str, Vec<&shrike_graph::EdgeRecord>> = fast_map();
    let mut outgoing_by_target: FastMap<&str, Vec<&shrike_graph::EdgeRecord>> = fast_map();
    let mut unknown_source_importer = fast_set();
    for edge in &snapshot.edges {
        adjacency
            .entry(edge.source.as_str())
            .or_default()
            .push(edge.target.as_str());
        let src_file = index
            .symbols
            .get(edge.source.as_str())
            .map(|s| s.file.as_str());
        let dst_file = index
            .symbols
            .get(edge.target.as_str())
            .map(|s| s.file.as_str());
        if let Some(dst) = dst_file
            && target_paths.contains(dst)
        {
            if src_file.is_none() {
                unknown_source_importer.insert(dst);
            } else {
                incoming_by_target.entry(dst).or_default().push(edge);
            }
        }
        if let Some(src) = src_file
            && target_paths.contains(src)
        {
            outgoing_by_target.entry(src).or_default().push(edge);
        }
    }

    let entry_file = |entry: &shrike_graph::EntryRecord| {
        index
            .symbols
            .get(entry.symbol.as_str())
            .map_or("", |s| s.file.as_str())
    };
    let is_test_entry = |entry: &shrike_graph::EntryRecord| {
        entry.framework == "tests" || crate::inputs::is_test_file(entry_file(entry))
    };
    let production_entries: Vec<&str> = snapshot
        .entries
        .iter()
        .filter(|entry| !is_test_entry(entry))
        .map(|entry| entry.symbol.as_str())
        .collect();
    let entry_reachable = live_reachable(
        snapshot.entries.iter().map(|entry| entry.symbol.as_str()),
        &adjacency,
        &live,
    );
    let mut production_live = live_reachable(production_entries.into_iter(), &adjacency, &live);
    // Symbols live without any entry (public API, config, dynamic roots) are
    // production roots. Only code reachable exclusively from test entries is
    // test-only.
    for &key in &live {
        if !entry_reachable.contains(key) {
            production_live.insert(key);
        }
    }

    let mut whole_files: FastSet<&str> = index.dead_files.clone();
    for (file, kind, action) in targets {
        if kind != CleanupKind::DeadTest {
            if unknown_source_importer.contains(file.path.as_str()) {
                continue;
            }
            // A fixture or story whose consumer is still live must stay. A
            // consumer that is itself a dead file or a dead symbol is part of
            // the cascade.
            let used_by_live = incoming_by_target
                .get(file.path.as_str())
                .is_some_and(|edges| {
                    edges.iter().any(|edge| {
                        let source_file = index
                            .symbols
                            .get(edge.source.as_str())
                            .map(|s| s.file.as_str())
                            .unwrap_or("");
                        source_file != file.path
                            && !whole_files.contains(source_file)
                            && !index.dead_symbols.contains(edge.source.as_str())
                    })
                });
            if used_by_live {
                continue;
            }
        }
        let mut imports = 0_usize;
        let mut all_dead = true;
        if let Some(edges) = outgoing_by_target.get(file.path.as_str()) {
            for edge in edges {
                if edge.source == edge.target {
                    continue;
                }
                imports += 1;
                let target_file = index
                    .symbols
                    .get(edge.target.as_str())
                    .map(|s| s.file.as_str());
                let target_dead = target_file.is_some_and(|target_file| {
                    index.dead_symbols.contains(edge.target.as_str())
                        || index.dead_files.contains(target_file)
                }) || edge
                    .target
                    .strip_suffix("#__module__")
                    .is_some_and(|target_file| index.dead_files.contains(target_file));
                let target_test_only = live.contains(edge.target.as_str())
                    && !production_live.contains(edge.target.as_str());
                if !target_dead && !target_test_only {
                    all_dead = false;
                    break;
                }
            }
        }
        if imports == 0 || !all_dead {
            continue;
        }
        let gaps = index.gap_for_unknowns(&file.path, file.package.as_deref());
        let evidence = vec![
            Evidence::supporting(
                "cascade",
                "engine",
                "complete",
                format!(
                    "all {imports} import edge(s) target a cleanup candidate or an unused file"
                ),
            ),
            Evidence::supporting(
                "entry",
                "engine",
                "complete",
                if kind == CleanupKind::DeadTest {
                    "the test is an entry, but every import it protects is already dead".to_string()
                } else {
                    "the file is not a framework entry".to_string()
                },
            ),
        ];
        let impact = Impact {
            symbols: 1,
            files: 1,
            ..Impact::from_lines(file.lines)
        };
        let mut candidate = CleanupCandidate::new(
            kind,
            file.path.clone(),
            action,
            evidence,
            gaps,
            CandidateDetails {
                impact,
                risk: risk(file.public_api, false),
                verification: index.verification_for(&file.path, options.require_removal_assertion),
            },
        );
        // No reachability proof: the cascade can only support a probable
        // deletion, even when every import is dead.
        if candidate.confidence != Confidence::Blocked {
            candidate.confidence = Confidence::Probable;
            whole_files.insert(file.path.as_str());
        }
        candidates.push(candidate);
    }
}

/// Report route entries that a full build route manifest does not contain.
///
/// A route is an entry, so its presence in the source graph never proves it is
/// dead. Only the build can say whether the route shipped. Even then removal is
/// a product decision: the candidate carries a blocking `route` gap and can
/// never enter a deletion batch.
fn project_routes(
    index: &mut CleanupIndex<'_>,
    options: &CleanupOptions,
    candidates: &mut Vec<CleanupCandidate>,
) {
    if !options.routes {
        return;
    }
    if options.built_routes.is_empty() && options.built_route_files.is_empty() {
        // Fail closed: without a build manifest every route would look
        // unreferenced.
        return;
    }
    let snapshot = index.snapshot;
    let mut built_routes = fast_set_with_capacity(options.built_routes.len());
    for route in &options.built_routes {
        built_routes.insert(route.as_str());
    }
    let mut built_files = fast_set_with_capacity(options.built_route_files.len());
    for file in &options.built_route_files {
        built_files.insert(file.as_str());
    }
    let mut seen = fast_set();
    for entry in &snapshot.entries {
        let Some(route) = entry.route.as_deref() else {
            continue;
        };
        let Some(&symbol) = index.symbols.get(entry.symbol.as_str()) else {
            continue;
        };
        if built_routes.contains(route) || built_files.contains(symbol.file.as_str()) {
            continue;
        }
        if !seen.insert(symbol.file.as_str()) {
            continue;
        }
        let Some(&file) = index.files.get(symbol.file.as_str()) else {
            continue;
        };
        let gaps = vec![
            EvidenceGap::new(
                "route",
                "a route is a public URL surface, so removal is a product decision",
                "confirm the route is retired, remove it with a reviewed change, and diff the route manifest",
            ),
            EvidenceGap::new(
                "route-build-diff",
                "the build must be repeated after removal to prove the route manifest changed",
                "build before and after removal and keep both route manifests in the receipt",
            ),
        ];
        let evidence = vec![
            Evidence::supporting(
                "build",
                "build",
                "complete",
                format!("the full build route manifest does not contain {route}"),
            ),
            Evidence::supporting(
                "entry",
                "engine",
                "complete",
                "the route module is a framework entry; only the build can establish that it shipped",
            ),
        ];
        let impact = Impact {
            symbols: 1,
            files: 1,
            routes: 1,
            ..Impact::from_lines(file.lines)
        };
        let verification = index.verification_for(&file.path, options.require_removal_assertion);
        candidates.push(CleanupCandidate::new(
            CleanupKind::UnusedRoute,
            file.path.clone(),
            "remove-route",
            evidence,
            gaps,
            CandidateDetails {
                impact,
                risk: risk(file.public_api, false),
                verification,
            },
        ));
    }
}

/// Report framework routes whose explicit in-repo callers are all dead.
///
/// A route can be called by external clients that never appear in the graph,
/// so this projection is report-only even when every static caller is dead:
/// the candidate carries a blocking `route` gap and an `external-caller` gap.
fn project_orphan_routes(
    index: &mut CleanupIndex<'_>,
    options: &CleanupOptions,
    candidates: &mut Vec<CleanupCandidate>,
) {
    if !options.routes {
        return;
    }
    for orphan in &options.orphan_routes {
        let Some(&file) = index.files.get(orphan.file.as_str()) else {
            continue;
        };
        if candidates.iter().any(|candidate| {
            candidate.kind == CleanupKind::UnusedRoute && candidate.subject == orphan.file
        }) {
            continue;
        }
        let methods = if orphan.methods.is_empty() {
            String::new()
        } else {
            format!(" ({})", orphan.methods.join(", "))
        };
        let referrers = if orphan.dead_referrers.is_empty() {
            "dead code".to_string()
        } else {
            orphan.dead_referrers.join(", ")
        };
        let gaps = vec![
            EvidenceGap::new(
                "route",
                "a route is a public URL surface, so removal is a product decision",
                "confirm the route is retired, remove it with a reviewed change, and diff the route manifest",
            ),
            EvidenceGap::new(
                "external-caller",
                "external clients or webhooks may call the route without an in-repo reference",
                "confirm no runtime caller depends on the route before retiring it",
            ),
        ];
        let evidence = vec![
            Evidence::supporting(
                "route-references",
                "host",
                "complete",
                format!(
                    "the route {}{} has only dead static callers: {}; {}",
                    orphan.route, methods, referrers, orphan.detail
                ),
            ),
            Evidence::supporting(
                "entry",
                "engine",
                "complete",
                "the route module is a framework entry; liveness alone cannot prove it is unreachable",
            ),
            Evidence::supporting(
                "reference-search",
                "host",
                "partial",
                "static URL references were searched; dynamic references fail closed",
            ),
        ];
        let impact = Impact {
            symbols: 1,
            files: 1,
            routes: 1,
            ..Impact::from_lines(file.lines.max(1))
        };
        let verification = index.verification_for(&file.path, options.require_removal_assertion);
        candidates.push(CleanupCandidate::new(
            CleanupKind::UnusedRoute,
            orphan.file.clone(),
            "remove-route",
            evidence,
            gaps,
            CandidateDetails {
                impact,
                risk: risk(file.public_api, false),
                verification,
            },
        ));
    }
}

/// Project host-side string-surface records.
///
/// The reference search can prove that no analyzed file reads a key, but it
/// cannot prove that an external consumer (CI, a deployment template, a CMS)
/// does not. A surface candidate is therefore report-only until a
/// project-specific verifier transform and schema are configured: the `policy`
/// gap blocks deletion, and the host removes candidates entirely when a
/// dynamic access makes the search incomplete.
fn project_surface(
    index: &mut CleanupIndex<'_>,
    options: &CleanupOptions,
    candidates: &mut Vec<CleanupCandidate>,
) {
    for surface in &options.surface {
        let kind = match surface.kind.as_str() {
            "unused-env-var" => CleanupKind::UnusedEnvVar,
            "unused-i18n-key" => CleanupKind::UnusedI18nKey,
            "unused-config-key" => CleanupKind::UnusedConfigKey,
            "unused-asset" => CleanupKind::UnusedAsset,
            _ => continue,
        };
        if !kind_allowed(kind, options) {
            continue;
        }
        let subject = if kind == CleanupKind::UnusedAsset {
            surface.file.clone()
        } else {
            format!("{}#{}", surface.file, surface.key)
        };
        let evidence = vec![
            Evidence::supporting(
                "reference-search",
                "surface",
                "partial",
                surface.detail.clone(),
            ),
            Evidence::supporting(
                "declaration",
                "surface",
                "complete",
                format!("declared at {}:{}", surface.file, surface.line),
            ),
        ];
        let gaps = vec![EvidenceGap::new(
            "policy",
            "a string-surface key can be read outside the analyzed source",
            "configure a project-specific surface schema and verifier transform before deletion",
        )];
        let impact = Impact {
            symbols: 1,
            files: 1,
            ..Impact::from_lines(surface.lines.max(1))
        };
        let verification = index.verification_for(&surface.file, options.require_removal_assertion);
        candidates.push(CleanupCandidate::new(
            kind,
            subject,
            kind.default_action(),
            evidence,
            gaps,
            CandidateDetails {
                impact,
                risk: risk(false, false),
                verification,
            },
        ));
    }
}

fn risk(public_api: bool, dynamic: bool) -> Risk {
    Risk {
        public_api,
        runtime_hot: false,
        test_coverage: "unknown".into(),
        churn: None,
        dynamic,
    }
}

fn kind_allowed(kind: CleanupKind, options: &CleanupOptions) -> bool {
    let name = kind.as_str();
    if !options.include_kinds.is_empty() && !options.include_kinds.iter().any(|value| value == name)
    {
        return false;
    }
    !options.exclude_kinds.iter().any(|value| value == name)
}

/// Project a snapshot into cleanup candidates.
#[must_use]
pub fn project(snapshot: &GraphSnapshot, options: &CleanupOptions) -> CleanupProjection {
    let mut index = CleanupIndex::new(snapshot);
    project_with_index(&mut index, options)
}

fn project_with_index(index: &mut CleanupIndex<'_>, options: &CleanupOptions) -> CleanupProjection {
    let snapshot = index.snapshot;
    let mut candidates = Vec::new();
    if kind_allowed(CleanupKind::UnusedExport, options) {
        for key in &snapshot.candidates {
            let Some(&symbol) = index.symbols.get(key.as_str()) else {
                continue;
            };
            if symbol.kind == "re-export" {
                // A dead alias is a real candidate: the patch removes the
                // specifier while keeping live siblings.
            }
            let gaps = index.gap_for_unknowns(&symbol.file, index.symbol_package(&symbol.file));
            let evidence = vec![
                Evidence::supporting("reachability", "engine", "complete", NO_WITNESS_REASON),
                Evidence::supporting(
                    "graph",
                    "engine",
                    "complete",
                    format!("{} incoming edge(s)", index.incoming_count(key)),
                ),
            ];
            let impact = Impact {
                symbols: 1,
                files: 1,
                ..Impact::from_lines(symbol.lines)
            };
            let verification = index.verification_for(key, options.require_removal_assertion);
            candidates.push(CleanupCandidate::new(
                CleanupKind::UnusedExport,
                key.clone(),
                "delete-symbol",
                evidence,
                gaps,
                CandidateDetails {
                    impact,
                    risk: risk(
                        symbol.public_api,
                        index.unknown_files.contains(symbol.file.as_str()),
                    ),
                    verification,
                },
            ));
        }
    }

    if kind_allowed(CleanupKind::UnusedFile, options) {
        for path in &snapshot.unused_files {
            let Some(&file) = index.files.get(path.as_str()) else {
                continue;
            };
            let gaps = index.gap_for_unknowns(path, file.package.as_deref());
            let evidence = vec![
                Evidence::supporting(
                    "reachability",
                    "engine",
                    "complete",
                    "no entry and no incoming edge from another file",
                ),
                Evidence::supporting(
                    "file-analysis",
                    "engine",
                    "complete",
                    format!("{} lines, parse status {:?}", file.lines, file.parse_status),
                ),
            ];
            let impact = Impact {
                symbols: 1,
                files: 1,
                ..Impact::from_lines(file.lines)
            };
            let verification = index.verification_for(path, options.require_removal_assertion);
            candidates.push(CleanupCandidate::new(
                CleanupKind::UnusedFile,
                path.clone(),
                "delete-file",
                evidence,
                gaps,
                CandidateDetails {
                    impact,
                    risk: risk(file.public_api, index.unknown_files.contains(path.as_str())),
                    verification,
                },
            ));
        }
    }

    if kind_allowed(CleanupKind::DeadTest, options)
        || kind_allowed(CleanupKind::UnusedStory, options)
        || kind_allowed(CleanupKind::UnusedFixture, options)
    {
        project_dead_files(index, options, &mut candidates);
    }
    if kind_allowed(CleanupKind::UnusedRoute, options) {
        project_routes(index, options, &mut candidates);
        project_orphan_routes(index, options, &mut candidates);
    }
    // A whole-file candidate subsumes the exports and members in that file.
    // Keep them only when the whole-file candidate is blocked, so a symbol
    // that is independently removable is not hidden by an unsafe file delete.
    let whole_files: FastSet<String> = candidates
        .iter()
        .filter(|candidate| {
            candidate.confidence != Confidence::Blocked
                && matches!(
                    candidate.kind,
                    CleanupKind::DeadTest | CleanupKind::UnusedStory | CleanupKind::UnusedFixture
                )
        })
        .map(|candidate| candidate.subject.clone())
        .collect();
    if !whole_files.is_empty() {
        candidates.retain(|candidate| {
            if whole_files.contains(&candidate.subject) {
                return true;
            }
            let file = candidate
                .subject
                .split('#')
                .next()
                .unwrap_or(candidate.subject.as_str());
            !whole_files.contains(file)
        });
    }

    if kind_allowed(CleanupKind::UnusedMember, options) {
        for diagnostic in &snapshot.diagnostics {
            let Some(kind) = member_kind(&diagnostic.code) else {
                continue;
            };
            // Public class members and other advisory findings stay diagnostics.
            // Only a finding with an exact removal span is safe to promote.
            if diagnostic.removal_span.is_none() {
                continue;
            }
            let Some(file) = diagnostic.file.as_deref() else {
                continue;
            };
            let member = member_name(&diagnostic.message).unwrap_or_else(|| {
                diagnostic.span.map_or_else(
                    || format!("{file}#member"),
                    |span| format!("{file}#{}", span.line),
                )
            });
            let subject = format!("{file}#{member}");
            // Member diagnostics are advisory by design. Type-aware
            // confirmation is not part of the base path, so a material gap is
            // recorded and the candidate stays below Proven.
            let gaps = vec![EvidenceGap::new(
                "type-aware-unavailable",
                "interface, override, and declaration-merging contracts were not checked",
                "run `shrike report --with type-aware` with the optional package installed",
            )];
            let evidence = vec![
                Evidence::supporting(
                    "reachability",
                    "engine",
                    "complete",
                    "containing symbol is live and no project reference reads the member",
                ),
                Evidence::supporting(kind, "engine", "complete", diagnostic.message.clone()),
            ];
            let impact = Impact {
                lines: 1,
                bytes: 0,
                symbols: 1,
                files: 1,
                dependencies: 0,
                context_tokens: 12,
                bundle_bytes: None,
                routes: 0,
            };
            let verification = index.verification_for(&subject, options.require_removal_assertion);
            candidates.push(CleanupCandidate::new(
                CleanupKind::UnusedMember,
                subject,
                "remove-member",
                evidence,
                gaps,
                CandidateDetails {
                    impact,
                    risk: risk(false, index.unknown_files.contains(file)),
                    verification,
                },
            ));
        }
    }

    if kind_allowed(CleanupKind::UnusedDependency, options) {
        for dependency in &options.dependencies {
            let subject = format!(
                "{}#{}@{}",
                dependency.file, dependency.name, dependency.version
            );
            let evidence = vec![
                Evidence::supporting(
                    "dependency-usage",
                    "host",
                    "complete",
                    format!(
                        "{} declares {} in {}; no analyzed module, script, config, or binary references it",
                        dependency.package, dependency.name, dependency.kind
                    ),
                ),
                Evidence::supporting(
                    "lockfile",
                    "host",
                    "partial",
                    "the package manager must regenerate the lockfile after removal",
                ),
            ];
            let gaps = vec![EvidenceGap::new(
                "lockfile-regeneration",
                "the lockfile is generated by the package manager, never hand-edited",
                "run the package manager in lockfile-only mode and keep the resulting diff",
            )];
            let impact = Impact {
                lines: 1,
                bytes: 0,
                symbols: 0,
                files: 1,
                dependencies: 1,
                context_tokens: 12,
                bundle_bytes: None,
                routes: 0,
            };
            candidates.push(CleanupCandidate::new(
                CleanupKind::UnusedDependency,
                subject,
                "remove-dependency",
                evidence,
                gaps,
                CandidateDetails {
                    impact,
                    risk: risk(false, false),
                    verification: verification(options.require_removal_assertion),
                },
            ));
        }
    }

    if kind_allowed(CleanupKind::MisplacedDependency, options) {
        for dependency in &options.misplaced_dependencies {
            let subject = format!(
                "{}#{}@{}",
                dependency.file, dependency.name, dependency.version
            );
            let evidence = vec![
                Evidence::supporting(
                    "dependency-placement",
                    "host",
                    "complete",
                    format!(
                        "{} declares {} in {} but {}",
                        dependency.package, dependency.name, dependency.kind, dependency.reason
                    ),
                ),
                Evidence::supporting(
                    "lockfile",
                    "host",
                    "partial",
                    "the package manager must regenerate the lockfile after the move",
                ),
            ];
            let gaps = vec![EvidenceGap::new(
                "lockfile-regeneration",
                "the lockfile is generated by the package manager, never hand-edited",
                "run the package manager in lockfile-only mode and keep the resulting diff",
            )];
            let impact = Impact {
                lines: 1,
                bytes: 0,
                symbols: 0,
                files: 1,
                dependencies: 1,
                context_tokens: 12,
                bundle_bytes: None,
                routes: 0,
            };
            let mut plan = verification(options.require_removal_assertion);
            plan.checks.push("lockfile".into());
            plan.require_evidence.push("dependency-placement".into());
            candidates.push(CleanupCandidate::new(
                CleanupKind::MisplacedDependency,
                subject,
                "move-dependency",
                evidence,
                gaps,
                CandidateDetails {
                    impact,
                    risk: risk(false, false),
                    verification: plan,
                },
            ));
        }
    }

    if kind_allowed(CleanupKind::StaleFlag, options) {
        for flag in &options.flags {
            let subject = format!("{}#{}@{}", flag.file, flag.name, flag.line);
            let mut evidence = vec![Evidence::supporting(
                "flag-state",
                "flags",
                if flag.safe { "complete" } else { "partial" },
                flag.detail.clone(),
            )];
            let gaps = if flag.safe {
                evidence.push(Evidence::supporting(
                    "reachability",
                    "flags",
                    "complete",
                    format!(
                        "the literal constant makes the {} branch unreachable and the live branch is empty",
                        flag.branch
                    ),
                ));
                Vec::new()
            } else {
                vec![EvidenceGap::new(
                    "flag-unproven",
                    "the flag state or its removal span is not proven",
                    "use a literal-constant guard with an exact removable span, or remove the flag manually",
                )]
            };
            let impact = Impact {
                files: 1,
                ..Impact::from_lines(flag.lines.max(1))
            };
            let verification =
                index.verification_for(&flag.file, options.require_removal_assertion);
            candidates.push(CleanupCandidate::new(
                CleanupKind::StaleFlag,
                subject,
                "remove-flag-branch",
                evidence,
                gaps,
                CandidateDetails {
                    impact,
                    risk: risk(false, flag.dynamic),
                    verification,
                },
            ));
        }
    }

    if kind_allowed(CleanupKind::DeadBranch, options) {
        for file in &snapshot.files {
            // A dead file subsumes its branches; the file candidate is the
            // removal action. Generated files are excluded by default.
            if file.generated || index.dead_files.contains(file.path.as_str()) {
                continue;
            }
            for branch in &file.dead_branches {
                let lines = branch
                    .removal_span
                    .end_line
                    .saturating_sub(branch.removal_span.line)
                    .saturating_add(1)
                    .max(1);
                let subject = format!(
                    "{}#{}@{}",
                    file.path, branch.branch, branch.removal_span.line
                );
                let evidence = vec![
                    Evidence::supporting(
                        "reachability",
                        "engine",
                        "complete",
                        format!(
                            "the boolean literal `{}` makes the {} branch unreachable",
                            branch.test, branch.branch
                        ),
                    ),
                    Evidence::supporting(
                        "span",
                        "engine",
                        "complete",
                        format!(
                            "the removable span is {} byte(s) starting on line {}",
                            branch.removal_span.len(),
                            branch.removal_span.line
                        ),
                    ),
                ];
                let impact = Impact {
                    bytes: u64::from(branch.removal_span.len()),
                    files: 1,
                    ..Impact::from_lines(lines)
                };
                let verification =
                    index.verification_for(&file.path, options.require_removal_assertion);
                candidates.push(CleanupCandidate::new(
                    CleanupKind::DeadBranch,
                    subject,
                    "remove-branch",
                    evidence,
                    Vec::new(),
                    CandidateDetails {
                        impact,
                        risk: risk(false, false),
                        verification,
                    },
                ));
            }
        }
    }

    if options.guard_and_go && kind_allowed(CleanupKind::GuardAndGo, options) {
        let guarded: FastSet<&str> = options
            .guards
            .iter()
            .map(|guard| guard.symbol.as_str())
            .collect();
        for guard in &options.guards {
            let evidence = vec![
                Evidence::supporting(
                    "reachability",
                    "engine",
                    "complete",
                    "the symbol is dead by reachability in the head snapshot",
                ),
                Evidence::supporting(
                    "guard",
                    "delta",
                    "complete",
                    format!(
                        "the dead declaration is retained under {} ({} line(s)); base witness: {}",
                        guard.head_guard,
                        guard.lines.max(1),
                        guard.base_witness.join(" -> ")
                    ),
                ),
            ];
            let impact = Impact {
                symbols: 1,
                files: 1,
                ..Impact::from_lines(guard.lines.max(1))
            };
            let verification = index.verification_for(&guard.symbol, true);
            candidates.push(CleanupCandidate::new(
                CleanupKind::GuardAndGo,
                guard.symbol.clone(),
                "remove-guarded-code",
                evidence,
                Vec::new(),
                CandidateDetails {
                    impact,
                    risk: risk(false, false),
                    // Guard removal always requires deletion coverage and a
                    // removal assertion, even when the caller relaxed the
                    // generic plan.
                    verification,
                },
            ));
        }
        // The generic unused-export candidate describes the same declaration.
        // Guard-and-Go is the more specific action, so keep only it.
        candidates.retain(|candidate| {
            !(candidate.kind == CleanupKind::UnusedExport
                && guarded.contains(candidate.subject.as_str()))
        });
    }

    project_surface(index, options, &mut candidates);

    apply_coverage(&mut candidates, &options.coverage);
    apply_type_aware(&mut candidates, &options.type_aware);
    candidates.sort_by(|left, right| {
        left.subject
            .cmp(&right.subject)
            .then_with(|| left.kind.cmp(&right.kind))
            .then_with(|| left.id.cmp(&right.id))
    });
    // Deduplicate by ID. Two diagnostics can describe the same member; the
    // first deterministic record wins.
    candidates.dedup_by(|left, right| left.id == right.id);

    CleanupProjection {
        schema_version: DEFAULT_REPORT_SCHEMA_VERSION.into(),
        graph_hash: snapshot.graph_hash.clone(),
        evidence_summary: evidence_summary(&candidates),
        summary: summarize(&candidates, options),
        candidates,
        diagnostics: options
            .surface_diagnostics
            .iter()
            .map(|message| {
                shrike_core::Diagnostic::warning(
                    shrike_core::DiagnosticCategory::Other,
                    true,
                    "surface-incomplete",
                    message.clone(),
                )
            })
            .chain(options.route_diagnostics.iter().map(|message| {
                shrike_core::Diagnostic::warning(
                    shrike_core::DiagnosticCategory::Routing,
                    true,
                    "route-callers-incomplete",
                    message.clone(),
                )
            }))
            .collect(),
    }
}

/// Resolve coverage for a candidate. Symbols use their exact record. A file
/// candidate aggregates every symbol in the file, because deleting the file
/// deletes all of them; any positive coverage blocks the whole file. Kinds
/// with no symbol mapping stay `None` rather than pretending to be uncovered.
struct CoverageIndex<'a> {
    exact: FastMap<&'a str, &'a str>,
    file_flags: FastMap<&'a str, u8>,
}

impl<'a> CoverageIndex<'a> {
    const COVERED: u8 = 1;
    const PARTIAL: u8 = 2;
    const UNCOVERED: u8 = 4;
    const OTHER: u8 = 8;

    fn new(coverage: &'a [CoverageEvidence]) -> Self {
        let mut exact = fast_map_with_capacity(coverage.len());
        let mut file_flags = fast_map();
        for item in coverage {
            exact
                .entry(item.symbol.as_str())
                .or_insert(item.status.as_str());
            let flag = match item.status.as_str() {
                "covered" => Self::COVERED,
                "partial" => Self::PARTIAL,
                "uncovered" => Self::UNCOVERED,
                _ => Self::OTHER,
            };
            if let Some((file, rest)) = item.symbol.split_once('#') {
                *file_flags.entry(file).or_insert(0) |= flag;
                if rest.contains('#') {
                    for (idx, _) in item.symbol.match_indices('#') {
                        *file_flags.entry(&item.symbol[..idx]).or_insert(0) |= flag;
                    }
                }
            }
        }
        Self { exact, file_flags }
    }

    fn status(&self, candidate: &CleanupCandidate) -> Option<&'a str> {
        if let Some(&status) = self.exact.get(candidate.subject.as_str()) {
            return Some(status);
        }
        match candidate.kind {
            CleanupKind::UnusedFile
            | CleanupKind::DeadTest
            | CleanupKind::UnusedStory
            | CleanupKind::UnusedFixture => {
                let flags = self
                    .file_flags
                    .get(candidate.subject.as_str())
                    .copied()
                    .unwrap_or(0);
                if (flags & Self::COVERED) != 0 {
                    Some("covered")
                } else if (flags & Self::PARTIAL) != 0 {
                    Some("partial")
                } else if flags == Self::UNCOVERED {
                    Some("uncovered")
                } else {
                    Some("unknown")
                }
            }
            CleanupKind::UnusedExport | CleanupKind::UnusedMember => Some("unknown"),
            _ => None,
        }
    }
}

/// Lower confidence to a ceiling without ever raising a weaker candidate.
/// `Confidence` orders strongest first, so a candidate is capped only when it
/// is currently stronger than the ceiling.
fn cap_confidence(candidate: &mut CleanupCandidate, ceiling: Confidence) {
    if candidate.confidence != Confidence::Blocked && candidate.confidence < ceiling {
        candidate.confidence = ceiling;
    }
}

fn apply_coverage(candidates: &mut [CleanupCandidate], coverage: &[CoverageEvidence]) {
    if coverage.is_empty() || candidates.is_empty() {
        return;
    }
    let index = CoverageIndex::new(coverage);
    for candidate in candidates {
        let Some(status) = index.status(candidate) else {
            continue;
        };
        candidate.risk.test_coverage = status.to_string();
        match status {
            "covered" => {
                candidate.evidence.push(Evidence::contradicting(
                    "runtime",
                    "coverage",
                    "complete",
                    "runtime coverage recorded execution of this symbol",
                ));
                candidate.gaps.push(EvidenceGap::new(
                    "runtime-covered",
                    "runtime coverage proves the symbol executed",
                    "remove the coverage input or prove the execution path is dead",
                ));
                candidate.confidence = Confidence::Blocked;
            }
            "partial" => {
                candidate.evidence.push(Evidence::contradicting(
                    "runtime",
                    "coverage",
                    "partial",
                    "runtime coverage overlaps part of the declaration span",
                ));
                candidate.gaps.push(EvidenceGap::new(
                    "runtime-partial",
                    "part of the symbol executed at runtime",
                    "remove the coverage input or prove the executed path is dead",
                ));
                candidate.confidence = Confidence::Blocked;
            }
            "uncovered" => {
                candidate.evidence.push(Evidence::supporting(
                    "coverage",
                    "coverage",
                    "complete",
                    "the file has coverage data and no execution overlaps this span",
                ));
                // Absence of coverage is not a proof. It lowers the ceiling to
                // `Strong`; it never promotes a candidate to `Proven`.
                cap_confidence(candidate, Confidence::Strong);
            }
            _ => {
                candidate.evidence.push(Evidence::unknown(
                    "coverage",
                    "coverage",
                    "unavailable",
                    "no coverage record maps to this file or span",
                ));
                candidate.gaps.push(EvidenceGap::new(
                    "coverage-unknown",
                    "the coverage input does not decide this candidate",
                    "provide coverage for the file or keep the candidate below Strong",
                ));
                cap_confidence(candidate, Confidence::Probable);
            }
        }
    }
}

fn apply_type_aware(candidates: &mut [CleanupCandidate], evidence: &[TypeAwareEvidence]) {
    if evidence.is_empty() || candidates.is_empty() {
        return;
    }
    let mut by_symbol = fast_map_with_capacity(evidence.len());
    for item in evidence {
        by_symbol.entry(item.symbol.as_str()).or_insert(item);
    }
    for candidate in candidates {
        let Some(&item) = by_symbol.get(candidate.subject.as_str()) else {
            continue;
        };
        match item.status.as_str() {
            "confirmed-live" => {
                candidate.evidence.push(Evidence::contradicting(
                    "type-check",
                    "tsc",
                    "complete",
                    item.reason.clone(),
                ));
                candidate.gaps.push(EvidenceGap::new(
                    "type-live",
                    "the TypeScript checker found a live reference or contract",
                    "remove the reference or keep the declaration",
                ));
                candidate.confidence = Confidence::Blocked;
                continue;
            }
            "confirmed-dead" => candidate.evidence.push(Evidence::supporting(
                "type-check",
                "tsc",
                "complete",
                item.reason.clone(),
            )),
            _ => {
                candidate.evidence.push(Evidence::unknown(
                    "type-check",
                    "tsc",
                    "unavailable",
                    item.reason.clone(),
                ));
                candidate.gaps.push(EvidenceGap::new(
                    "type-check-unknown",
                    "the TypeScript checker could not decide",
                    "fix the compiler error or provide a valid tsconfig",
                ));
            }
        }
        candidate.confidence = confidence_from_evidence(
            &candidate.evidence,
            &candidate.gaps,
            &candidate.verification,
        );
    }
}

fn summarize(candidates: &[CleanupCandidate], options: &CleanupOptions) -> CleanupSummary {
    let threshold = options
        .confidence_threshold
        .as_deref()
        .and_then(parse_confidence);
    let mut summary = CleanupSummary {
        candidates: candidates.len() as u32,
        ..CleanupSummary::default()
    };
    for candidate in candidates {
        summary.lines += candidate.impact.lines;
        summary.context_tokens += candidate.impact.context_tokens;
        *summary
            .by_kind
            .entry(candidate.kind.as_str().to_string())
            .or_default() += 1;
        *summary
            .by_confidence
            .entry(confidence_name(candidate.confidence).to_string())
            .or_default() += 1;
        *summary
            .by_action
            .entry(candidate.action.clone())
            .or_default() += 1;
        let actionable = candidate.is_actionable()
            && threshold.is_none_or(|minimum| candidate.confidence.at_least(minimum));
        if actionable {
            summary.actionable += 1;
        } else {
            summary.blocked += 1;
        }
    }
    summary
}

/// Add clone-derived candidates to a projection.
///
/// Duplication never authorizes a deletion by itself. A dead instance inherits
/// the reachability proof of the symbol or file it sits in; a live merge is
/// capped at `Probable` because no static proof can establish that the merge is
/// behavior-preserving.
#[must_use]
pub fn project_with_duplicates(
    snapshot: &GraphSnapshot,
    options: &CleanupOptions,
    duplicates: &shrike_clones::DuplicationReport,
) -> CleanupProjection {
    let mut index = CleanupIndex::new(snapshot);
    let mut projection = project_with_index(&mut index, options);
    let graph_candidates = projection.candidates.len();
    if !kind_allowed(CleanupKind::DuplicateCode, options) || duplicates.clone_groups.is_empty() {
        return projection;
    }
    let mut dead_symbols_by_file: FastMap<&str, Vec<&shrike_graph::SymbolRecord>> = fast_map();
    for key in &snapshot.candidates {
        if let Some(&symbol) = index.symbols.get(key.as_str()) {
            dead_symbols_by_file
                .entry(symbol.file.as_str())
                .or_default()
                .push(symbol);
        }
    }
    for symbols in dead_symbols_by_file.values_mut() {
        symbols.sort_by(|left, right| left.key.cmp(&right.key));
    }
    let mut symbols_by_file: FastMap<&str, Vec<&shrike_graph::SymbolRecord>> =
        fast_map_with_capacity(snapshot.files.len());
    for symbol in &snapshot.symbols {
        symbols_by_file
            .entry(symbol.file.as_str())
            .or_default()
            .push(symbol);
    }

    let dead_instance = |instance: &shrike_clones::CloneInstance| -> Option<String> {
        if index.dead_files.contains(instance.file.as_str()) {
            return Some(instance.file.clone());
        }
        dead_symbols_by_file
            .get(instance.file.as_str())
            .and_then(|symbols| {
                symbols.iter().find(|symbol| {
                    symbol.span.start < instance.end && instance.start < symbol.span.end
                })
            })
            .map(|symbol| symbol.key.clone())
    };

    // A family with three or more groups between the same files becomes one
    // merge candidate instead of one candidate per group.
    let mut family_groups: FastMap<&str, Vec<&shrike_clones::CloneGroup>> = fast_map();
    for group in &duplicates.clone_groups {
        family_groups
            .entry(group.family.as_str())
            .or_default()
            .push(group);
    }
    let mut consumed_families: FastSet<&str> = fast_set();

    for group in &duplicates.clone_groups {
        let family = group.family.as_str();
        if family_groups
            .get(family)
            .is_some_and(|groups| groups.len() >= 3)
        {
            if consumed_families.insert(family) {
                let groups = &family_groups[family];
                let mut instances: Vec<&shrike_clones::CloneInstance> = groups
                    .iter()
                    .flat_map(|group| group.instances.iter())
                    .collect();
                instances.sort();
                instances.dedup();
                if instances
                    .iter()
                    .all(|instance| dead_instance(instance).is_some())
                {
                    // Every instance is already a deletion candidate. The
                    // deletion subsumes the clone; a merge candidate would ask
                    // for the same work twice.
                    continue;
                }
                let mut instance_files: FastSet<&str> = fast_set();
                for instance in &instances {
                    instance_files.insert(instance.file.as_str());
                }
                let public_api = instance_files.iter().any(|file| {
                    index
                        .files
                        .get(file)
                        .is_some_and(|record| record.public_api)
                });
                let lines = groups.iter().map(|group| group.lines).min().unwrap_or(0);
                let evidence = vec![Evidence::supporting(
                    "duplication",
                    "clones",
                    "complete",
                    format!(
                        "{} clone groups, {} instances across {} files",
                        groups.len(),
                        instances.len(),
                        instance_files.len()
                    ),
                )];
                projection.candidates.push(CleanupCandidate::new(
                    CleanupKind::DuplicateCode,
                    family.to_string(),
                    "merge-duplicate",
                    evidence,
                    vec![EvidenceGap::new(
                        "manual-merge",
                        "a clone family merge needs a reviewed extraction",
                        "extract one shared helper and rerun the project checks",
                    )],
                    CandidateDetails {
                        impact: Impact::from_lines(lines),
                        risk: risk(public_api, false),
                        verification: verification_with(
                            options.require_removal_assertion,
                            "duplication",
                        ),
                    },
                ));
            }
            continue;
        }

        let dead: Vec<&shrike_clones::CloneInstance> = group
            .instances
            .iter()
            .filter(|instance| dead_instance(instance).is_some())
            .collect();
        if dead.len() == group.instances.len() {
            // Every instance is already a deletion candidate. The deletion
            // subsumes the clone; a merge candidate would ask for the same
            // work twice.
            continue;
        }
        if dead.len() > 1 {
            // More than one dead instance makes the remaining live set
            // ambiguous. The deletion runs first; duplication is re-evaluated
            // on the next scan.
            continue;
        }
        let public_api = group.instances.iter().any(|instance| {
            index
                .files
                .get(instance.file.as_str())
                .is_some_and(|record| record.public_api)
        });
        // A clone that reaches public API is a merge candidate even when one
        // instance is dead. Removing the private copy is a reviewed change to
        // a published surface, not an automatic deletion.
        if dead.len() == 1 && !public_api {
            let subject = dead_instance(dead[0]).unwrap_or_else(|| dead[0].file.clone());
            let evidence = vec![
                Evidence::supporting(
                    "reachability",
                    "engine",
                    "complete",
                    "the dead instance has no witness from any entry",
                ),
                Evidence::supporting(
                    "duplication",
                    "clones",
                    "complete",
                    format!(
                        "{} identical instance(s) remain after deleting this one",
                        group.instances.len() - 1
                    ),
                ),
            ];
            projection.candidates.push(CleanupCandidate::new(
                CleanupKind::DuplicateCode,
                subject,
                "delete-dead-instance",
                evidence,
                Vec::new(),
                CandidateDetails {
                    impact: Impact::from_lines(group.lines),
                    risk: risk(public_api, false),
                    verification: verification_with(
                        options.require_removal_assertion,
                        "duplication",
                    ),
                },
            ));
            continue;
        }

        let first = &group.instances[0];
        let containing = symbols_by_file
            .get(first.file.as_str())
            .and_then(|symbols| {
                symbols
                    .iter()
                    .copied()
                    .find(|symbol| symbol.span.start <= first.start && symbol.span.end >= first.end)
            });
        let single_symbol = containing.is_some_and(|symbol| {
            group.instances.iter().all(|instance| {
                instance.file == first.file
                    && symbol.span.start <= instance.start
                    && symbol.span.end >= instance.end
            })
        });
        let action = if single_symbol {
            "extract-helper"
        } else {
            "merge-duplicate"
        };
        let mut group_files: FastSet<&str> = fast_set();
        for instance in &group.instances {
            group_files.insert(instance.file.as_str());
        }
        let evidence = vec![Evidence::supporting(
            "duplication",
            "clones",
            "complete",
            format!(
                "{} identical instances across {} files; {} lines, {} tokens",
                group.instances.len(),
                group_files.len(),
                group.lines,
                group.tokens
            ),
        )];
        projection.candidates.push(CleanupCandidate::new(
            CleanupKind::DuplicateCode,
            group.id.clone(),
            action,
            evidence,
            vec![EvidenceGap::new(
                "manual-merge",
                if public_api {
                    "a clone touching public API needs a reviewed extraction, not an automatic deletion"
                } else {
                    "live duplicate code needs a reviewed extraction or deletion"
                },
                "choose one instance, remove the others, and rerun the project checks",
            )],
            CandidateDetails {
                impact: Impact::from_lines(
                    group
                        .instances
                        .iter()
                        .map(|instance| instance.end_line.saturating_sub(instance.start_line) + 1)
                        .min()
                        .unwrap_or(group.lines),
                ),
                risk: risk(public_api, false),
                verification: verification_with(options.require_removal_assertion, "duplication"),
            },
        ));
    }

    apply_coverage(
        &mut projection.candidates[graph_candidates..],
        &options.coverage,
    );
    apply_type_aware(
        &mut projection.candidates[graph_candidates..],
        &options.type_aware,
    );
    projection.candidates.sort_by(|left, right| {
        left.subject
            .cmp(&right.subject)
            .then_with(|| left.kind.cmp(&right.kind))
            .then_with(|| left.id.cmp(&right.id))
    });
    projection
        .candidates
        .dedup_by(|left, right| left.id == right.id);
    projection.summary = summarize(&projection.candidates, options);
    projection.evidence_summary = evidence_summary(&projection.candidates);
    projection
}

fn verification_with(removal_assertion: bool, extra: &str) -> VerificationPlan {
    let mut plan = verification(removal_assertion);
    plan.require_evidence.push(extra.to_string());
    plan
}

fn member_kind(code: &str) -> Option<&'static str> {
    match code {
        "unused_class_member" => Some("class-member"),
        "unused_enum_member" => Some("enum-member"),
        "unused_namespace_member" => Some("namespace-member"),
        _ => None,
    }
}

/// Extract the last backticked segment from a member diagnostic. Messages are
/// generated by the graph, so this is deterministic and locale-independent.
fn member_name(message: &str) -> Option<String> {
    message
        .split('`')
        .skip(1)
        .step_by(2)
        .last()
        .map(ToString::to_string)
}

fn parse_confidence(value: &str) -> Option<Confidence> {
    match value {
        "proven" => Some(Confidence::Proven),
        "strong" => Some(Confidence::Strong),
        "probable" => Some(Confidence::Probable),
        "blocked" => Some(Confidence::Blocked),
        _ => None,
    }
}

fn confidence_name(value: Confidence) -> &'static str {
    match value {
        Confidence::Proven => "proven",
        Confidence::Strong => "strong",
        Confidence::Probable => "probable",
        Confidence::Blocked => "blocked",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot() -> GraphSnapshot {
        serde_json::from_value(serde_json::json!({
            "schemaVersion": "1.0",
            "protocolVersion": "1.0",
            "toolVersion": "0.0.0",
            "configHash": "blake3:00",
            "resolverHash": "blake3:00",
            "files": [
                {"path": "src/a.ts", "contentHash": "blake3:00", "moduleKind": "esm", "parseStatus": "ok", "generated": false, "publicApi": false, "lines": 10}
            ],
            "symbols": [
                {"key": "src/a.ts#used", "name": "used", "kind": "function", "file": "src/a.ts", "span": {"start": 0, "end": 10, "line": 1, "column": 1}, "exported": true, "entry": false, "publicApi": false, "generated": false, "typeOnly": false, "lines": 2},
                {"key": "src/a.ts#dead", "name": "dead", "kind": "function", "file": "src/a.ts", "span": {"start": 20, "end": 40, "line": 4, "column": 1}, "exported": true, "entry": false, "publicApi": false, "generated": false, "typeOnly": false, "lines": 3}
            ],
            "modules": [],
            "entries": [],
            "edges": [],
            "sccs": [],
            "live": ["src/a.ts#used"],
            "candidates": ["src/a.ts#dead"],
            "unusedFiles": [],
            "internalOnly": [],
            "witnesses": [],
            "proofs": [],
            "unknowns": [],
            "diagnostics": [],
            "graphHash": "blake3:11"
        }))
        .expect("fixture snapshot")
    }

    #[test]
    fn projects_export_candidates() {
        let projection = project(&snapshot(), &CleanupOptions::default());
        assert_eq!(projection.candidates.len(), 1);
        let candidate = &projection.candidates[0];
        assert_eq!(candidate.kind, CleanupKind::UnusedExport);
        assert_eq!(candidate.subject, "src/a.ts#dead");
        assert_eq!(candidate.action, "delete-symbol");
        assert_eq!(candidate.impact.lines, 3);
        assert_eq!(candidate.confidence, Confidence::Proven);
        assert_eq!(projection.summary.actionable, 1);
    }

    fn dead_files_snapshot() -> GraphSnapshot {
        let file = |path: &str, lines: u32| {
            serde_json::json!({
                "path": path, "contentHash": "blake3:00", "moduleKind": "ts",
                "parseStatus": "ok", "generated": false, "publicApi": false, "lines": lines
            })
        };
        let symbol = |key: &str, kind: &str, file: &str, entry: bool| {
            serde_json::json!({
                "key": key, "name": key.split('#').nth(1).unwrap_or(""),
                "kind": kind, "file": file,
                "span": {"start": 0, "end": 10, "line": 1, "column": 1},
                "exported": kind != "module", "entry": entry, "publicApi": false,
                "generated": false, "typeOnly": false, "lines": 2
            })
        };
        let edge = |source: &str, target: &str| {
            serde_json::json!({
                "source": source, "target": target, "kind": "import",
                "certainty": "certain", "file": source.split('#').next().unwrap_or(""),
                "span": {"start": 0, "end": 10, "line": 1, "column": 1}
            })
        };
        serde_json::from_value(serde_json::json!({
            "schemaVersion": "1.0",
            "protocolVersion": "1.0",
            "toolVersion": "0.0.0",
            "configHash": "blake3:00",
            "resolverHash": "blake3:00",
            "files": [
                file("src/dead.ts", 10),
                file("src/live.ts", 10),
                file("src/only-dead.test.ts", 5),
                file("src/live.test.ts", 5),
                file("src/standalone.test.ts", 5),
                file("src/button.stories.tsx", 5),
                file("src/data/fixtures/sample.ts", 5),
                file("src/__fixtures__/dead-sample.ts", 5),
                file("src/__fixtures__/live-sample.ts", 5),
                file("src/entry.ts", 5)
            ],
            "symbols": [
                symbol("src/dead.ts#dead", "function", "src/dead.ts", false),
                symbol("src/dead.ts#__module__", "module", "src/dead.ts", false),
                symbol("src/live.ts#live", "function", "src/live.ts", false),
                symbol("src/live.ts#__module__", "module", "src/live.ts", false),
                symbol("src/only-dead.test.ts#__module__", "module", "src/only-dead.test.ts", true),
                symbol("src/live.test.ts#__module__", "module", "src/live.test.ts", true),
                symbol("src/standalone.test.ts#__module__", "module", "src/standalone.test.ts", true),
                symbol("src/button.stories.tsx#__module__", "module", "src/button.stories.tsx", true),
                symbol("src/data/fixtures/sample.ts#__module__", "module", "src/data/fixtures/sample.ts", false),
                symbol("src/__fixtures__/dead-sample.ts#__module__", "module", "src/__fixtures__/dead-sample.ts", false),
                symbol("src/__fixtures__/live-sample.ts#__module__", "module", "src/__fixtures__/live-sample.ts", false),
                symbol("src/entry.ts#__module__", "module", "src/entry.ts", true)
            ],
            "modules": [],
            "entries": [
                {"symbol": "src/entry.ts#__module__", "framework": "packages", "kind": "package-entry", "route": null, "runtime": "both", "certainty": "certain"},
                {"symbol": "src/button.stories.tsx#__module__", "framework": "storybook", "kind": "story", "route": null, "runtime": "both", "certainty": "certain"},
                {"symbol": "src/only-dead.test.ts#__module__", "framework": "tests", "kind": "test", "route": null, "runtime": "both", "certainty": "certain"},
                {"symbol": "src/live.test.ts#__module__", "framework": "tests", "kind": "test", "route": null, "runtime": "both", "certainty": "certain"},
                {"symbol": "src/standalone.test.ts#__module__", "framework": "tests", "kind": "test", "route": null, "runtime": "both", "certainty": "certain"}
            ],
            "edges": [
                edge("src/only-dead.test.ts#__module__", "src/dead.ts#dead"),
                edge("src/live.test.ts#__module__", "src/live.ts#live"),
                edge("src/button.stories.tsx#__module__", "src/dead.ts#dead"),
                edge("src/data/fixtures/sample.ts#__module__", "src/dead.ts#dead"),
                edge("src/only-dead.test.ts#__module__", "src/__fixtures__/dead-sample.ts#__module__"),
                edge("src/__fixtures__/dead-sample.ts#__module__", "src/dead.ts#dead"),
                edge("src/live.test.ts#__module__", "src/__fixtures__/live-sample.ts#__module__"),
                edge("src/__fixtures__/live-sample.ts#__module__", "src/dead.ts#dead"),
                edge("src/entry.ts#__module__", "src/live.ts#live")
            ],
            "sccs": [],
            "live": [
                "src/live.ts#live", "src/live.ts#__module__",
                "src/only-dead.test.ts#__module__", "src/live.test.ts#__module__",
                "src/standalone.test.ts#__module__", "src/button.stories.tsx#__module__",
                "src/__fixtures__/dead-sample.ts#__module__",
                "src/__fixtures__/live-sample.ts#__module__",
                "src/entry.ts#__module__"
            ],
            "candidates": ["src/dead.ts#dead"],
            "unusedFiles": [],
            "internalOnly": [],
            "witnesses": [],
            "proofs": [],
            "unknowns": [],
            "diagnostics": [],
            "graphHash": "blake3:22"
        }))
        .expect("dead-file fixture snapshot")
    }

    fn dead_file_options() -> CleanupOptions {
        CleanupOptions {
            dead_tests: true,
            dead_stories: true,
            dead_fixtures: true,
            ..CleanupOptions::default()
        }
    }

    #[test]
    fn test_with_only_dead_imports_is_a_candidate() {
        let projection = project(&dead_files_snapshot(), &dead_file_options());
        let candidate = projection
            .candidates
            .iter()
            .find(|candidate| candidate.kind == CleanupKind::DeadTest)
            .expect("dead test candidate");
        assert_eq!(candidate.subject, "src/only-dead.test.ts");
        assert_eq!(candidate.action, "remove-test");
        assert_eq!(candidate.confidence, Confidence::Probable);
    }

    #[test]
    fn test_with_a_live_import_is_not_a_candidate() {
        let projection = project(&dead_files_snapshot(), &dead_file_options());
        assert!(
            !projection
                .candidates
                .iter()
                .any(|candidate| candidate.subject == "src/live.test.ts")
        );
    }

    #[test]
    fn standalone_test_and_framework_story_are_not_candidates() {
        let projection = project(&dead_files_snapshot(), &dead_file_options());
        assert!(
            !projection
                .candidates
                .iter()
                .any(|candidate| candidate.subject == "src/standalone.test.ts")
        );
        assert!(
            !projection
                .candidates
                .iter()
                .any(|candidate| candidate.subject == "src/button.stories.tsx")
        );
    }

    #[test]
    fn fixture_with_only_dead_imports_is_a_candidate() {
        let projection = project(&dead_files_snapshot(), &dead_file_options());
        let candidate = projection
            .candidates
            .iter()
            .find(|candidate| candidate.subject == "src/data/fixtures/sample.ts")
            .expect("dead fixture candidate");
        assert_eq!(candidate.kind, CleanupKind::UnusedFixture);
        assert_eq!(candidate.action, "remove-fixture");
    }

    #[test]
    fn fixture_follows_a_dead_test_but_not_a_live_consumer() {
        let projection = project(&dead_files_snapshot(), &dead_file_options());
        assert!(
            projection
                .candidates
                .iter()
                .any(|candidate| candidate.subject == "src/__fixtures__/dead-sample.ts")
        );
        assert!(
            !projection
                .candidates
                .iter()
                .any(|candidate| candidate.subject == "src/__fixtures__/live-sample.ts")
        );
    }

    #[test]
    fn dead_file_kinds_are_opt_in() {
        let projection = project(&dead_files_snapshot(), &CleanupOptions::default());
        assert!(!projection.candidates.iter().any(|candidate| matches!(
            candidate.kind,
            CleanupKind::DeadTest | CleanupKind::UnusedStory | CleanupKind::UnusedFixture
        )));
    }

    fn routes_snapshot() -> GraphSnapshot {
        let file = |path: &str| {
            serde_json::json!({
                "path": path, "contentHash": "blake3:00", "moduleKind": "ts",
                "parseStatus": "ok", "generated": false, "publicApi": false, "lines": 8
            })
        };
        let symbol = |key: &str, file: &str| {
            serde_json::json!({
                "key": key, "name": key.split('#').nth(1).unwrap_or(""),
                "kind": "function", "file": file,
                "span": {"start": 0, "end": 10, "line": 1, "column": 1},
                "exported": true, "entry": true, "publicApi": false,
                "generated": false, "typeOnly": false, "lines": 8
            })
        };
        serde_json::from_value(serde_json::json!({
            "schemaVersion": "1.0",
            "protocolVersion": "1.0",
            "toolVersion": "0.0.0",
            "configHash": "blake3:00",
            "resolverHash": "blake3:00",
            "files": [
                file("app/kept/page.tsx"),
                file("app/orphan/page.tsx")
            ],
            "symbols": [
                symbol("app/kept/page.tsx#default", "app/kept/page.tsx"),
                symbol("app/orphan/page.tsx#default", "app/orphan/page.tsx")
            ],
            "modules": [],
            "entries": [
                {"symbol": "app/kept/page.tsx#default", "framework": "next", "kind": "page", "route": "/kept", "runtime": "both", "certainty": "certain"},
                {"symbol": "app/orphan/page.tsx#default", "framework": "next", "kind": "page", "route": "/orphan", "runtime": "both", "certainty": "certain"}
            ],
            "edges": [],
            "sccs": [],
            "live": [
                "app/kept/page.tsx#default",
                "app/orphan/page.tsx#default"
            ],
            "candidates": [],
            "unusedFiles": [],
            "internalOnly": [],
            "witnesses": [],
            "proofs": [],
            "unknowns": [],
            "diagnostics": [],
            "graphHash": "blake3:33"
        }))
        .expect("route fixture snapshot")
    }

    fn route_options() -> CleanupOptions {
        CleanupOptions {
            routes: true,
            built_routes: vec!["/kept".into()],
            built_route_files: vec!["app/kept/page.tsx".into()],
            ..CleanupOptions::default()
        }
    }

    #[test]
    fn route_absent_from_a_full_build_is_blocked_and_never_batched() {
        let projection = project(&routes_snapshot(), &route_options());
        let routes: Vec<_> = projection
            .candidates
            .iter()
            .filter(|candidate| candidate.kind == CleanupKind::UnusedRoute)
            .collect();
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].subject, "app/orphan/page.tsx");
        assert_eq!(routes[0].action, "remove-route");
        assert_eq!(routes[0].confidence, Confidence::Blocked);
        assert!(routes[0].gaps.iter().any(|gap| gap.kind == "route"));
    }

    #[test]
    fn orphan_route_with_dead_only_callers_is_reported_advisory() {
        let options = CleanupOptions {
            routes: true,
            built_routes: vec!["/kept".into()],
            built_route_files: vec!["app/kept/page.tsx".into()],
            orphan_routes: vec![OrphanRouteCandidate {
                file: "app/kept/page.tsx".into(),
                route: "/kept".into(),
                methods: vec!["GET".into()],
                dead_referrers: vec!["src/views.tsx".into()],
                detail: "referenced only from dead code: src/views.tsx".into(),
            }],
            route_diagnostics: vec!["route-callers-incomplete: src/api.ts: dynamic prefix".into()],
            ..CleanupOptions::default()
        };
        let projection = project(&routes_snapshot(), &options);
        let route = projection
            .candidates
            .iter()
            .find(|candidate| candidate.subject == "app/kept/page.tsx")
            .expect("orphan route candidate");
        assert_eq!(route.kind, CleanupKind::UnusedRoute);
        assert_eq!(route.confidence, Confidence::Blocked);
        assert!(route.gaps.iter().any(|gap| gap.kind == "route"));
        assert!(route.gaps.iter().any(|gap| gap.kind == "external-caller"));
        assert!(route.evidence.iter().any(|item| {
            item.kind == "route-references" && item.detail.contains("src/views.tsx")
        }));
        assert!(projection.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "route-callers-incomplete"
                && diagnostic.category == shrike_core::DiagnosticCategory::Routing
        }));
    }

    #[test]
    fn routes_are_opt_in_and_need_a_build_manifest() {
        let off = project(&routes_snapshot(), &CleanupOptions::default());
        assert!(
            !off.candidates
                .iter()
                .any(|candidate| candidate.kind == CleanupKind::UnusedRoute)
        );
        let no_manifest = CleanupOptions {
            routes: true,
            ..CleanupOptions::default()
        };
        let empty = project(&routes_snapshot(), &no_manifest);
        assert!(
            !empty
                .candidates
                .iter()
                .any(|candidate| candidate.kind == CleanupKind::UnusedRoute)
        );
    }

    #[test]
    fn surface_candidates_are_report_only_and_opt_in() {
        let surface = vec![
            SurfaceCandidate {
                kind: "unused-env-var".into(),
                file: ".env".into(),
                key: "UNUSED".into(),
                line: 2,
                lines: 1,
                detail: "no analyzed file reads process.env.UNUSED".into(),
            },
            SurfaceCandidate {
                kind: "unused-asset".into(),
                file: "public/logo.svg".into(),
                key: "logo.svg".into(),
                line: 1,
                lines: 1,
                detail: "no analyzed file references /logo.svg".into(),
            },
        ];
        let options = CleanupOptions {
            surface: surface.clone(),
            ..CleanupOptions::default()
        };
        let projection = project(&dead_files_snapshot(), &options);
        let env = projection
            .candidates
            .iter()
            .find(|candidate| candidate.subject == ".env#UNUSED")
            .expect("env candidate");
        assert_eq!(env.kind, CleanupKind::UnusedEnvVar);
        assert_eq!(env.action, "remove-env-var");
        assert_eq!(env.confidence, Confidence::Blocked);
        assert!(env.gaps.iter().any(|gap| gap.kind == "policy"));
        let asset = projection
            .candidates
            .iter()
            .find(|candidate| candidate.subject == "public/logo.svg")
            .expect("asset candidate");
        assert_eq!(asset.kind, CleanupKind::UnusedAsset);
        assert_eq!(asset.action, "remove-asset");
        assert_eq!(asset.confidence, Confidence::Blocked);

        let off = project(&dead_files_snapshot(), &CleanupOptions::default());
        assert!(
            !off.candidates
                .iter()
                .any(|candidate| candidate.kind == CleanupKind::UnusedEnvVar)
        );
    }

    #[test]
    fn misplaced_dependency_is_a_move_not_a_removal() {
        let options = CleanupOptions {
            misplaced_dependencies: vec![MisplacedDependencyCandidate {
                file: "package.json".into(),
                package: "fixture".into(),
                name: "left-pad".into(),
                kind: "dependencies".into(),
                target_kind: "devDependencies".into(),
                version: "^1.0.0".into(),
                reason: "only development evidence references it: src/a.test.ts".into(),
            }],
            ..CleanupOptions::default()
        };
        let projection = project(&snapshot(), &options);
        let candidate = projection
            .candidates
            .iter()
            .find(|candidate| candidate.kind == CleanupKind::MisplacedDependency)
            .expect("misplaced dependency candidate");
        assert_eq!(candidate.subject, "package.json#left-pad@^1.0.0");
        assert_eq!(candidate.action, "move-dependency");
        assert!(candidate.is_actionable());
        assert!(
            candidate
                .verification
                .checks
                .iter()
                .any(|check| check == "lockfile")
        );
        assert!(
            candidate
                .gaps
                .iter()
                .any(|gap| gap.kind == "lockfile-regeneration")
        );
    }

    #[test]
    fn safe_flag_branch_is_proven_and_unsafe_flag_is_blocked() {
        let options = CleanupOptions {
            flags: vec![
                FlagCandidate {
                    file: "src/a.ts".into(),
                    name: "BETA".into(),
                    state: "off".into(),
                    dynamic: false,
                    branch: "then".into(),
                    line: 4,
                    lines: 3,
                    safe: true,
                    retirement: vec!["literal-constant".into()],
                    detail: "BETA is a literal constant; the then branch never executes and the live branch is empty".into(),
                },
                FlagCandidate {
                    file: "src/a.ts".into(),
                    name: "REMOTE".into(),
                    state: "dynamic".into(),
                    dynamic: true,
                    branch: "else".into(),
                    line: 12,
                    lines: 2,
                    safe: false,
                    retirement: Vec::new(),
                    detail: "REMOTE is dynamic; no exact removable span is proven".into(),
                },
            ],
            ..CleanupOptions::default()
        };
        let projection = project(&snapshot(), &options);
        let safe = projection
            .candidates
            .iter()
            .find(|candidate| candidate.subject == "src/a.ts#BETA@4")
            .expect("safe flag candidate");
        assert_eq!(safe.kind, CleanupKind::StaleFlag);
        assert_eq!(safe.action, "remove-flag-branch");
        assert_eq!(safe.confidence, Confidence::Proven);
        let unsafe_flag = projection
            .candidates
            .iter()
            .find(|candidate| candidate.subject == "src/a.ts#REMOTE@12")
            .expect("unsafe flag candidate");
        assert_eq!(unsafe_flag.confidence, Confidence::Blocked);
        assert!(
            unsafe_flag
                .gaps
                .iter()
                .any(|gap| gap.kind == "flag-unproven")
        );
    }

    #[test]
    fn guard_and_go_replaces_the_generic_unused_export() {
        let options = CleanupOptions {
            guard_and_go: true,
            guards: vec![GuardCandidate {
                symbol: "src/a.ts#dead".into(),
                file: "src/a.ts".into(),
                line: 4,
                lines: 3,
                head_guard: "if (false) { ... }".into(),
                base_witness: vec!["src/a.ts#used".into(), "src/a.ts#dead".into()],
            }],
            ..CleanupOptions::default()
        };
        let projection = project(&snapshot(), &options);
        assert!(
            !projection
                .candidates
                .iter()
                .any(|candidate| candidate.kind == CleanupKind::UnusedExport)
        );
        let candidate = projection
            .candidates
            .iter()
            .find(|candidate| candidate.kind == CleanupKind::GuardAndGo)
            .expect("guard candidate");
        assert_eq!(candidate.subject, "src/a.ts#dead");
        assert_eq!(candidate.action, "remove-guarded-code");
        assert_eq!(candidate.confidence, Confidence::Proven);
        assert!(candidate.verification.removal_assertion);
    }

    #[test]
    fn guard_and_go_can_be_disabled() {
        let options = CleanupOptions {
            guard_and_go: false,
            guards: vec![GuardCandidate {
                symbol: "src/a.ts#dead".into(),
                file: "src/a.ts".into(),
                line: 4,
                lines: 3,
                head_guard: "if (false) { ... }".into(),
                base_witness: Vec::new(),
            }],
            ..CleanupOptions::default()
        };
        let projection = project(&snapshot(), &options);
        assert!(
            !projection
                .candidates
                .iter()
                .any(|candidate| candidate.kind == CleanupKind::GuardAndGo)
        );
        assert!(
            projection
                .candidates
                .iter()
                .any(|candidate| candidate.kind == CleanupKind::UnusedExport)
        );
    }

    fn coverage(symbol: &str, status: &str) -> CoverageEvidence {
        CoverageEvidence {
            symbol: symbol.into(),
            status: status.into(),
        }
    }

    #[test]
    fn covered_export_blocks() {
        let options = CleanupOptions {
            coverage: vec![coverage("src/a.ts#dead", "covered")],
            ..CleanupOptions::default()
        };
        let projection = project(&snapshot(), &options);
        let candidate = &projection.candidates[0];
        assert_eq!(candidate.confidence, Confidence::Blocked);
        assert_eq!(candidate.risk.test_coverage, "covered");
        assert!(
            candidate
                .gaps
                .iter()
                .any(|gap| gap.kind == "runtime-covered")
        );
    }

    #[test]
    fn partially_covered_export_blocks() {
        let options = CleanupOptions {
            coverage: vec![coverage("src/a.ts#dead", "partial")],
            ..CleanupOptions::default()
        };
        let projection = project(&snapshot(), &options);
        let candidate = &projection.candidates[0];
        assert_eq!(candidate.confidence, Confidence::Blocked);
        assert_eq!(candidate.risk.test_coverage, "partial");
        assert!(
            candidate
                .gaps
                .iter()
                .any(|gap| gap.kind == "runtime-partial")
        );
    }

    #[test]
    fn uncovered_export_is_strong_not_proven() {
        let options = CleanupOptions {
            coverage: vec![coverage("src/a.ts#dead", "uncovered")],
            ..CleanupOptions::default()
        };
        let projection = project(&snapshot(), &options);
        let candidate = &projection.candidates[0];
        assert_eq!(candidate.confidence, Confidence::Strong);
        assert_eq!(candidate.risk.test_coverage, "uncovered");
    }

    #[test]
    fn unknown_coverage_is_probable_with_a_gap() {
        let options = CleanupOptions {
            coverage: vec![coverage("src/a.ts#dead", "unknown")],
            ..CleanupOptions::default()
        };
        let projection = project(&snapshot(), &options);
        let candidate = &projection.candidates[0];
        assert_eq!(candidate.confidence, Confidence::Probable);
        assert!(
            candidate
                .gaps
                .iter()
                .any(|gap| gap.kind == "coverage-unknown")
        );
    }

    #[test]
    fn covered_symbol_blocks_the_containing_unused_file() {
        let mut snapshot = snapshot();
        snapshot.candidates.clear();
        snapshot.unused_files.push("src/a.ts".into());
        let options = CleanupOptions {
            coverage: vec![
                coverage("src/a.ts#used", "covered"),
                coverage("src/a.ts#dead", "uncovered"),
            ],
            ..CleanupOptions::default()
        };
        let projection = project(&snapshot, &options);
        let candidate = projection
            .candidates
            .iter()
            .find(|candidate| candidate.kind == CleanupKind::UnusedFile)
            .expect("unused file candidate");
        assert_eq!(candidate.confidence, Confidence::Blocked);
        assert!(
            candidate
                .gaps
                .iter()
                .any(|gap| gap.kind == "runtime-covered")
        );
    }

    #[test]
    fn unknown_scope_in_the_same_file_blocks() {
        let mut snapshot = snapshot();
        snapshot.unknowns.push(shrike_graph::UnknownRecord {
            reason: "computed access".into(),
            scope: "module".into(),
            package: None,
            file: "src/a.ts".into(),
            span: shrike_core::Span::default(),
        });
        let projection = project(&snapshot, &CleanupOptions::default());
        assert_eq!(projection.candidates[0].confidence, Confidence::Blocked);
        assert_eq!(projection.summary.blocked, 1);
    }

    #[test]
    fn filters_by_kind() {
        let options = CleanupOptions {
            include_kinds: vec!["unused-file".into()],
            ..CleanupOptions::default()
        };
        assert!(project(&snapshot(), &options).candidates.is_empty());
    }

    #[test]
    fn extracts_member_names() {
        assert_eq!(
            member_name(
                "`Counter` declares class member `reset` but no project reference reads it"
            ),
            Some("reset".into())
        );
        assert_eq!(
            member_name("`Mode` declares enum member `Idle` but no project reference reads it"),
            Some("Idle".into())
        );
    }

    #[test]
    fn is_deterministic() {
        let first = serde_json::to_vec(&project(&snapshot(), &CleanupOptions::default())).unwrap();
        let second = serde_json::to_vec(&project(&snapshot(), &CleanupOptions::default())).unwrap();
        assert_eq!(first, second);
    }

    fn two_file_snapshot() -> GraphSnapshot {
        serde_json::from_value(serde_json::json!({
            "schemaVersion": "1.0",
            "protocolVersion": "1.0",
            "toolVersion": "0.0.0",
            "configHash": "blake3:00",
            "resolverHash": "blake3:00",
            "files": [
                {"path": "src/a.ts", "contentHash": "blake3:00", "moduleKind": "esm", "parseStatus": "ok", "generated": false, "publicApi": false, "lines": 10},
                {"path": "src/b.ts", "contentHash": "blake3:00", "moduleKind": "esm", "parseStatus": "ok", "generated": false, "publicApi": false, "lines": 10}
            ],
            "symbols": [
                {"key": "src/a.ts#dead", "name": "dead", "kind": "function", "file": "src/a.ts", "span": {"start": 0, "end": 40, "line": 1, "column": 1}, "exported": true, "entry": false, "publicApi": false, "generated": false, "typeOnly": false, "lines": 5},
                {"key": "src/b.ts#live", "name": "live", "kind": "function", "file": "src/b.ts", "span": {"start": 0, "end": 40, "line": 1, "column": 1}, "exported": true, "entry": false, "publicApi": false, "generated": false, "typeOnly": false, "lines": 5}
            ],
            "modules": [],
            "entries": [],
            "edges": [],
            "sccs": [],
            "live": ["src/b.ts#live"],
            "candidates": ["src/a.ts#dead"],
            "unusedFiles": [],
            "internalOnly": [],
            "witnesses": [],
            "proofs": [],
            "unknowns": [],
            "diagnostics": [],
            "graphHash": "blake3:11"
        }))
        .expect("fixture snapshot")
    }

    fn duplication(instances: Vec<(&str, u32, u32)>) -> shrike_clones::DuplicationReport {
        shrike_clones::DuplicationReport {
            schema_version: DEFAULT_REPORT_SCHEMA_VERSION.into(),
            graph_hash: "blake3:11".into(),
            options: shrike_clones::OptionsRecord {
                mode: "mild".into(),
                near: false,
                min_lines: 1,
                min_tokens: 1,
                max_groups: 100,
            },
            summary: shrike_clones::DuplicationSummary::default(),
            clone_groups: vec![shrike_clones::CloneGroup {
                id: "dup:0123456789abcdef".into(),
                lines: 5,
                tokens: 40,
                family: "fam:0123456789abcdef".into(),
                instances: instances
                    .into_iter()
                    .map(|(file, start, end)| shrike_clones::CloneInstance {
                        file: file.into(),
                        start_line: 1,
                        end_line: 5,
                        start,
                        end,
                    })
                    .collect(),
            }],
            diagnostics: Vec::new(),
        }
    }

    #[test]
    fn dead_clone_instance_becomes_delete_candidate() {
        let report = duplication(vec![("src/a.ts", 0, 40), ("src/b.ts", 0, 40)]);
        let projection =
            project_with_duplicates(&two_file_snapshot(), &CleanupOptions::default(), &report);
        let candidate = projection
            .candidates
            .iter()
            .find(|candidate| candidate.action == "delete-dead-instance")
            .expect("duplicate candidate");
        assert_eq!(candidate.subject, "src/a.ts#dead");
        assert_eq!(candidate.kind, CleanupKind::DuplicateCode);
        assert_eq!(candidate.confidence, Confidence::Proven);
    }

    #[test]
    fn clone_inside_a_dead_symbol_is_subsumed_by_deletion() {
        let report = duplication(vec![("src/a.ts", 0, 20), ("src/a.ts", 20, 40)]);
        let projection =
            project_with_duplicates(&two_file_snapshot(), &CleanupOptions::default(), &report);
        assert!(
            !projection
                .candidates
                .iter()
                .any(|candidate| candidate.kind == CleanupKind::DuplicateCode),
            "a clone entirely inside a dead symbol must not create a second candidate"
        );
    }

    #[test]
    fn multiple_dead_clone_instances_wait_for_the_deletion() {
        let mut snapshot = two_file_snapshot();
        snapshot.candidates.clear();
        snapshot.unused_files = vec!["src/a.ts".into(), "src/b.ts".into()];
        let report = duplication(vec![
            ("src/a.ts", 0, 20),
            ("src/b.ts", 0, 20),
            ("src/c.ts", 0, 20),
        ]);
        let projection = project_with_duplicates(&snapshot, &CleanupOptions::default(), &report);
        assert!(
            !projection
                .candidates
                .iter()
                .any(|candidate| candidate.kind == CleanupKind::DuplicateCode),
            "an ambiguous dead/live split must wait for the deletion"
        );
    }

    #[test]
    fn live_clone_is_probable_merge_only() {
        let mut snapshot = two_file_snapshot();
        snapshot.candidates.clear();
        snapshot.live.push("src/a.ts#dead".into());
        let report = duplication(vec![("src/a.ts", 0, 40), ("src/b.ts", 0, 40)]);
        let projection = project_with_duplicates(&snapshot, &CleanupOptions::default(), &report);
        let candidate = projection
            .candidates
            .iter()
            .find(|candidate| candidate.kind == CleanupKind::DuplicateCode)
            .expect("duplicate candidate");
        assert_eq!(candidate.action, "merge-duplicate");
        assert_eq!(candidate.confidence, Confidence::Probable);
    }

    #[test]
    fn clone_touching_public_api_is_merge_only() {
        let mut snapshot = two_file_snapshot();
        snapshot
            .files
            .iter_mut()
            .find(|file| file.path == "src/b.ts")
            .expect("public file")
            .public_api = true;
        let report = duplication(vec![("src/a.ts", 0, 40), ("src/b.ts", 0, 40)]);
        let projection = project_with_duplicates(&snapshot, &CleanupOptions::default(), &report);
        assert!(
            !projection
                .candidates
                .iter()
                .any(|candidate| candidate.action == "delete-dead-instance"),
            "a clone that reaches public API must not authorize a deletion"
        );
        let candidate = projection
            .candidates
            .iter()
            .find(|candidate| candidate.kind == CleanupKind::DuplicateCode)
            .expect("merge candidate");
        assert_eq!(candidate.action, "merge-duplicate");
        assert!(candidate.risk.public_api);
    }

    #[test]
    fn duplicate_projection_is_deterministic() {
        let report = duplication(vec![("src/a.ts", 0, 40), ("src/b.ts", 0, 40)]);
        let first = serde_json::to_vec(&project_with_duplicates(
            &two_file_snapshot(),
            &CleanupOptions::default(),
            &report,
        ))
        .unwrap();
        let second = serde_json::to_vec(&project_with_duplicates(
            &two_file_snapshot(),
            &CleanupOptions::default(),
            &report,
        ))
        .unwrap();
        assert_eq!(first, second);
    }

    fn test_impact_snapshot() -> GraphSnapshot {
        serde_json::from_value(serde_json::json!({
            "schemaVersion": "1.0",
            "protocolVersion": "1.0",
            "toolVersion": "0.0.0",
            "configHash": "blake3:00",
            "resolverHash": "blake3:00",
            "files": [
                {"path": "src/a.ts", "contentHash": "blake3:00", "moduleKind": "esm", "parseStatus": "ok", "generated": false, "publicApi": false, "lines": 10},
                {"path": "src/barrel.ts", "contentHash": "blake3:00", "moduleKind": "esm", "parseStatus": "ok", "generated": false, "publicApi": false, "lines": 10},
                {"path": "src/a.test.ts", "contentHash": "blake3:00", "moduleKind": "esm", "parseStatus": "ok", "generated": false, "publicApi": false, "lines": 10},
                {"path": "src/unrelated.test.ts", "contentHash": "blake3:00", "moduleKind": "esm", "parseStatus": "ok", "generated": false, "publicApi": false, "lines": 10}
            ],
            "symbols": [
                {"key": "src/a.ts#dead", "name": "dead", "kind": "function", "file": "src/a.ts", "span": {"start": 0, "end": 10, "line": 1, "column": 1}, "exported": true, "entry": false, "publicApi": false, "generated": false, "typeOnly": false, "lines": 2},
                {"key": "src/barrel.ts#re-export", "name": "re-export", "kind": "re-export", "file": "src/barrel.ts", "span": {"start": 0, "end": 10, "line": 1, "column": 1}, "exported": true, "entry": false, "publicApi": false, "generated": false, "typeOnly": false, "lines": 1},
                {"key": "src/a.test.ts#test", "name": "test", "kind": "function", "file": "src/a.test.ts", "span": {"start": 0, "end": 10, "line": 1, "column": 1}, "exported": false, "entry": true, "publicApi": false, "generated": false, "typeOnly": false, "lines": 2},
                {"key": "src/unrelated.test.ts#test", "name": "test", "kind": "function", "file": "src/unrelated.test.ts", "span": {"start": 0, "end": 10, "line": 1, "column": 1}, "exported": false, "entry": true, "publicApi": false, "generated": false, "typeOnly": false, "lines": 2}
            ],
            "modules": [],
            "entries": [],
            "edges": [
                {"source": "src/barrel.ts#re-export", "target": "src/a.ts#dead", "kind": "re-export", "certainty": "certain", "file": "src/barrel.ts", "span": {"start": 0, "end": 10, "line": 1, "column": 1}},
                {"source": "src/a.test.ts#test", "target": "src/barrel.ts#re-export", "kind": "import", "certainty": "certain", "file": "src/a.test.ts", "span": {"start": 0, "end": 10, "line": 1, "column": 1}}
            ],
            "sccs": [],
            "live": ["src/a.test.ts#test", "src/unrelated.test.ts#test", "src/barrel.ts#re-export"],
            "candidates": ["src/a.ts#dead"],
            "unusedFiles": [],
            "internalOnly": [],
            "witnesses": [],
            "proofs": [],
            "unknowns": [],
            "diagnostics": [],
            "graphHash": "blake3:11"
        }))
        .expect("fixture snapshot")
    }

    #[test]
    fn verification_plan_selects_tests_through_reverse_dependencies() {
        let projection = project(&test_impact_snapshot(), &CleanupOptions::default());
        let candidate = projection
            .candidates
            .iter()
            .find(|candidate| candidate.subject == "src/a.ts#dead")
            .expect("candidate");
        assert_eq!(
            candidate.verification.tests,
            vec!["src/a.test.ts".to_string()]
        );
    }

    #[test]
    fn verification_plan_selects_tests_in_the_same_cycle() {
        let mut snapshot = test_impact_snapshot();
        snapshot.candidates.push("src/barrel.ts#re-export".into());
        snapshot.live.retain(|key| key != "src/barrel.ts#re-export");
        // The only link between the candidate and the test is the cycle.
        snapshot
            .edges
            .retain(|edge| edge.source != "src/barrel.ts#re-export");
        snapshot.sccs = vec![vec![
            "src/a.ts#dead".into(),
            "src/barrel.ts#re-export".into(),
        ]];
        let projection = project(&snapshot, &CleanupOptions::default());
        let candidate = projection
            .candidates
            .iter()
            .find(|candidate| candidate.subject == "src/a.ts#dead")
            .expect("candidate");
        assert_eq!(
            candidate.verification.tests,
            vec!["src/a.test.ts".to_string()]
        );
    }

    #[test]
    fn cleanup_defaults_match_the_schema() {
        let schema: serde_json::Value =
            serde_json::from_str(include_str!("../../../schemas/config.schema.json"))
                .expect("config schema");
        let defaults = &schema["$defs"]["cleanup"]["properties"];
        let options = CleanupOptions::default();
        assert_eq!(
            options.guard_and_go,
            defaults["guardAndGo"]["default"]
                .as_bool()
                .expect("guardAndGo default")
        );
        assert_eq!(
            options.require_removal_assertion,
            defaults["requireRemovalAssertion"]["default"]
                .as_bool()
                .expect("requireRemovalAssertion default")
        );
        assert!(options.include_kinds.is_empty());
        assert!(options.exclude_kinds.is_empty());
        assert!(options.confidence_threshold.is_none());
    }
}
