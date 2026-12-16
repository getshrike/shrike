//! Deterministic AST scan for flag reads and literal guards.

use std::collections::{BTreeMap, BTreeSet};

use oxc_ast::ast::{
    BindingIdentifier, BindingPattern, BindingPatternKind, CallExpression,
    ComputedMemberExpression, ExportNamedDeclaration, Expression, IdentifierReference, IfStatement,
    PropertyKey, Statement, StaticMemberExpression, UnaryOperator, VariableDeclaration,
};
use oxc_ast_visit::Visit;
use oxc_ast_visit::walk;
use oxc_semantic::Scoping;
use oxc_span::{GetSpan, Span as OxcSpan};
use rayon::prelude::*;
use shrike_core::{FastMap, LineIndex, Span, fast_map};
use shrike_syntax::{VarKey, binding_key, path_segments, reference_key, static_string};

use crate::types::{
    FlagBranch, FlagInput, FlagReadSite, FlagRecord, FlagsDiagnostic, FlagsOptions, FlagsReport,
    FlagsSummary,
};

const CALL_PROVIDERS: &[(&str, &str)] = &[
    ("boolVariation", "launchdarkly"),
    ("stringVariation", "launchdarkly"),
    ("numberVariation", "launchdarkly"),
    ("jsonVariation", "launchdarkly"),
    ("variation", "launchdarkly"),
    ("useFeature", "growthbook"),
    ("getFeatureValue", "growthbook"),
    ("isFeatureEnabled", "unleash"),
    ("getVariant", "unleash"),
    ("hasFeature", "flagsmith"),
    ("getFeatureFlag", "posthog"),
    ("getTreatment", "split"),
    ("getFlag", "config"),
    ("isEnabled", "config"),
];

const FLAG_OBJECTS: &[&str] = &["flags", "featureFlags", "features"];

struct ReadFact {
    name: String,
    provider: &'static str,
    span: Span,
}

struct DeclarationFact {
    name: String,
    value: Option<bool>,
    exported: bool,
    key: VarKey,
    span: OxcSpan,
    internally_referenced: bool,
}

#[derive(Clone)]
struct Declaration {
    value: Option<bool>,
    exported: bool,
    internally_referenced: bool,
}

fn add_site(
    flags: &mut BTreeMap<String, FlagRecord>,
    name: &str,
    provider: &str,
    file: &str,
    span: Span,
) {
    let record = flags.entry(name.to_string()).or_insert_with(|| FlagRecord {
        name: name.to_string(),
        provider: provider.to_string(),
        state: "unknown".to_string(),
        read_sites: Vec::new(),
        retirement: Vec::new(),
        dynamic: false,
        branches: Vec::new(),
    });
    record.read_sites.push(FlagReadSite {
        file: file.to_string(),
        span,
        provider: provider.to_string(),
    });
}

fn boolean_literal(expression: &Expression<'_>) -> Option<bool> {
    match expression {
        Expression::BooleanLiteral(literal) => Some(literal.value),
        Expression::ParenthesizedExpression(paren) => boolean_literal(&paren.expression),
        _ => None,
    }
}

fn simple_binding<'a>(pattern: &'a BindingPattern<'a>) -> Option<&'a BindingIdentifier<'a>> {
    match &pattern.kind {
        BindingPatternKind::BindingIdentifier(identifier) => Some(identifier),
        _ => None,
    }
}

fn line_prefix_is_whitespace(source: &str, position: usize) -> bool {
    let start = source[..position].rfind('\n').map_or(0, |index| index + 1);
    source[start..position].chars().all(char::is_whitespace)
}

fn env_prefix_len(path: &[String]) -> Option<usize> {
    if path.len() >= 2 && path[0] == "process" && path[1] == "env" {
        Some(2)
    } else if path.len() >= 3 && path[0] == "import" && path[1] == "meta" && path[2] == "env" {
        Some(3)
    } else {
        None
    }
}

fn is_flag_object(name: &str) -> bool {
    FLAG_OBJECTS.contains(&name)
}

fn property_name<'a>(key: &'a PropertyKey<'a>) -> Option<&'a str> {
    match key {
        PropertyKey::StaticIdentifier(identifier) => Some(identifier.name.as_str()),
        PropertyKey::StringLiteral(literal) => Some(literal.value.as_str()),
        _ => None,
    }
}

/// The provider a destructuring initializer reads from, when the whole
/// initializer is a flag container (`process.env`, `import.meta.env`, or a
/// known flag object). A narrower path such as `process.env.NODE_ENV` is a
/// value, not a container.
fn container_provider(path: &[String]) -> Option<&'static str> {
    if env_prefix_len(path) == Some(path.len()) {
        Some("env")
    } else if path.last().is_some_and(|name| is_flag_object(name)) {
        Some("config")
    } else {
        None
    }
}

#[derive(Default)]
struct ExportCollector {
    declaration_spans: Vec<OxcSpan>,
    names: BTreeSet<String>,
}

impl<'a> Visit<'a> for ExportCollector {
    fn visit_export_named_declaration(&mut self, export: &ExportNamedDeclaration<'a>) {
        if let Some(declaration) = &export.declaration {
            self.declaration_spans.push(declaration.span());
        }
        for specifier in &export.specifiers {
            self.names.insert(specifier.local.name().to_string());
        }
        walk::walk_export_named_declaration(self, export);
    }
}

struct FactCollector<'s> {
    source: &'s str,
    index: &'s LineIndex,
    scoping: &'s Scoping,
    exported_spans: &'s [OxcSpan],
    exported_names: &'s BTreeSet<String>,
    reads: Vec<ReadFact>,
    declarations: Vec<DeclarationFact>,
    local_literals: BTreeMap<VarKey, (bool, Span)>,
    exported_keys: BTreeSet<VarKey>,
    references: BTreeMap<VarKey, Vec<OxcSpan>>,
    dynamic: bool,
}

impl FactCollector<'_> {
    fn add_read(&mut self, name: String, provider: &'static str, span: OxcSpan) {
        self.reads.push(ReadFact {
            name,
            provider,
            span: self.index.span(self.source, span.start, span.end),
        });
    }

    fn record_static_path(&mut self, path: &[String], span: OxcSpan) {
        if let Some(prefix_len) = env_prefix_len(path)
            && path.len() == prefix_len + 1
            && let Some(name) = path.last()
        {
            self.add_read(name.clone(), "env", span);
        }
        if path.len() >= 2
            && is_flag_object(&path[path.len() - 2])
            && let Some(name) = path.last()
        {
            self.add_read(name.clone(), "config", span);
        }
    }

    fn is_dynamic_container(&self, path: &[String]) -> bool {
        env_prefix_len(path).is_some_and(|prefix_len| path.len() == prefix_len)
            || path.last().is_some_and(|name| is_flag_object(name))
    }
}

impl<'a> Visit<'a> for FactCollector<'_> {
    fn visit_static_member_expression(&mut self, member: &StaticMemberExpression<'a>) {
        if let Some(mut path) = path_segments(&member.object) {
            path.push(member.property.name.to_string());
            self.record_static_path(&path, member.span);
        }
        walk::walk_static_member_expression(self, member);
    }

    fn visit_computed_member_expression(&mut self, member: &ComputedMemberExpression<'a>) {
        let object = path_segments(&member.object);
        if let Some(key) = static_string(&member.expression) {
            if let Some(mut path) = object {
                path.push(key);
                self.record_static_path(&path, member.span);
            }
        } else if let Some(path) = &object
            && self.is_dynamic_container(path)
        {
            self.dynamic = true;
        }
        walk::walk_computed_member_expression(self, member);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Some(path) = path_segments(&call.callee) {
            if path.len() >= 3
                && path[path.len() - 3] == "Deno"
                && path[path.len() - 2] == "env"
                && path[path.len() - 1] == "get"
            {
                match call
                    .arguments
                    .first()
                    .and_then(|argument| argument.as_expression().and_then(static_string))
                {
                    Some(name) => self.add_read(name, "deno", call.span),
                    None => self.dynamic = true,
                }
            }
            if let Some(last) = path.last()
                && let Some((_, provider)) =
                    CALL_PROVIDERS.iter().find(|(function, _)| function == last)
                && let Some(name) = call
                    .arguments
                    .first()
                    .and_then(|argument| argument.as_expression().and_then(static_string))
            {
                self.add_read(name, provider, call.span);
            }
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_variable_declaration(&mut self, declaration: &VariableDeclaration<'a>) {
        let line_prefix = line_prefix_is_whitespace(self.source, declaration.span.start as usize);
        for declarator in &declaration.declarations {
            if let Some(provider) = declarator
                .init
                .as_ref()
                .and_then(path_segments)
                .as_deref()
                .and_then(container_provider)
                && let BindingPatternKind::ObjectPattern(pattern) = &declarator.id.kind
            {
                for property in &pattern.properties {
                    match property_name(&property.key) {
                        Some(name) => {
                            self.add_read(name.to_string(), provider, property.key.span());
                        }
                        None => self.dynamic = true,
                    }
                }
                if pattern.rest.is_some() {
                    // A rest binding can read any remaining key, so retirement
                    // evidence cannot claim the container is fully enumerated.
                    self.dynamic = true;
                }
            }
            let Some(identifier) = simple_binding(&declarator.id) else {
                continue;
            };
            let key = binding_key(identifier);
            let value = declarator.init.as_ref().and_then(boolean_literal);
            let exported = self.exported_names.contains(identifier.name.as_str())
                || self.exported_spans.iter().any(|span| {
                    span.start <= declarator.span.start && declarator.span.end <= span.end
                });
            self.declarations.push(DeclarationFact {
                name: identifier.name.to_string(),
                value,
                exported,
                key: key.clone(),
                span: declarator.span,
                internally_referenced: false,
            });
            if exported {
                self.exported_keys.insert(key.clone());
            }
            if line_prefix && let Some(value) = value {
                self.local_literals.insert(
                    key,
                    (
                        value,
                        self.index
                            .span(self.source, declaration.span.start, declaration.span.end),
                    ),
                );
            }
        }
        walk::walk_variable_declaration(self, declaration);
    }

    fn visit_identifier_reference(&mut self, reference: &IdentifierReference<'a>) {
        let key = reference_key(reference, self.scoping);
        self.references.entry(key).or_default().push(reference.span);
    }
}

fn guard_test<'a>(
    expression: &'a Expression<'a>,
    scoping: &Scoping,
) -> Option<(&'a str, VarKey, bool)> {
    match expression {
        Expression::Identifier(identifier) => Some((
            identifier.name.as_str(),
            reference_key(identifier, scoping),
            false,
        )),
        Expression::UnaryExpression(unary) if unary.operator == UnaryOperator::LogicalNot => {
            let Expression::Identifier(identifier) = &unary.argument else {
                return None;
            };
            Some((
                identifier.name.as_str(),
                reference_key(identifier, scoping),
                true,
            ))
        }
        Expression::ParenthesizedExpression(paren) => guard_test(&paren.expression, scoping),
        _ => None,
    }
}

fn block_body<'a>(source: &'a str, block: &Statement<'_>) -> Option<&'a str> {
    let Statement::BlockStatement(block) = block else {
        return None;
    };
    source
        .get(block.span.start as usize + 1..block.span.end as usize - 1)
        .map(str::trim)
}

struct BranchCollector<'s> {
    source: &'s str,
    index: &'s LineIndex,
    scoping: &'s Scoping,
    literals: &'s BTreeMap<VarKey, (bool, Span)>,
    exported: &'s BTreeSet<VarKey>,
    references: &'s BTreeMap<VarKey, Vec<OxcSpan>>,
    branches: Vec<(String, FlagBranch)>,
    identical: BTreeSet<String>,
    empty: BTreeSet<String>,
}

impl BranchCollector<'_> {
    fn check(&mut self, statement: &IfStatement<'_>) {
        if !line_prefix_is_whitespace(self.source, statement.span.start as usize) {
            return;
        }
        // `else if` would leave a dangling `else` if this span were removed.
        if matches!(&statement.alternate, Some(Statement::IfStatement(_))) {
            return;
        }
        let Some((name, key, negated)) = guard_test(&statement.test, self.scoping) else {
            return;
        };
        if self.exported.contains(&key) {
            return;
        }
        let Some((value, declaration_span)) = self.literals.get(&key) else {
            return;
        };
        let Some(then_body) = block_body(self.source, &statement.consequent) else {
            return;
        };
        let mut has_else = false;
        let mut else_body = "";
        if let Some(alternate) = &statement.alternate {
            let Some(body) = block_body(self.source, alternate) else {
                return;
            };
            has_else = true;
            else_body = body;
        }

        let then_executes = *value ^ negated;
        let (dead, live_empty) = if then_executes {
            ("else", then_body.is_empty())
        } else {
            ("then", if has_else { else_body.is_empty() } else { true })
        };
        if has_else && then_body == else_body && !then_body.is_empty() {
            self.identical.insert(name.to_string());
        }
        if then_body.is_empty() || (has_else && else_body.is_empty()) {
            self.empty.insert(name.to_string());
        }
        let dead_body = if dead == "then" { then_body } else { else_body };
        if dead_body.is_empty() {
            return;
        }
        let other_reference = self.references.get(&key).is_some_and(|spans| {
            spans.iter().any(|span| {
                !(declaration_span.start <= span.start && span.end <= declaration_span.end)
                    && !(statement.span.start <= span.start && span.end <= statement.span.end)
            })
        });
        if other_reference {
            return;
        }
        let span = self
            .index
            .span(self.source, statement.span.start, statement.span.end);
        self.branches.push((
            name.to_string(),
            FlagBranch {
                file: String::new(),
                span,
                dead: dead.to_string(),
                removal_span: live_empty.then_some(span),
            },
        ));
    }
}

impl<'a> Visit<'a> for BranchCollector<'_> {
    fn visit_if_statement(&mut self, statement: &IfStatement<'a>) {
        self.check(statement);
        walk::walk_if_statement(self, statement);
    }
}

struct FileFacts {
    reads: Vec<ReadFact>,
    declarations: Vec<DeclarationFact>,
    branches: Vec<(String, FlagBranch)>,
    identical: BTreeSet<String>,
    empty: BTreeSet<String>,
    dynamic: bool,
}

fn scan_file(input: &FlagInput) -> Option<FileFacts> {
    let index = LineIndex::new(&input.source);
    shrike_syntax::with_semantic(&input.path, &input.source, |program, semantic| {
        let scoping = semantic.scoping();
        let mut exports = ExportCollector::default();
        exports.visit_program(program);
        let mut facts = FactCollector {
            source: &input.source,
            index: &index,
            scoping,
            exported_spans: &exports.declaration_spans,
            exported_names: &exports.names,
            reads: Vec::new(),
            declarations: Vec::new(),
            local_literals: BTreeMap::new(),
            exported_keys: BTreeSet::new(),
            references: BTreeMap::new(),
            dynamic: false,
        };
        facts.visit_program(program);
        let mut branches = BranchCollector {
            source: &input.source,
            index: &index,
            scoping,
            literals: &facts.local_literals,
            exported: &facts.exported_keys,
            references: &facts.references,
            branches: Vec::new(),
            identical: BTreeSet::new(),
            empty: BTreeSet::new(),
        };
        branches.visit_program(program);
        for declaration in &mut facts.declarations {
            declaration.internally_referenced =
                facts.references.get(&declaration.key).is_some_and(|spans| {
                    spans.iter().any(|span| {
                        !(declaration.span.start <= span.start && span.end <= declaration.span.end)
                    })
                });
        }
        FileFacts {
            reads: facts.reads,
            declarations: facts.declarations,
            branches: branches.branches,
            identical: branches.identical,
            empty: branches.empty,
            dynamic: facts.dynamic,
        }
    })
}

/// Analyze flag reads.
#[must_use]
pub fn analyze(inputs: &[FlagInput], options: &FlagsOptions, graph_hash: &str) -> FlagsReport {
    let mut flags: BTreeMap<String, FlagRecord> = BTreeMap::new();
    let mut declarations: BTreeMap<String, Vec<Declaration>> = BTreeMap::new();
    let mut branches: BTreeMap<String, Vec<FlagBranch>> = BTreeMap::new();
    let mut identical: BTreeSet<String> = BTreeSet::new();
    let mut empty: BTreeSet<String> = BTreeSet::new();
    let mut dynamic_files = Vec::new();
    let scanned: Vec<(&FlagInput, FileFacts)> = inputs
        .par_iter()
        .filter_map(|input| {
            if input.generated || input.parse_status != "ok" {
                return None;
            }
            scan_file(input).map(|facts| (input, facts))
        })
        .collect();
    for (input, facts) in scanned {
        for read in facts.reads {
            add_site(
                &mut flags,
                &read.name,
                read.provider,
                &input.path,
                read.span,
            );
        }
        for declaration in facts.declarations {
            declarations
                .entry(declaration.name)
                .or_default()
                .push(Declaration {
                    value: declaration.value,
                    exported: declaration.exported,
                    internally_referenced: declaration.internally_referenced,
                });
        }
        for (name, mut branch) in facts.branches {
            branch.file = input.path.clone();
            branches.entry(name).or_default().push(branch);
        }
        identical.extend(facts.identical);
        empty.extend(facts.empty);
        if facts.dynamic {
            dynamic_files.push(input.path.clone());
        }
    }
    dynamic_files.sort();
    dynamic_files.dedup();

    let test_files: BTreeSet<&str> = inputs
        .iter()
        .filter(|input| input.test_file)
        .map(|input| input.path.as_str())
        .collect();

    let dynamic_anywhere = !dynamic_files.is_empty();
    let declaration_value = |declarations: &[Declaration]| -> Option<bool> {
        let first = declarations.first()?.value?;
        declarations
            .iter()
            .all(|declaration| declaration.value == Some(first))
            .then_some(first)
    };
    for (name, record) in &mut flags {
        record.read_sites.sort_by(|left, right| {
            left.file
                .cmp(&right.file)
                .then_with(|| left.span.start.cmp(&right.span.start))
        });
        record
            .read_sites
            .dedup_by(|left, right| left.file == right.file && left.span.start == right.span.start);
        if dynamic_anywhere {
            record.dynamic = true;
            continue;
        }
        if let Some(declarations) = declarations.get(name)
            && let Some(value) = declaration_value(declarations)
        {
            record.state = if value { "on" } else { "off" }.to_string();
            record.retirement.push("literal-constant".to_string());
        }
        if record.read_sites.len() == 1 {
            record.retirement.push("single-read-site".to_string());
        }
        if !record.read_sites.is_empty()
            && record
                .read_sites
                .iter()
                .all(|site| test_files.contains(site.file.as_str()))
        {
            record.retirement.push("test-only".to_string());
        }
        record.retirement.sort();
        record.retirement.dedup();
    }

    // A declaration with no provider read and no module-internal reference is
    // retirable only when it is not exported. Output stays name-keyed, so a
    // name declared in multiple files is reported only when every declaration
    // is unreferenced and unexported.
    for (name, found_declarations) in &declarations {
        if flags.contains_key(name) || dynamic_anywhere {
            continue;
        }
        if found_declarations
            .iter()
            .any(|declaration| declaration.exported)
        {
            continue;
        }
        let value = declaration_value(found_declarations);
        let internally_referenced = found_declarations
            .iter()
            .any(|declaration| declaration.internally_referenced);
        let mut retirement = Vec::new();
        if internally_referenced {
            // A module-internal read keeps the declaration in the report as a
            // known constant, but it is never `defined-never-read`.
            if value.is_none() {
                continue;
            }
            retirement.push("literal-constant".to_string());
        } else {
            retirement.push("defined-never-read".to_string());
            if value.is_some() {
                retirement.push("literal-constant".to_string());
            }
        }
        retirement.sort();
        flags.insert(
            name.clone(),
            FlagRecord {
                name: name.clone(),
                provider: "config".to_string(),
                state: value.map_or_else(
                    || "unknown".to_string(),
                    |value| if value { "on" } else { "off" }.to_string(),
                ),
                read_sites: Vec::new(),
                retirement,
                dynamic: false,
                branches: Vec::new(),
            },
        );
    }

    for (name, mut found) in branches {
        found.sort_by(|left, right| {
            left.file
                .cmp(&right.file)
                .then_with(|| left.span.start.cmp(&right.span.start))
        });
        found
            .dedup_by(|left, right| left.file == right.file && left.span.start == right.span.start);
        if dynamic_anywhere {
            for branch in &mut found {
                branch.removal_span = None;
            }
        }
        if let Some(record) = flags.get_mut(&name) {
            record.branches = found;
            continue;
        }
        let value = declarations
            .get(&name)
            .and_then(|declarations| declaration_value(declarations));
        flags.insert(
            name.clone(),
            FlagRecord {
                name,
                provider: "config".to_string(),
                state: value.map_or_else(
                    || "unknown".to_string(),
                    |value| if value { "on" } else { "off" }.to_string(),
                ),
                read_sites: Vec::new(),
                retirement: vec!["literal-constant".to_string()],
                dynamic: dynamic_anywhere,
                branches: found,
            },
        );
    }

    // Both branches execute the same code, so the flag no longer changes
    // behavior. This is advisory: collapsing the branches is a rewrite, not a
    // deletion.
    for name in &identical {
        if let Some(record) = flags.get_mut(name) {
            if record.dynamic {
                continue;
            }
            record.retirement.push("identical-branches".to_string());
            record.retirement.sort();
            record.retirement.dedup();
        }
    }

    for name in &empty {
        if let Some(record) = flags.get_mut(name) {
            if record.dynamic {
                continue;
            }
            record.retirement.push("empty-branch".to_string());
            record.retirement.sort();
            record.retirement.dedup();
        }
    }

    let mut diagnostics = Vec::new();
    for file in &dynamic_files {
        diagnostics.push(FlagsDiagnostic {
            code: "dynamic_flag_access".to_string(),
            message: "a flag is read through a computed name; no flag in this file is retirable"
                .to_string(),
            category: shrike_core::DiagnosticCategory::Other,
            actionable: true,
            file: Some(file.clone()),
        });
    }

    let flags: Vec<FlagRecord> = flags.into_values().collect();
    let retirable = flags
        .iter()
        .filter(|record| !record.retirement.is_empty() && !record.dynamic)
        .count();
    let summary = FlagsSummary {
        flags: u32::try_from(flags.len()).unwrap_or(0),
        retirable: u32::try_from(retirable).unwrap_or(0),
        dynamic_files: u32::try_from(dynamic_files.len()).unwrap_or(0),
    };
    let _ = options;
    FlagsReport {
        schema_version: "1.1".to_string(),
        graph_hash: graph_hash.to_string(),
        flags,
        summary,
        diagnostics,
    }
}

/// Mark flags whose guard span contains a symbol the reachability pass already
/// proved dead.
///
/// The flags crate does not read the graph; the engine passes the dead symbol
/// spans after both analyses have run. The annotation is deterministic because
/// it is derived from the same snapshot that produced the graph hash.
pub fn annotate_dead_guards(report: &mut FlagsReport, dead: &[(String, Span)]) {
    if dead.is_empty() {
        return;
    }
    let mut dead_by_file: FastMap<&str, Vec<&Span>> = fast_map();
    for (file, span) in dead {
        dead_by_file.entry(file.as_str()).or_default().push(span);
    }
    for flag in &mut report.flags {
        if flag.dynamic {
            continue;
        }
        let guards_dead = flag.branches.iter().any(|branch| {
            dead_by_file.get(branch.file.as_str()).is_some_and(|spans| {
                spans
                    .iter()
                    .any(|span| branch.span.start <= span.start && span.end <= branch.span.end)
            })
        });
        if guards_dead {
            flag.retirement.push("guards-dead-code".to_string());
            flag.retirement.sort();
            flag.retirement.dedup();
        }
    }
    let retirable = report
        .flags
        .iter()
        .filter(|flag| !flag.dynamic && !flag.retirement.is_empty())
        .count();
    report.summary.retirable = u32::try_from(retirable).unwrap_or(0);
}
