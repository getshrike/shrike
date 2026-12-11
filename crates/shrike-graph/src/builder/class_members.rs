//! Unused class member diagnostics.
//!
//! This is a warning, never a deletion candidate: removing a member changes a
//! class contract, and Shrike's batch deletion model only removes whole
//! symbols. The parser has already abstained on ambient, abstract, decorated,
//! computed-name, index-signature, and escaping classes. The graph reports a
//! member only when the class itself is live and exported, is not public API,
//! and no project reference reads the member.
//!
//! Crediting is deliberately liberal. `this.x`, `super.x`, `ClassName.x`,
//! instance bindings, `new C().x`, `C.prototype.x`, destructuring, namespace
//! aliases, dynamic imports, and whole-object uses credit members. React
//! lifecycle names and runtime fields are credited in React projects, and
//! Next.js additionally credits `getInitialProps`. A subclass member that
//! shares a name with an ancestor member is credited because a base-class
//! reference can dispatch to it. Over-crediting can hide a finding; it can
//! never invent one.

use std::collections::{BTreeMap, BTreeSet};

use rayon::prelude::*;
use shrike_core::{Diagnostic, FastSet, TIMING_ENV, symbol_key};
use shrike_syntax::{
    ClassRecord, DynamicSpecifier, FileSummary, MemberAccess, ModuleRefs, ParseStatus,
};

use super::Builder;
use super::support::{AliasMap, NamespaceAliasMap, resolve_alias};

/// Methods React calls by convention on class components. Mirrors fallow
/// 3.45.0's lifecycle allowlist.
const REACT_LIFECYCLE_MEMBERS: &[&str] = &[
    "render",
    "componentDidMount",
    "componentDidUpdate",
    "componentWillUnmount",
    "shouldComponentUpdate",
    "getSnapshotBeforeUpdate",
    "getDerivedStateFromProps",
    "getDerivedStateFromError",
    "componentDidCatch",
    "componentWillMount",
    "componentWillReceiveProps",
    "componentWillUpdate",
    "UNSAFE_componentWillMount",
    "UNSAFE_componentWillReceiveProps",
    "UNSAFE_componentWillUpdate",
    "getChildContext",
    "contextType",
];

/// Fields React reads directly from a class component instance or constructor.
const REACT_RUNTIME_MEMBERS: &[&str] = &[
    "state",
    "props",
    "context",
    "refs",
    "contextType",
    "defaultProps",
    "propTypes",
];

#[derive(Default)]
struct ClassUsage {
    all: bool,
    members: BTreeSet<String>,
}

impl ClassUsage {
    fn credit_all(&mut self) {
        self.all = true;
    }

    fn credit(&mut self, member: &str) {
        self.members.insert(member.to_string());
    }
}

/// Resolution context shared by every reference walk in one detection pass.
struct ClassContext<'a> {
    aliases: &'a AliasMap,
    namespace_aliases: &'a NamespaceAliasMap,
    classes_by_file: &'a BTreeMap<String, Vec<String>>,
    class_keys: &'a BTreeSet<String>,
}

impl Builder<'_> {
    /// Warn about members of live exported classes that no project reference
    /// reads. `live` is the symbol-level reachable set; a dead class is already
    /// one deletion candidate, so its members are not reported separately.
    pub(super) fn detect_unused_class_members(
        &self,
        live: &FastSet<String>,
        aliases: &AliasMap,
        namespace_aliases: &NamespaceAliasMap,
    ) -> Vec<Diagnostic> {
        let timing = std::env::var_os(TIMING_ENV).is_some();
        let mut diagnostics = Vec::new();
        let summaries = self.summaries.clone();
        let class_keys = timed!(timing, "class_keys", self.class_keys());
        if class_keys.is_empty() {
            return diagnostics;
        }
        let bases = timed!(
            timing,
            "class_bases",
            self.class_base_keys(&class_keys, aliases)
        );
        let member_names = timed!(timing, "class_member_names", self.class_member_names());
        let classes_by_file = timed!(timing, "class_index", self.classes_by_file());
        let react = self.project_uses_react();
        let next = self.project_uses_next();
        let context = ClassContext {
            aliases,
            namespace_aliases,
            classes_by_file: &classes_by_file,
            class_keys: &class_keys,
        };
        let mut usage: BTreeMap<String, ClassUsage> = timed!(timing, "class_collect", {
            summaries
                .par_iter()
                .filter(|summary| summary.parse_status == ParseStatus::Ok)
                .map(|summary| {
                    let mut usage = BTreeMap::new();
                    let bindings = self.class_binding_keys(summary, &class_keys, aliases);
                    self.collect_class_refs(
                        &summary.path,
                        &summary.module_refs,
                        &bindings,
                        &context,
                        &mut usage,
                    );
                    for declaration in &summary.declarations {
                        self.collect_class_refs(
                            &summary.path,
                            &declaration.references,
                            &bindings,
                            &context,
                            &mut usage,
                        );
                    }
                    self.collect_dynamic_class_uses(
                        summary,
                        aliases,
                        &classes_by_file,
                        &class_keys,
                        &mut usage,
                    );
                    // A class value passed, returned, exported, or stored as
                    // data can be inspected by the receiver. Cross-file uses
                    // are not visible to the parser's same-file escape
                    // analysis, so the summary records every unsafe value use
                    // and the graph resolves it here.
                    for name in &summary.class_value_escapes {
                        let Some(key) = self.resolve_class_object_key(&summary.path, name) else {
                            continue;
                        };
                        let key = resolve_alias(aliases, &key);
                        if class_keys.contains(key.as_ref()) {
                            usage.entry(key.into_owned()).or_default().credit_all();
                        }
                    }
                    for class in &summary.classes {
                        let key = class_key(&summary.path, class);
                        let entry = usage.entry(key).or_default();
                        for name in class
                            .self_instance_reads
                            .iter()
                            .chain(&class.self_static_reads)
                            .chain(&class.class_static_reads)
                        {
                            entry.credit(name);
                        }
                        // `super.x` reads a base member, but crediting the same
                        // name on the subclass is conservative and covers
                        // overrides.
                        for name in &class.super_reads {
                            entry.credit(name);
                        }
                        if react {
                            for name in REACT_LIFECYCLE_MEMBERS {
                                entry.credit(name);
                            }
                            for name in REACT_RUNTIME_MEMBERS {
                                entry.credit(name);
                            }
                        }
                        if next {
                            entry.credit("getInitialProps");
                        }
                    }
                    for binding in &summary.class_bindings {
                        if !binding.escaped {
                            continue;
                        }
                        let Some(key) =
                            self.resolve_class_binding(summary, binding, &class_keys, aliases)
                        else {
                            continue;
                        };
                        usage.entry(key).or_default().credit_all();
                    }
                    usage
                })
                .reduce(BTreeMap::new, merge_class_usage)
        });

        // A `super.x` call in a subclass reads a member declared on the base.
        timed!(timing, "class_base_credits", {
            for summary in summaries.iter() {
                for class in &summary.classes {
                    let key = class_key(&summary.path, class);
                    let Some(base) = bases.get(&key) else {
                        continue;
                    };
                    for name in &class.super_reads {
                        usage.entry(base.clone()).or_default().credit(name);
                    }
                }
            }
        });

        let opaque_files = self.file_scope_opaque_files();
        timed!(timing, "class_report", {
            for summary in summaries.iter() {
                if summary.parse_status != ParseStatus::Ok
                    || summary.module_kind == "dts"
                    || summary.classes.is_empty()
                    || opaque_files.contains(&summary.path)
                    || self
                        .file_generated
                        .get(&summary.path)
                        .copied()
                        .unwrap_or(false)
                {
                    continue;
                }
                for class in &summary.classes {
                    if class.ambient || class.abstract_ || class.decorated || class.opaque {
                        continue;
                    }
                    if class.extends_member && !class.extends.as_deref().is_some_and(is_react_base)
                    {
                        // A non-React member-expression base can call any member
                        // through an inherited method. Stay out of it.
                        continue;
                    }
                    if summary
                        .classes
                        .iter()
                        .filter(|other| other.name == class.name)
                        .count()
                        > 1
                    {
                        continue;
                    }
                    let key = class_key(&summary.path, class);
                    if !live.contains(&key) {
                        continue;
                    }
                    let Some(index) = self.symbol_index.get(&key) else {
                        continue;
                    };
                    let symbol = &self.symbols[*index];
                    if !symbol.exported || symbol.entry || symbol.public_api || symbol.generated {
                        continue;
                    }
                    let inherited = inherited_member_names(&key, &bases, &member_names);
                    let entry = usage.get(&key);
                    if entry.is_some_and(|entry| entry.all) {
                        continue;
                    }
                    for member in &class.members {
                        if !reportable_member(member) {
                            continue;
                        }
                        if entry.is_some_and(|entry| entry.members.contains(&member.name)) {
                            continue;
                        }
                        if inherited.contains(&member.name) {
                            continue;
                        }
                        diagnostics.push({
                            let mut diagnostic = Diagnostic::warning(shrike_core::DiagnosticCategory::Types, true, "unused_class_member",
                                format!(
                                    "`{}` declares class member `{}` but no project reference reads it",
                                    class.name, member.name
                                ),
                            )
                            .in_file(&summary.path)
                            .at(member.span);
                            // Public members change an exported class contract
                            // and stay advisory. A private member with a known
                            // declaration span is safe for `clean --members`.
                            if member.is_private
                                && let Some(span) = member.declaration_span {
                                    diagnostic = diagnostic.removing(span);
                                }
                            diagnostic
                        });
                    }
                }
            }
        });
        diagnostics
    }

    fn collect_class_refs(
        &self,
        path: &str,
        refs: &ModuleRefs,
        bindings: &BTreeMap<String, Vec<String>>,
        context: &ClassContext<'_>,
        usage: &mut BTreeMap<String, ClassUsage>,
    ) {
        for member in &refs.members {
            // A binding name can be declared in several scopes. The parser
            // does not resolve shadowing, so credit every class bound under
            // that name rather than letting the last declaration win.
            if let Some(keys) = bindings.get(&member.object) {
                for key in keys {
                    credit_class_member(usage.entry(key.clone()).or_default(), member);
                }
                continue;
            }
            // A namespace import has no local symbol key, so resolve it before
            // the object-key lookup that would otherwise stop the loop.
            if let Some(targets) = self
                .namespaces
                .get(path)
                .and_then(|map| map.get(&member.object))
            {
                for target in targets {
                    match &member.property {
                        Some(property) => {
                            if let Some(target_key) = self.resolve_export(target, property) {
                                let target_key = resolve_alias(context.aliases, &target_key);
                                if context.class_keys.contains(target_key.as_ref()) {
                                    usage
                                        .entry(target_key.into_owned())
                                        .or_default()
                                        .credit_all();
                                }
                            }
                        }
                        None => credit_all_in_file(target, context.classes_by_file, usage),
                    }
                }
                continue;
            }
            let Some(key) = self.resolve_class_object_key(path, &member.object) else {
                continue;
            };
            let key = resolve_alias(context.aliases, &key);
            if context.class_keys.contains(key.as_ref()) {
                credit_class_member(usage.entry(key.into_owned()).or_default(), member);
                continue;
            }
            if let Some(targets) = context.namespace_aliases.get(key.as_ref()) {
                for target in targets {
                    credit_all_in_file(target, context.classes_by_file, usage);
                }
            }
        }
    }

    /// A literal dynamic import can reach a class without leaving a static
    /// import binding. Its `imported` list is precise when the parser proved a
    /// destructure or member use; otherwise the whole target module is widened.
    /// Either way every reached class is credited whole: the binding that
    /// receives the constructor is not tracked through dynamic imports.
    fn collect_dynamic_class_uses(
        &self,
        summary: &FileSummary,
        aliases: &AliasMap,
        classes_by_file: &BTreeMap<String, Vec<String>>,
        class_keys: &BTreeSet<String>,
        usage: &mut BTreeMap<String, ClassUsage>,
    ) {
        for dynamic in &summary.dynamic {
            let DynamicSpecifier::Literal(specifier) = &dynamic.specifier else {
                continue;
            };
            let resolution = self.resolver.resolve(&summary.path, specifier);
            let Some(target) = resolution.target else {
                continue;
            };
            match &dynamic.imported {
                Some(names) => {
                    for name in names {
                        if let Some(key) = self.resolve_export(&target, name) {
                            let key = resolve_alias(aliases, &key);
                            if class_keys.contains(key.as_ref()) {
                                usage.entry(key.into_owned()).or_default().credit_all();
                            }
                        }
                    }
                }
                None => credit_all_in_file(&target, classes_by_file, usage),
            }
        }
    }

    fn resolve_class_binding(
        &self,
        summary: &FileSummary,
        binding: &shrike_syntax::ClassBindingRecord,
        class_keys: &BTreeSet<String>,
        aliases: &AliasMap,
    ) -> Option<String> {
        let key = self.local_or_imported(&summary.path, &binding.class)?;
        let key = resolve_alias(aliases, &key);
        class_keys.contains(key.as_ref()).then(|| key.into_owned())
    }

    fn class_binding_keys(
        &self,
        summary: &FileSummary,
        class_keys: &BTreeSet<String>,
        aliases: &AliasMap,
    ) -> BTreeMap<String, Vec<String>> {
        let mut bindings: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for binding in &summary.class_bindings {
            if let Some(key) = self.resolve_class_binding(summary, binding, class_keys, aliases) {
                let keys = bindings.entry(binding.binding.clone()).or_default();
                if !keys.contains(&key) {
                    keys.push(key);
                }
            }
        }
        bindings
    }

    fn resolve_class_object_key(&self, path: &str, name: &str) -> Option<String> {
        if let Some(key) = self.local_or_imported(path, name) {
            return Some(key);
        }
        // A same-file `export * as ns` alias is not a local binding, but its
        // exported name can still be used inside the module.
        self.exports
            .get(path)
            .and_then(|map| map.get(name))
            .cloned()
    }

    fn class_keys(&self) -> BTreeSet<String> {
        let mut keys = BTreeSet::new();
        for summary in self.summaries.iter() {
            for class in &summary.classes {
                keys.insert(class_key(&summary.path, class));
            }
        }
        keys
    }

    fn class_member_names(&self) -> BTreeMap<String, BTreeSet<String>> {
        let mut names = BTreeMap::new();
        for summary in self.summaries.iter() {
            for class in &summary.classes {
                names.insert(
                    class_key(&summary.path, class),
                    class
                        .members
                        .iter()
                        .map(|member| member.name.clone())
                        .collect(),
                );
            }
        }
        names
    }

    fn classes_by_file(&self) -> BTreeMap<String, Vec<String>> {
        let mut classes = BTreeMap::new();
        for summary in self.summaries.iter() {
            let keys: Vec<String> = summary
                .classes
                .iter()
                .map(|class| class_key(&summary.path, class))
                .collect();
            if !keys.is_empty() {
                classes.insert(summary.path.clone(), keys);
            }
        }
        classes
    }

    fn class_base_keys(
        &self,
        class_keys: &BTreeSet<String>,
        aliases: &AliasMap,
    ) -> BTreeMap<String, String> {
        let mut bases = BTreeMap::new();
        for summary in self.summaries.iter() {
            for class in &summary.classes {
                let Some(extends) = &class.extends else {
                    continue;
                };
                if class.extends_member && !is_react_base(extends) {
                    continue;
                }
                let Some(key) = self.local_or_imported(&summary.path, extends) else {
                    continue;
                };
                let key = resolve_alias(aliases, &key);
                if class_keys.contains(key.as_ref()) {
                    bases.insert(class_key(&summary.path, class), key.into_owned());
                }
            }
        }
        bases
    }
}

fn class_key(path: &str, class: &ClassRecord) -> String {
    if class.default {
        symbol_key(path, "default")
    } else {
        symbol_key(path, &class.name)
    }
}

fn reportable_member(member: &shrike_syntax::ClassMemberRecord) -> bool {
    !member.is_protected
        && !member.is_abstract
        && !member.is_declare
        && !member.is_override
        && !member.decorated
}

fn credit_class_member(entry: &mut ClassUsage, member: &MemberAccess) {
    match &member.property {
        Some(property) if property != "prototype" => entry.credit(property),
        Some(_) => {}
        None => entry.credit_all(),
    }
}

fn inherited_member_names(
    key: &str,
    bases: &BTreeMap<String, String>,
    member_names: &BTreeMap<String, BTreeSet<String>>,
) -> BTreeSet<String> {
    let mut inherited = BTreeSet::new();
    let mut current = bases.get(key);
    let mut seen = BTreeSet::new();
    while let Some(base) = current {
        if !seen.insert(base.clone()) {
            break;
        }
        if let Some(names) = member_names.get(base) {
            inherited.extend(names.iter().cloned());
        }
        current = bases.get(base);
    }
    inherited
}

/// Merge per-file usage maps from the parallel scan. Credits are monotonic, so
/// the merged result is independent of the order the files were processed in.
fn merge_class_usage(
    mut left: BTreeMap<String, ClassUsage>,
    right: BTreeMap<String, ClassUsage>,
) -> BTreeMap<String, ClassUsage> {
    for (key, usage) in right {
        let entry = left.entry(key).or_default();
        entry.all |= usage.all;
        entry.members.extend(usage.members);
    }
    left
}

fn credit_all_in_file(
    file: &str,
    classes_by_file: &BTreeMap<String, Vec<String>>,
    usage: &mut BTreeMap<String, ClassUsage>,
) {
    if let Some(keys) = classes_by_file.get(file) {
        for key in keys {
            usage.entry(key.clone()).or_default().credit_all();
        }
    }
}

/// `React.Component`, `React.PureComponent`, and equivalent aliases. A plain
/// `Component` heritage is handled as an ordinary identifier base.
fn is_react_base(extends: &str) -> bool {
    extends
        .rsplit('.')
        .next()
        .is_some_and(|name| matches!(name, "Component" | "PureComponent"))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use shrike_core::{Diagnostic, EngineConfig};
    use tempfile::tempdir;

    use crate::discovery::analyze_paths;
    use crate::types::GraphSnapshot;

    fn snapshot(files: &[(&str, &str)]) -> GraphSnapshot {
        let directory = tempdir().expect("tempdir");
        for (path, content) in files {
            let full = directory.path().join(path);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).expect("create parents");
            }
            fs::write(full, content).expect("write fixture");
        }
        let paths: Vec<String> = files.iter().map(|(path, _)| (*path).to_string()).collect();
        analyze_paths(directory.path(), &EngineConfig::default(), &paths)
    }

    fn class_diagnostics(snapshot: &GraphSnapshot) -> Vec<&Diagnostic> {
        snapshot
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code == "unused_class_member")
            .collect()
    }

    fn package() -> &'static str {
        r#"{"name":"probe","private":true,"main":"src/index.ts"}"#
    }

    fn react_package() -> &'static str {
        r#"{"name":"probe","private":true,"main":"src/index.ts","dependencies":{"react":"^19.0.0"}}"#
    }

    #[test]
    fn reports_unused_members_on_a_live_exported_class() {
        let snapshot = snapshot(&[
            ("package.json", package()),
            (
                "src/counter.ts",
                r#"
export class Counter {
  value = 0;
  increment() { this.value += 1; }
  reset() { this.value = 0; }
  dead() {}
}
"#,
            ),
            (
                "src/index.ts",
                r#"
import { Counter } from "./counter";
const counter = new Counter();
counter.increment();
export const value = counter.value;
"#,
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert_eq!(findings.len(), 2, "{findings:?}");
        assert!(
            findings
                .iter()
                .any(|finding| finding.message.contains("`reset`"))
        );
        assert!(
            findings
                .iter()
                .any(|finding| finding.message.contains("`dead`"))
        );
        assert_eq!(findings[0].span.map(|span| span.line), Some(5));
    }

    #[test]
    fn credits_members_through_a_function_local_instance() {
        let snapshot = snapshot(&[
            ("package.json", package()),
            (
                "src/reader.ts",
                r#"
export class Reader {
  push(chunk: string) { return chunk; }
  unused() {}
}
"#,
            ),
            (
                "src/index.ts",
                r#"
import { Reader } from "./reader";
export function start(input: { on(event: string, handler: () => void): void }) {
  const reader = new Reader();
  input.on("data", () => {
    reader.push("x");
  });
}
"#,
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert_eq!(findings.len(), 1, "{findings:?}");
        assert!(findings[0].message.contains("`unused`"));
    }

    /// Finite model of binding-name reuse: 1–4 function scopes each bind the
    /// same local name to a different class, in declaration order and
    /// reversed. Every `used` member must be credited in every arrangement;
    /// only the `dead` members are reported.
    #[test]
    fn every_reused_class_binding_name_keeps_its_own_credits() {
        for count in 1..=4 {
            for reverse in [false, true] {
                let mut order: Vec<usize> = (0..count).collect();
                if reverse {
                    order.reverse();
                }
                let mut files: Vec<(String, String)> =
                    vec![("package.json".to_string(), package().to_string())];
                for index in 0..count {
                    files.push((
                        format!("src/class-{index}.ts"),
                        format!(
                            "export class Class{index} {{\n  used{index}() {{}}\n  dead{index}() {{}}\n}}\n"
                        ),
                    ));
                }
                let mut consumer = String::new();
                for index in 0..count {
                    consumer.push_str(&format!(
                        "import {{ Class{index} }} from \"./class-{index}\";\n"
                    ));
                }
                consumer.push('\n');
                for index in &order {
                    consumer.push_str(&format!(
                        "export function use{index}() {{\n  const item = new Class{index}();\n  item.used{index}();\n}}\n"
                    ));
                }
                files.push(("src/index.ts".to_string(), consumer));
                let files: Vec<(&str, &str)> = files
                    .iter()
                    .map(|(path, source)| (path.as_str(), source.as_str()))
                    .collect();
                let snapshot = snapshot(&files);
                let findings = class_diagnostics(&snapshot);
                assert_eq!(findings.len(), count, "{count} {reverse}: {findings:?}");
                for index in 0..count {
                    assert!(
                        findings
                            .iter()
                            .any(|finding| finding.message.contains(&format!("`dead{index}`"))),
                        "{count} {reverse}: missing dead{index}: {findings:?}"
                    );
                    assert!(
                        !findings
                            .iter()
                            .any(|finding| finding.message.contains(&format!("`used{index}`"))),
                        "{count} {reverse}: used{index} was reported: {findings:?}"
                    );
                }
            }
        }
    }

    /// Finite model of receiver forms. Every form that the collector can
    /// resolve must credit the read member and report only the dead one. A
    /// form it cannot resolve must abstain (zero findings) rather than report
    /// the read member. The read member `push` is never reported in any case.
    #[test]
    fn every_receiver_form_credits_or_conservatively_abstains() {
        const CASES: &[(&str, &str, usize)] = &[
            (
                "direct",
                "const widget = new Widget();\nwidget.push(\"x\");\n",
                1,
            ),
            (
                "optional",
                "const widget = new Widget();\nwidget?.push(\"x\");\n",
                1,
            ),
            (
                "computed",
                "const widget = new Widget();\nwidget[\"push\"](\"x\");\n",
                1,
            ),
            (
                "methodref",
                "const widget = new Widget();\nconst visit = widget.push;\nvisit(\"x\");\n",
                1,
            ),
            (
                "parameter",
                "export function read(widget: Widget) {\n  widget.push(\"x\");\n}\n",
                1,
            ),
            (
                "let",
                "let widget = new Widget();\nwidget.push(\"x\");\n",
                1,
            ),
            (
                "var",
                "var widget = new Widget();\nwidget.push(\"x\");\n",
                1,
            ),
            (
                "nested",
                "function outer() {\n  const widget = new Widget();\n  return () => widget.push(\"x\");\n}\nouter();\n",
                1,
            ),
            (
                "destructured",
                "const { push } = new Widget();\npush(\"x\");\n",
                1,
            ),
            ("prototype", "Widget.prototype.push(\"x\");\n", 1),
            (
                "array",
                "const [widget] = [new Widget()];\nwidget.push(\"x\");\n",
                1,
            ),
            (
                "array_second",
                "const [, second] = [0, new Widget()];\nsecond.push(\"x\");\n",
                1,
            ),
            (
                "nested_array",
                "const [[widget]] = [[new Widget()]];\nwidget.push(\"x\");\n",
                1,
            ),
            (
                "alias",
                "const widget = new Widget();\nconst alias = widget;\nalias.push(\"x\");\n",
                0,
            ),
            (
                "paren",
                "const widget = new Widget();\n(widget).push(\"x\");\n",
                0,
            ),
            (
                "nonnull",
                "const widget = new Widget();\nwidget!.push(\"x\");\n",
                0,
            ),
            (
                "field",
                "class Host {\n  widget = new Widget();\n  run() { this.widget.push(\"x\"); }\n}\nnew Host().run();\n",
                0,
            ),
            (
                "reassign",
                "let widget = new Widget();\nwidget = new Widget();\nwidget.push(\"x\");\n",
                0,
            ),
        ];
        let mut files: Vec<(String, String)> =
            vec![("package.json".to_string(), package().to_string())];
        let mut imports = String::new();
        let mut names = Vec::new();
        for (name, body, _) in CASES {
            files.push((
                format!("src/{name}.ts"),
                format!(
                    "export class Widget {{\n  push(value: string) {{ return value; }}\n  dead() {{}}\n}}\n{body}"
                ),
            ));
            imports.push_str(&format!(
                "import {{ Widget as Case{} }} from \"./{name}\";\n",
                to_pascal(name)
            ));
            names.push(format!("Case{}.name", to_pascal(name)));
        }
        files.push((
            "src/index.ts".to_string(),
            format!(
                "{imports}export function names() {{\n  return [{}];\n}}\n",
                names.join(", ")
            ),
        ));
        let borrowed: Vec<(&str, &str)> = files
            .iter()
            .map(|(path, content)| (path.as_str(), content.as_str()))
            .collect();
        let snapshot = snapshot(&borrowed);
        let findings = class_diagnostics(&snapshot);
        for (name, _, expected) in CASES {
            let file = format!("src/{name}.ts");
            let for_file: Vec<_> = findings
                .iter()
                .filter(|finding| finding.file.as_deref() == Some(file.as_str()))
                .collect();
            assert_eq!(
                for_file.len(),
                *expected,
                "{name}: {for_file:?}; all: {findings:?}"
            );
            assert!(
                !findings.iter().any(|finding| {
                    finding.file.as_deref() == Some(file.as_str())
                        && finding.message.contains("`push`")
                }),
                "{name} reported the read member: {findings:?}"
            );
            if *expected == 1 {
                assert!(
                    for_file[0].message.contains("`dead`"),
                    "{name}: {for_file:?}"
                );
            }
        }
    }

    fn to_pascal(name: &str) -> String {
        name.split('_')
            .map(|part| {
                let mut chars = part.chars();
                match chars.next() {
                    Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                    None => String::new(),
                }
            })
            .collect()
    }

    #[test]
    fn credits_new_and_prototype_accesses() {
        let snapshot = snapshot(&[
            ("package.json", package()),
            (
                "src/direct.ts",
                r#"
export class Direct {
  byNew() {}
  byPrototype() {}
  unused() {}
}
"#,
            ),
            (
                "src/index.ts",
                r#"
import { Direct } from "./direct";
new Direct().byNew();
Direct.prototype.byPrototype();
"#,
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert_eq!(findings.len(), 1, "{findings:?}");
        assert!(findings[0].message.contains("`unused`"));
    }

    #[test]
    fn abstains_when_a_class_value_escapes_in_another_file() {
        let snapshot = snapshot(&[
            ("package.json", package()),
            (
                "src/widget.ts",
                r#"
export class Widget {
  used() {}
  dead() {}
}
"#,
            ),
            (
                "src/index.ts",
                r#"
import { Widget } from "./widget";
console.log(Widget);
new Widget().used();
"#,
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert!(findings.is_empty(), "{findings:?}");
    }

    #[test]
    fn credits_destructured_instance_reads() {
        let snapshot = snapshot(&[
            ("package.json", package()),
            (
                "src/widget.ts",
                r#"
export class Widget {
  used = 1;
  dead = 2;
}
"#,
            ),
            (
                "src/index.ts",
                r#"
import { Widget } from "./widget";
const { used } = new Widget();
export const value = used;
export function read(widget: Widget) {
  const { used: fromParameter } = widget;
  return fromParameter;
}
"#,
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert_eq!(findings.len(), 1, "{findings:?}");
        assert!(findings[0].message.contains("`dead`"));
    }

    #[test]
    fn credits_namespace_accesses() {
        let snapshot = snapshot(&[
            ("package.json", package()),
            (
                "src/widget.ts",
                r#"
export class Widget {
  used() {}
  dead() {}
}
"#,
            ),
            (
                "src/index.ts",
                r#"
import * as ns from "./widget";
new ns.Widget().used();
"#,
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert!(findings.is_empty(), "{findings:?}");
    }

    #[test]
    fn credits_super_reads_and_inherited_names() {
        let snapshot = snapshot(&[
            ("package.json", package()),
            (
                "src/base.ts",
                r#"
export class Base {
  fromSuper() { return 1; }
  shared() { return 2; }
}
"#,
            ),
            (
                "src/sub.ts",
                r#"
import { Base } from "./base";
export class Sub extends Base {
  call() { return super.fromSuper(); }
  shared() { return 3; }
  dead() { return 4; }
}
"#,
            ),
            (
                "src/index.ts",
                "import { Sub } from \"./sub\";\nnew Sub().call();\n",
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert_eq!(findings.len(), 2, "{findings:?}");
        assert!(
            findings
                .iter()
                .any(|finding| finding.message.contains("`Base`")
                    && finding.message.contains("`shared`"))
        );
        assert!(
            findings
                .iter()
                .any(|finding| finding.message.contains("`Sub`")
                    && finding.message.contains("`dead`"))
        );
        assert!(
            !findings
                .iter()
                .any(|finding| finding.message.contains("`fromSuper`")),
            "a super read credits the base member: {findings:?}"
        );
        assert!(
            !findings
                .iter()
                .any(|finding| finding.message.contains("`Sub`")
                    && finding.message.contains("`shared`")),
            "a name shared with an ancestor is credited: {findings:?}"
        );
    }

    #[test]
    fn eval_blocks_class_member_diagnostics_in_its_file_only() {
        let snapshot = snapshot(&[
            ("package.json", package()),
            (
                "src/eval.ts",
                r#"
export class Dynamic {
  used() {}
  dead() {}
}
export function run() {
  return eval("1");
}
"#,
            ),
            (
                "src/plain.ts",
                r#"
export class Plain {
  used() {}
  dead() {}
}
"#,
            ),
            (
                "src/index.ts",
                r#"
import { Dynamic } from "./eval";
import { Plain } from "./plain";
new Dynamic().used();
new Plain().used();
"#,
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert!(
            !findings
                .iter()
                .any(|finding| finding.message.contains("`Dynamic`")),
            "eval blocks member diagnostics in its file: {findings:?}"
        );
        assert!(
            findings
                .iter()
                .any(|finding| finding.message.contains("`Plain`")
                    && finding.message.contains("`dead`")),
            "a sibling file without dynamic code still reports: {findings:?}"
        );
    }

    #[test]
    fn skips_ambient_decorated_abstract_opaque_and_non_reportable_members() {
        let snapshot = snapshot(&[
            ("package.json", package()),
            (
                "src/mixed.ts",
                r#"
function sealed(value: unknown) { return value; }

export class Live {
  used() {}
  dead() {}
  private secret() {}
  protected guarded() {}
  declare typed: string;
  #hidden() {}
}

@sealed
export class Decorated {
  dead() {}
}

export abstract class Abstract {
  dead() {}
}

export class Concrete extends Abstract {
  run() {}
}

export class Opaque {
  [key: string]: unknown;
  dead() {}
}

export declare class Ambient {
  dead: string;
}

export class Dead {
  dead() {}
}
"#,
            ),
            (
                "src/index.ts",
                r#"
import { Ambient, Concrete, Decorated, Live, Opaque } from "./mixed";
const live = new Live();
live.used();
new Decorated();
new Concrete().run();
new Opaque();
new Ambient();
"#,
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert_eq!(findings.len(), 3, "{findings:?}");
        let dead = findings
            .iter()
            .find(|finding| finding.message.contains("`dead`"))
            .expect("public unused member stays advisory");
        assert!(
            dead.message.contains("`Live`"),
            "the public unused member belongs to Live: {findings:?}"
        );
        assert!(
            dead.removal_span.is_none(),
            "a public member must stay advisory: {findings:?}"
        );
        for name in ["`secret`", "`#hidden`"] {
            let finding = findings
                .iter()
                .find(|finding| finding.message.contains(name))
                .unwrap_or_else(|| panic!("missing private member {name}: {findings:?}"));
            assert!(
                finding.removal_span.is_some(),
                "a private member carries an exact removal span: {findings:?}"
            );
        }
        assert!(
            !findings
                .iter()
                .any(|finding| finding.message.contains("`guarded`")
                    || finding.message.contains("`typed`")),
            "protected, ambient, and declared members stay advisory: {findings:?}"
        );
        assert!(
            snapshot
                .candidates
                .contains(&"src/mixed.ts#Dead".to_string()),
            "the dead class itself stays a deletion candidate: {:?}",
            snapshot.candidates
        );
    }

    /// A decorated class is instantiated or invoked by framework machinery
    /// (NestJS providers/controllers, Angular components, DI containers)
    /// that static references cannot see, so the class itself abstains
    /// from deletion candidates. A plain unused class in the same file
    /// stays a candidate (two-sided).
    #[test]
    fn decorated_classes_are_not_deletion_candidates() {
        let snapshot = snapshot(&[
            ("package.json", package()),
            (
                "src/services.ts",
                r#"
function Injectable() { return (target: unknown) => target; }

@Injectable()
export class ProviderService {
  run() { return 1; }
}

export class PlainService {
  run() { return 2; }
}

export const used = 1;
"#,
            ),
            (
                "src/index.ts",
                "import { used } from \"./services\";\nexport const entry = used;\n",
            ),
        ]);
        assert!(
            !snapshot
                .candidates
                .contains(&"src/services.ts#ProviderService".to_string()),
            "a decorated class abstains from candidates: {:?}",
            snapshot.candidates
        );
        assert!(
            snapshot
                .candidates
                .contains(&"src/services.ts#PlainService".to_string()),
            "a plain unused class stays a candidate: {:?}",
            snapshot.candidates
        );
    }

    #[test]
    fn skips_public_api_classes() {
        let snapshot = snapshot(&[
            (
                "package.json",
                r#"{"name":"probe","private":true,"main":"src/public.ts"}"#,
            ),
            (
                "src/public.ts",
                "export class Public { used() {} unused() {} }\n",
            ),
            (
                "src/index.ts",
                "import { Public } from \"./public\";\nnew Public().used();\n",
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert!(findings.is_empty(), "{findings:?}");
    }

    #[test]
    fn credits_next_initial_props() {
        let snapshot = snapshot(&[
            (
                "package.json",
                r#"{"name":"probe","private":true,"main":"src/index.ts","dependencies":{"next":"^16.0.0"}}"#,
            ),
            (
                "src/widget.ts",
                r#"
export class Widget {
  getInitialProps() { return {}; }
  render() { return null; }
  dead() {}
}
"#,
            ),
            (
                "src/index.ts",
                "import { Widget } from \"./widget\";\nnew Widget();\n",
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert_eq!(findings.len(), 1, "{findings:?}");
        assert!(findings[0].message.contains("`dead`"));
    }

    #[test]
    fn credits_react_lifecycle_and_runtime_members() {
        let snapshot = snapshot(&[
            ("package.json", react_package()),
            (
                "src/Widget.tsx",
                r#"
import React from "react";
export class Widget extends React.Component {
  state = { count: 0 };
  componentDidMount() {}
  render() { return <div>{this.state.count}</div>; }
  deadHandler() {}
}
"#,
            ),
            (
                "src/index.ts",
                "import { Widget } from \"./Widget\";\nnew Widget();\n",
            ),
        ]);
        let findings = class_diagnostics(&snapshot);
        assert_eq!(findings.len(), 1, "{findings:?}");
        assert!(findings[0].message.contains("`deadHandler`"));
    }
}
