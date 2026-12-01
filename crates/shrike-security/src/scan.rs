//! Source-to-sink scanning over the TypeScript AST.
//!
//! The scan is file-local and deliberately shallow: it recognizes call
//! expressions, assignments to `innerHTML`, and JSX sinks, then follows simple
//! variable declarations to a source expression. It never claims
//! inter-procedural taint tracking. Comments, string literals, and property
//! names cannot trigger a finding because the AST never presents them as
//! executable expressions.

use std::collections::BTreeMap;

use oxc_ast::ast::{
    Argument, ArrayExpressionElement, ArrowFunctionExpression, AssignmentExpression,
    AssignmentTarget, BindingIdentifier, BindingPattern, BindingPatternKind, CallExpression,
    ChainElement, Class, Expression, Function, IdentifierReference, JSXAttribute, JSXAttributeName,
    JSXAttributeValue, MemberExpression, NewExpression, ObjectPropertyKind, PropertyKey,
    UnaryOperator, VariableDeclaration,
};
use oxc_ast_visit::Visit;
use oxc_ast_visit::walk;
use oxc_semantic::{ScopeFlags, Scoping, SymbolId};
use oxc_span::Span as OxcSpan;
use shrike_core::LineIndex;

use crate::types::{
    SecurityBlindSpot, SecurityCandidate, SecurityDiagnostic, SecurityInput, SecurityReport,
    SecuritySummary,
};

const SOURCE_PATHS: &[&[&str]] = &[
    &["req", "query"],
    &["req", "body"],
    &["req", "params"],
    &["request", "query"],
    &["request", "body"],
    &["request", "params"],
    &["process", "argv"],
    &["process", "env"],
    &["window", "location"],
    &["document", "location"],
    &["postMessage"],
    &["document", "cookie"],
    &["cookies", "get"],
    &["headers", "get"],
    &["searchParams", "get"],
];

const SANITIZER_FUNCTIONS: &[&str] = &[
    "parseInt",
    "parseFloat",
    "Number",
    "encodeURIComponent",
    "encodeURI",
    "escapeHtml",
    "sanitize",
    "validate",
    "prepare",
];

const SANITIZER_METHODS: &[&str] = &[
    "parse",
    "safeParse",
    "validate",
    "sanitize",
    "startsWith",
    "prepare",
];

/// A local binding whose initializer names a source, a sanitizer, or both.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Taint {
    source: Option<String>,
    sanitized: bool,
}

/// Symbol identity when semantic analysis resolved it, otherwise the name.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum VarKey {
    Symbol(SymbolId),
    Name(String),
}

struct Seed {
    targets: Vec<VarKey>,
    source: Option<String>,
    sanitized: bool,
    deps: Vec<VarKey>,
}

fn source_for_path(path: &[String]) -> Option<String> {
    SOURCE_PATHS.iter().find_map(|prefix| {
        if path.len() >= prefix.len()
            && prefix
                .iter()
                .zip(path)
                .all(|(needle, segment)| *needle == segment.as_str())
        {
            Some(prefix.join("."))
        } else {
            None
        }
    })
}

fn path_segments(expression: &Expression<'_>) -> Option<Vec<String>> {
    match expression {
        Expression::Identifier(identifier) => Some(vec![identifier.name.to_string()]),
        Expression::MetaProperty(meta) => Some(vec![
            meta.meta.name.to_string(),
            meta.property.name.to_string(),
        ]),
        Expression::ChainExpression(chain) => chain_path(&chain.expression),
        Expression::ParenthesizedExpression(paren) => path_segments(&paren.expression),
        Expression::TSAsExpression(cast) => path_segments(&cast.expression),
        Expression::TSSatisfiesExpression(cast) => path_segments(&cast.expression),
        Expression::TSTypeAssertion(cast) => path_segments(&cast.expression),
        Expression::TSNonNullExpression(cast) => path_segments(&cast.expression),
        Expression::TSInstantiationExpression(instantiation) => {
            path_segments(&instantiation.expression)
        }
        _ => member_path(expression.as_member_expression()?),
    }
}

fn chain_path(element: &ChainElement<'_>) -> Option<Vec<String>> {
    match element {
        ChainElement::CallExpression(call) => path_segments(&call.callee),
        ChainElement::TSNonNullExpression(expression) => path_segments(&expression.expression),
        _ => member_path(element.member_expression()?),
    }
}

fn member_path(member: &MemberExpression<'_>) -> Option<Vec<String>> {
    match member {
        MemberExpression::StaticMemberExpression(member) => {
            let mut path = path_segments(&member.object)?;
            path.push(member.property.name.to_string());
            Some(path)
        }
        MemberExpression::ComputedMemberExpression(member) => {
            let mut path = path_segments(&member.object)?;
            if let Some(key) = static_string(&member.expression) {
                path.push(key);
            }
            Some(path)
        }
        MemberExpression::PrivateFieldExpression(member) => {
            let mut path = path_segments(&member.object)?;
            path.push(format!("#{}", member.field.name));
            Some(path)
        }
    }
}

fn static_string(expression: &Expression<'_>) -> Option<String> {
    match expression {
        Expression::StringLiteral(literal) => Some(literal.value.to_string()),
        Expression::TemplateLiteral(template) if template.expressions.is_empty() => template
            .quasis
            .first()
            .map(|quasi| quasi.value.raw.to_string()),
        Expression::ParenthesizedExpression(paren) => static_string(&paren.expression),
        _ => None,
    }
}

fn argument_expression<'a, 'b>(argument: &'b Argument<'a>) -> Option<&'b Expression<'a>> {
    match argument {
        Argument::SpreadElement(spread) => Some(&spread.argument),
        _ => argument.as_expression(),
    }
}

fn source_in_expression(expression: &Expression<'_>) -> Option<String> {
    if let Some(path) = path_segments(expression)
        && let Some(source) = source_for_path(&path)
    {
        return Some(source);
    }
    match expression {
        Expression::CallExpression(call) => {
            if let Some(path) = path_segments(&call.callee)
                && let Some(source) = source_for_path(&path)
            {
                return Some(source);
            }
            call.arguments
                .iter()
                .filter_map(argument_expression)
                .find_map(source_in_expression)
        }
        Expression::NewExpression(new) => {
            if let Some(path) = path_segments(&new.callee)
                && let Some(source) = source_for_path(&path)
            {
                return Some(source);
            }
            new.arguments
                .iter()
                .filter_map(argument_expression)
                .find_map(source_in_expression)
        }
        Expression::TaggedTemplateExpression(tagged) => {
            source_in_expression(&tagged.tag).or_else(|| {
                tagged
                    .quasi
                    .expressions
                    .iter()
                    .find_map(source_in_expression)
            })
        }
        Expression::ArrayExpression(array) => {
            array.elements.iter().find_map(|element| match element {
                ArrayExpressionElement::SpreadElement(spread) => {
                    source_in_expression(&spread.argument)
                }
                _ => element.as_expression().and_then(source_in_expression),
            })
        }
        Expression::ObjectExpression(object) => {
            object
                .properties
                .iter()
                .find_map(|property| match property {
                    ObjectPropertyKind::ObjectProperty(property) => {
                        source_in_expression(&property.value)
                    }
                    ObjectPropertyKind::SpreadProperty(spread) => {
                        source_in_expression(&spread.argument)
                    }
                })
        }
        Expression::BinaryExpression(binary) => {
            source_in_expression(&binary.left).or_else(|| source_in_expression(&binary.right))
        }
        Expression::LogicalExpression(logical) => {
            source_in_expression(&logical.left).or_else(|| source_in_expression(&logical.right))
        }
        Expression::ConditionalExpression(conditional) => source_in_expression(&conditional.test)
            .or_else(|| source_in_expression(&conditional.consequent))
            .or_else(|| source_in_expression(&conditional.alternate)),
        Expression::SequenceExpression(sequence) => {
            sequence.expressions.iter().find_map(source_in_expression)
        }
        Expression::UnaryExpression(unary) => source_in_expression(&unary.argument),
        Expression::AwaitExpression(await_expression) => {
            source_in_expression(&await_expression.argument)
        }
        Expression::ChainExpression(chain) => source_in_chain(&chain.expression),
        Expression::ParenthesizedExpression(paren) => source_in_expression(&paren.expression),
        Expression::TSAsExpression(cast) => source_in_expression(&cast.expression),
        Expression::TSSatisfiesExpression(cast) => source_in_expression(&cast.expression),
        Expression::TSTypeAssertion(cast) => source_in_expression(&cast.expression),
        Expression::TSNonNullExpression(cast) => source_in_expression(&cast.expression),
        Expression::TSInstantiationExpression(instantiation) => {
            source_in_expression(&instantiation.expression)
        }
        Expression::AssignmentExpression(assignment) => source_in_expression(&assignment.right),
        _ => None,
    }
}

fn source_in_chain(element: &ChainElement<'_>) -> Option<String> {
    match element {
        ChainElement::CallExpression(call) => {
            if let Some(path) = path_segments(&call.callee)
                && let Some(source) = source_for_path(&path)
            {
                return Some(source);
            }
            call.arguments
                .iter()
                .filter_map(argument_expression)
                .find_map(source_in_expression)
        }
        ChainElement::TSNonNullExpression(expression) => {
            source_in_expression(&expression.expression)
        }
        _ => {
            let path = member_path(element.member_expression()?)?;
            source_for_path(&path)
        }
    }
}

fn sanitizer_call(expression: &Expression<'_>) -> bool {
    let Expression::CallExpression(call) = expression else {
        return false;
    };
    let Some(path) = path_segments(&call.callee) else {
        return false;
    };
    let Some(last) = path.last().map(String::as_str) else {
        return false;
    };
    if path.len() == 1 && SANITIZER_FUNCTIONS.contains(&last) {
        return true;
    }
    if path.len() > 1 && SANITIZER_METHODS.contains(&last) {
        return true;
    }
    path.len() == 2 && path[0] == "path" && last == "resolve"
}

fn is_static(expression: &Expression<'_>) -> bool {
    match expression {
        Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::BigIntLiteral(_)
        | Expression::RegExpLiteral(_)
        | Expression::StringLiteral(_) => true,
        Expression::Identifier(identifier) => {
            matches!(identifier.name.as_str(), "undefined" | "NaN" | "Infinity")
        }
        Expression::TemplateLiteral(template) => template.expressions.iter().all(is_static),
        Expression::ArrayExpression(array) => array.elements.iter().all(|element| match element {
            ArrayExpressionElement::SpreadElement(spread) => is_static(&spread.argument),
            _ => element.as_expression().is_some_and(is_static),
        }),
        Expression::ObjectExpression(object) => {
            object.properties.iter().all(|property| match property {
                ObjectPropertyKind::ObjectProperty(property) => is_static(&property.value),
                ObjectPropertyKind::SpreadProperty(spread) => is_static(&spread.argument),
            })
        }
        Expression::UnaryExpression(unary)
            if matches!(
                unary.operator,
                UnaryOperator::UnaryPlus
                    | UnaryOperator::UnaryNegation
                    | UnaryOperator::LogicalNot
                    | UnaryOperator::BitwiseNot
                    | UnaryOperator::Void
                    | UnaryOperator::Typeof
            ) =>
        {
            is_static(&unary.argument)
        }
        Expression::BinaryExpression(binary) => is_static(&binary.left) && is_static(&binary.right),
        Expression::LogicalExpression(logical) => {
            is_static(&logical.left) && is_static(&logical.right)
        }
        Expression::ConditionalExpression(conditional) => {
            is_static(&conditional.test)
                && is_static(&conditional.consequent)
                && is_static(&conditional.alternate)
        }
        Expression::SequenceExpression(sequence) => sequence.expressions.iter().all(is_static),
        Expression::ChainExpression(chain) => match &chain.expression {
            ChainElement::TSNonNullExpression(expression) => is_static(&expression.expression),
            _ => false,
        },
        Expression::ParenthesizedExpression(paren) => is_static(&paren.expression),
        Expression::TSAsExpression(cast) => is_static(&cast.expression),
        Expression::TSSatisfiesExpression(cast) => is_static(&cast.expression),
        Expression::TSTypeAssertion(cast) => is_static(&cast.expression),
        Expression::TSNonNullExpression(cast) => is_static(&cast.expression),
        Expression::TSInstantiationExpression(instantiation) => {
            is_static(&instantiation.expression)
        }
        _ => false,
    }
}

fn binding_keys(pattern: &BindingPattern<'_>) -> Vec<VarKey> {
    let mut keys = Vec::new();
    collect_binding_keys(&pattern.kind, &mut keys);
    keys
}

fn collect_binding_keys(kind: &BindingPatternKind<'_>, keys: &mut Vec<VarKey>) {
    match kind {
        BindingPatternKind::BindingIdentifier(identifier) => keys.push(binding_key(identifier)),
        BindingPatternKind::ObjectPattern(pattern) => {
            for property in &pattern.properties {
                collect_binding_keys(&property.value.kind, keys);
            }
            if let Some(rest) = &pattern.rest {
                collect_binding_keys(&rest.argument.kind, keys);
            }
        }
        BindingPatternKind::ArrayPattern(pattern) => {
            for element in pattern.elements.iter().flatten() {
                collect_binding_keys(&element.kind, keys);
            }
            if let Some(rest) = &pattern.rest {
                collect_binding_keys(&rest.argument.kind, keys);
            }
        }
        BindingPatternKind::AssignmentPattern(pattern) => {
            collect_binding_keys(&pattern.left.kind, keys);
        }
    }
}

fn binding_key(identifier: &BindingIdentifier<'_>) -> VarKey {
    identifier
        .symbol_id
        .get()
        .map_or_else(|| VarKey::Name(identifier.name.to_string()), VarKey::Symbol)
}

fn reference_key(reference: &IdentifierReference<'_>, scoping: &Scoping) -> VarKey {
    let symbol = reference
        .reference_id
        .get()
        .and_then(|id| scoping.get_reference(id).symbol_id());
    symbol.map_or_else(|| VarKey::Name(reference.name.to_string()), VarKey::Symbol)
}

fn push_key(keys: &mut Vec<VarKey>, key: VarKey) {
    if !keys.contains(&key) {
        keys.push(key);
    }
}

struct DependencyCollector<'s> {
    scoping: &'s Scoping,
    keys: Vec<VarKey>,
}

impl<'a, 's> Visit<'a> for DependencyCollector<'s> {
    fn visit_identifier_reference(&mut self, reference: &IdentifierReference<'a>) {
        push_key(&mut self.keys, reference_key(reference, self.scoping));
    }

    fn visit_function(&mut self, _function: &Function<'a>, _flags: ScopeFlags) {}

    fn visit_arrow_function_expression(&mut self, _arrow: &ArrowFunctionExpression<'a>) {}

    fn visit_class(&mut self, _class: &Class<'a>) {}
}

fn collect_dependencies(expression: &Expression<'_>, scoping: &Scoping) -> Vec<VarKey> {
    let mut collector = DependencyCollector {
        scoping,
        keys: Vec::new(),
    };
    collector.visit_expression(expression);
    collector.keys
}

struct SeedCollector<'s> {
    scoping: &'s Scoping,
    seeds: Vec<Seed>,
}

impl<'a, 's> Visit<'a> for SeedCollector<'s> {
    fn visit_variable_declaration(&mut self, declaration: &VariableDeclaration<'a>) {
        for declarator in &declaration.declarations {
            let Some(init) = &declarator.init else {
                continue;
            };
            let targets = binding_keys(&declarator.id);
            if targets.is_empty() {
                continue;
            }
            self.seeds.push(Seed {
                targets,
                source: source_in_expression(init),
                sanitized: sanitizer_call(init),
                deps: collect_dependencies(init, self.scoping),
            });
        }
        walk::walk_variable_declaration(self, declaration);
    }
}

fn resolve_taints(seeds: &[Seed]) -> BTreeMap<VarKey, Taint> {
    let mut taints: BTreeMap<VarKey, Taint> = BTreeMap::new();
    for _ in 0..=seeds.len() {
        let mut changed = false;
        for seed in seeds {
            let mut resolved = Taint {
                source: seed.source.clone(),
                sanitized: seed.sanitized,
            };
            for dependency in &seed.deps {
                if let Some(found) = taints.get(dependency) {
                    if resolved.source.is_none() {
                        resolved.source.clone_from(&found.source);
                    }
                    resolved.sanitized |= found.sanitized;
                }
            }
            if resolved.source.is_none() && !resolved.sanitized {
                continue;
            }
            for target in &seed.targets {
                let entry = taints.entry(target.clone()).or_default();
                let mut merged = entry.clone();
                if merged.source.is_none() {
                    merged.source.clone_from(&resolved.source);
                }
                merged.sanitized |= resolved.sanitized;
                if merged != *entry {
                    *entry = merged;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    taints
}

fn expression_taint(
    expression: &Expression<'_>,
    taints: &BTreeMap<VarKey, Taint>,
    scoping: &Scoping,
) -> Taint {
    let mut taint = Taint {
        source: source_in_expression(expression),
        sanitized: sanitizer_call(expression),
    };
    for key in collect_dependencies(expression, scoping) {
        if let Some(found) = taints.get(&key) {
            if taint.source.is_none() {
                taint.source.clone_from(&found.source);
            }
            taint.sanitized |= found.sanitized;
        }
    }
    taint
}

fn call_sink(call: &CallExpression<'_>) -> Option<&'static str> {
    let path = path_segments(&call.callee)?;
    let last = path.last()?.as_str();
    let first = path.first().map(String::as_str);
    match last {
        "eval" if path.len() == 1 => Some("eval"),
        "exec" | "execSync" if path.len() == 1 || first == Some("child_process") => Some("exec"),
        "spawn" | "spawnSync" if path.len() == 1 || first == Some("child_process") => Some("spawn"),
        "fetch" if path.len() == 1 || matches!(first, Some("window" | "globalThis" | "self")) => {
            Some("fetch")
        }
        "readFile" | "writeFile" | "unlink" if matches!(first, Some("fs" | "fsPromises")) => {
            Some("fs-path")
        }
        "query" | "execute" if path.len() >= 2 => Some("sql"),
        "write" if path.len() >= 2 && path[path.len() - 2] == "document" => Some("document.write"),
        _ => None,
    }
}

fn assignment_target_path(target: &AssignmentTarget<'_>) -> Option<Vec<String>> {
    match target {
        AssignmentTarget::StaticMemberExpression(member) => {
            let mut path = path_segments(&member.object)?;
            path.push(member.property.name.to_string());
            Some(path)
        }
        AssignmentTarget::ComputedMemberExpression(member) => {
            let mut path = path_segments(&member.object)?;
            if let Some(key) = static_string(&member.expression) {
                path.push(key);
            }
            Some(path)
        }
        AssignmentTarget::PrivateFieldExpression(member) => {
            let mut path = path_segments(&member.object)?;
            path.push(format!("#{}", member.field.name));
            Some(path)
        }
        AssignmentTarget::AssignmentTargetIdentifier(identifier) => {
            Some(vec![identifier.name.to_string()])
        }
        AssignmentTarget::TSAsExpression(cast) => path_segments(&cast.expression),
        AssignmentTarget::TSSatisfiesExpression(cast) => path_segments(&cast.expression),
        AssignmentTarget::TSNonNullExpression(cast) => path_segments(&cast.expression),
        AssignmentTarget::TSTypeAssertion(cast) => path_segments(&cast.expression),
        _ => None,
    }
}

fn property_name<'a>(key: &'a PropertyKey<'a>) -> Option<&'a str> {
    match key {
        PropertyKey::StaticIdentifier(identifier) => Some(identifier.name.as_str()),
        PropertyKey::StringLiteral(literal) => Some(literal.value.as_str()),
        _ => None,
    }
}

fn html_expression<'a, 'b>(expression: &'b Expression<'a>) -> Option<&'b Expression<'a>> {
    let Expression::ObjectExpression(object) = expression else {
        return None;
    };
    object.properties.iter().find_map(|property| {
        let ObjectPropertyKind::ObjectProperty(property) = property else {
            return None;
        };
        (property_name(&property.key) == Some("__html")).then_some(&property.value)
    })
}

struct SinkContext<'s> {
    file: &'s str,
    source: &'s str,
    index: &'s LineIndex,
    taints: &'s BTreeMap<VarKey, Taint>,
    scoping: &'s Scoping,
    functions: Vec<String>,
    candidates: Vec<SecurityCandidate>,
    blind_spots: Vec<SecurityBlindSpot>,
}

impl SinkContext<'_> {
    fn function_name(&self) -> &str {
        self.functions.last().map_or("anonymous", String::as_str)
    }

    fn record(&mut self, sink: &str, arguments: &[&Expression<'_>], span: OxcSpan) {
        if arguments.is_empty() {
            return;
        }
        let mut source = None;
        let mut saw_source = false;
        let mut all_sanitized = true;
        let mut dynamic = false;
        for argument in arguments {
            let taint = expression_taint(argument, self.taints, self.scoping);
            if let Some(found) = taint.source {
                saw_source = true;
                all_sanitized &= taint.sanitized;
                if source.is_none() {
                    source = Some(found);
                }
            } else if !taint.sanitized && !is_static(argument) {
                dynamic = true;
            }
        }
        let span = self.index.span(self.source, span.start, span.end);
        if let Some(source) = source {
            self.candidates.push(SecurityCandidate {
                source,
                sink: sink.to_string(),
                path: vec![format!("{}#{}", self.file, self.function_name())],
                sanitized: saw_source && all_sanitized,
                confidence: if saw_source && all_sanitized {
                    "unknown"
                } else {
                    "probable"
                }
                .to_string(),
                file: self.file.to_string(),
                span,
            });
        } else if dynamic {
            self.blind_spots.push(SecurityBlindSpot {
                kind: "dynamic-sink".to_string(),
                reason: format!("{sink} receives a value with no statically visible source"),
                file: self.file.to_string(),
                span,
            });
        }
    }
}

impl<'a> Visit<'a> for SinkContext<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Some(sink) = call_sink(call) {
            let arguments: Vec<&Expression<'a>> = call
                .arguments
                .iter()
                .filter_map(argument_expression)
                .collect();
            self.record(sink, &arguments, call.span);
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_new_expression(&mut self, new: &NewExpression<'a>) {
        if path_segments(&new.callee).is_some_and(|path| path.len() == 1 && path[0] == "Function") {
            let arguments: Vec<&Expression<'a>> = new
                .arguments
                .iter()
                .filter_map(argument_expression)
                .collect();
            self.record("new-function", &arguments, new.span);
        }
        walk::walk_new_expression(self, new);
    }

    fn visit_assignment_expression(&mut self, assignment: &AssignmentExpression<'a>) {
        if assignment_target_path(&assignment.left)
            .is_some_and(|path| path.last().is_some_and(|segment| segment == "innerHTML"))
        {
            self.record("innerHTML", &[&assignment.right], assignment.span);
        }
        walk::walk_assignment_expression(self, assignment);
    }

    fn visit_jsx_attribute(&mut self, attribute: &JSXAttribute<'a>) {
        if let JSXAttributeName::Identifier(name) = &attribute.name
            && name.name == "dangerouslySetInnerHTML"
            && let Some(JSXAttributeValue::ExpressionContainer(container)) = &attribute.value
            && let Some(expression) = container.expression.as_expression()
        {
            let target = html_expression(expression).unwrap_or(expression);
            self.record("dangerouslySetInnerHTML", &[target], attribute.span);
        }
        walk::walk_jsx_attribute(self, attribute);
    }

    fn visit_function(&mut self, function: &Function<'a>, flags: ScopeFlags) {
        let name = function.id.as_ref().map_or_else(
            || "anonymous".to_string(),
            |identifier| identifier.name.to_string(),
        );
        self.functions.push(name);
        walk::walk_function(self, function, flags);
        self.functions.pop();
    }

    fn visit_arrow_function_expression(&mut self, arrow: &ArrowFunctionExpression<'a>) {
        self.functions.push("anonymous".to_string());
        walk::walk_arrow_function_expression(self, arrow);
        self.functions.pop();
    }
}

fn scan_input(
    input: &SecurityInput,
    candidates: &mut Vec<SecurityCandidate>,
    blind_spots: &mut Vec<SecurityBlindSpot>,
) {
    let index = LineIndex::new(&input.source);
    let _ = shrike_syntax::with_semantic(&input.path, &input.source, |program, semantic| {
        let scoping = semantic.scoping();
        let mut seeds = SeedCollector {
            scoping,
            seeds: Vec::new(),
        };
        seeds.visit_program(program);
        let taints = resolve_taints(&seeds.seeds);
        let mut context = SinkContext {
            file: &input.path,
            source: &input.source,
            index: &index,
            taints: &taints,
            scoping,
            functions: Vec::new(),
            candidates: Vec::new(),
            blind_spots: Vec::new(),
        };
        context.visit_program(program);
        candidates.append(&mut context.candidates);
        blind_spots.append(&mut context.blind_spots);
    });
}

/// Analyze one repository's source inputs.
#[must_use]
pub fn analyze(inputs: &[SecurityInput], graph_hash: &str) -> SecurityReport {
    let mut candidates = Vec::new();
    let mut blind_spots = Vec::new();
    let mut diagnostics = Vec::new();

    for input in inputs {
        if input.generated || input.parse_status != "ok" {
            continue;
        }
        scan_input(input, &mut candidates, &mut blind_spots);
    }

    candidates.sort_by(|left, right| {
        left.file
            .cmp(&right.file)
            .then_with(|| left.span.start.cmp(&right.span.start))
            .then_with(|| left.sink.cmp(&right.sink))
            .then_with(|| left.source.cmp(&right.source))
    });
    candidates.dedup_by(|left, right| {
        left.file == right.file && left.span.start == right.span.start && left.sink == right.sink
    });
    blind_spots.sort_by(|left, right| {
        left.file
            .cmp(&right.file)
            .then_with(|| left.span.start.cmp(&right.span.start))
            .then_with(|| left.kind.cmp(&right.kind))
    });
    blind_spots.dedup_by(|left, right| {
        left.file == right.file && left.span.start == right.span.start && left.kind == right.kind
    });

    if candidates.is_empty() && blind_spots.is_empty() {
        diagnostics.push(SecurityDiagnostic {
            code: "security_no_findings".to_string(),
            message: "no source-to-sink candidates were found".to_string(),
            category: shrike_core::DiagnosticCategory::Other,
            actionable: false,
            file: None,
        });
    }

    let sanitized = candidates
        .iter()
        .filter(|candidate| candidate.sanitized)
        .count();
    SecurityReport {
        schema_version: "1.0".to_string(),
        graph_hash: graph_hash.to_string(),
        summary: SecuritySummary {
            candidates: u32::try_from(candidates.len()).unwrap_or(0),
            sanitized: u32::try_from(sanitized).unwrap_or(0),
            blind_spots: u32::try_from(blind_spots.len()).unwrap_or(0),
        },
        candidates,
        blind_spots,
        diagnostics,
    }
}
