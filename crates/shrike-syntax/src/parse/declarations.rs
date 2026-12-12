use std::collections::{BTreeMap, BTreeSet};

use oxc_ast::ast::{
    ArrayExpressionElement, Class, Declaration, ExportDefaultDeclarationKind, Expression,
    ExpressionStatement, Function, IdentifierReference, ObjectPropertyKind, Program, PropertyKind,
    Statement, TSModuleDeclarationName,
};
use oxc_ast_visit::Visit;
use oxc_semantic::Scoping;
use oxc_syntax::operator::{BinaryOperator, UnaryOperator};
use shrike_core::{LineIndex, Span};

use crate::summary::{
    DeclarationKind, DeclarationRecord, DeclaratorRecord, DynamicRecord, FileSummary, ModuleRefs,
    UnknownRecord, VoidRefRecord,
};

use super::collector::RefCollector;
use super::refs::{binding_names, span_of};

type CollectedParts = (ModuleRefs, Vec<DynamicRecord>, Vec<UnknownRecord>);

/// Conservative purity for a declarator initializer: evaluating it cannot run
/// user code (no calls, member reads, `new`, spreads, getters, or computed
/// keys). A binding with a pure initializer that is referenced only at module
/// level (e.g. a planted `void name;`) can be removed together with that
/// reference without changing program behavior.
pub(super) fn is_pure_initializer(init: Option<&Expression>) -> bool {
    init.is_none_or(is_pure_expression)
}

/// Array elements inherit `Expression` variants directly (no wrapper), so
/// purity is matched on the element enum itself; anything beyond literals,
/// empty templates, and nested pure composites is impure.
fn is_pure_array_element(element: &ArrayExpressionElement) -> bool {
    match element {
        ArrayExpressionElement::Elision(_) => true,
        ArrayExpressionElement::SpreadElement(_) => false,
        ArrayExpressionElement::StringLiteral(_)
        | ArrayExpressionElement::NumericLiteral(_)
        | ArrayExpressionElement::BooleanLiteral(_)
        | ArrayExpressionElement::NullLiteral(_)
        | ArrayExpressionElement::RegExpLiteral(_)
        | ArrayExpressionElement::BigIntLiteral(_) => true,
        ArrayExpressionElement::TemplateLiteral(template) => template.expressions.is_empty(),
        ArrayExpressionElement::ArrayExpression(array) => {
            array.elements.iter().all(is_pure_array_element)
        }
        ArrayExpressionElement::ObjectExpression(object) => is_pure_object(object),
        ArrayExpressionElement::ParenthesizedExpression(inner) => {
            // The inner expression is a full `Expression` again.
            is_pure_expression(&inner.expression)
        }
        _ => false,
    }
}

fn is_pure_object(object: &oxc_ast::ast::ObjectExpression) -> bool {
    object.properties.iter().all(|property| match property {
        ObjectPropertyKind::ObjectProperty(property) => {
            property.kind == PropertyKind::Init
                && !property.computed
                && is_pure_expression(&property.value)
        }
        ObjectPropertyKind::SpreadProperty(_) => false,
    })
}

fn is_pure_expression(expr: &Expression) -> bool {
    match expr {
        Expression::StringLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_)
        | Expression::RegExpLiteral(_)
        | Expression::BigIntLiteral(_) => true,
        Expression::TemplateLiteral(template) => template.expressions.is_empty(),
        Expression::ArrayExpression(array) => array.elements.iter().all(is_pure_array_element),
        Expression::ObjectExpression(object) => {
            object.properties.iter().all(|property| match property {
                ObjectPropertyKind::ObjectProperty(property) => {
                    property.kind == PropertyKind::Init
                        && !property.computed
                        && is_pure_expression(&property.value)
                }
                ObjectPropertyKind::SpreadProperty(_) => false,
            })
        }
        Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_) => true,
        Expression::UnaryExpression(unary) => {
            unary.operator != UnaryOperator::Delete && is_pure_expression(&unary.argument)
        }
        Expression::BinaryExpression(binary) => {
            !matches!(
                binary.operator,
                BinaryOperator::In | BinaryOperator::Instanceof
            ) && is_pure_expression(&binary.left)
                && is_pure_expression(&binary.right)
        }
        Expression::LogicalExpression(logical) => {
            is_pure_expression(&logical.left) && is_pure_expression(&logical.right)
        }
        Expression::ConditionalExpression(conditional) => {
            is_pure_expression(&conditional.test)
                && is_pure_expression(&conditional.consequent)
                && is_pure_expression(&conditional.alternate)
        }
        Expression::ParenthesizedExpression(inner) => is_pure_expression(&inner.expression),
        Expression::TSAsExpression(inner) => is_pure_expression(&inner.expression),
        Expression::TSSatisfiesExpression(inner) => is_pure_expression(&inner.expression),
        Expression::TSNonNullExpression(inner) => is_pure_expression(&inner.expression),
        Expression::TSTypeAssertion(inner) => is_pure_expression(&inner.expression),
        Expression::SequenceExpression(sequence) => {
            sequence.expressions.iter().all(is_pure_expression)
        }
        _ => false,
    }
}

/// Mark pure declarators whose every reference in the file is a trivial
/// top-level read (`name;` or `void name;`). A reference captured by a nested
/// function (a service-worker install handler reading `cacheName`, say) is
/// not trivial, so such bindings stay live through their module.
pub(super) fn mark_trivial_module_refs(program: &Program<'_>, summary: &mut FileSummary) {
    struct Collector {
        refs: BTreeMap<String, Vec<(u32, u32)>>,
    }

    impl<'a> Visit<'a> for Collector {
        fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
            self.refs
                .entry(it.name.to_string())
                .or_default()
                .push((it.span.start, it.span.end));
        }
    }

    fn collect_trivial(expr: &Expression, trivial: &mut BTreeSet<(u32, u32)>) {
        match expr {
            Expression::Identifier(id) => {
                trivial.insert((id.span.start, id.span.end));
            }
            Expression::ParenthesizedExpression(inner) => {
                collect_trivial(&inner.expression, trivial)
            }
            Expression::UnaryExpression(unary) if unary.operator == UnaryOperator::Void => {
                collect_trivial(&unary.argument, trivial)
            }
            Expression::SequenceExpression(sequence) => {
                for item in &sequence.expressions {
                    collect_trivial(item, trivial);
                }
            }
            _ => {}
        }
    }

    let mut collector = Collector {
        refs: BTreeMap::new(),
    };
    collector.visit_program(program);
    if collector.refs.is_empty() {
        return;
    }
    let mut trivial: BTreeSet<(u32, u32)> = BTreeSet::new();
    for statement in &program.body {
        if let Statement::ExpressionStatement(expression) = statement {
            collect_trivial(&expression.expression, &mut trivial);
        }
    }
    for declaration in &mut summary.declarations {
        for declarator in &mut declaration.declarators {
            if !declarator.pure_initializer {
                continue;
            }
            declarator.module_only_trivial_refs = declarator.names.iter().all(|name| {
                collector
                    .refs
                    .get(name)
                    .is_none_or(|spans| spans.iter().all(|span| trivial.contains(span)))
            });
        }
    }
}

/// Collect whole-statement trivial reads (`name;` / `void name;`) anywhere in
/// the file. Deletion planners remove these together with the binding.
pub(super) fn collect_void_refs(
    program: &Program<'_>,
    source: &str,
    line_index: &LineIndex,
) -> Vec<VoidRefRecord> {
    struct Collector<'a> {
        source: &'a str,
        line_index: &'a LineIndex,
        refs: Vec<VoidRefRecord>,
    }

    impl<'a> Visit<'a> for Collector<'a> {
        fn visit_expression_statement(&mut self, statement: &ExpressionStatement<'a>) {
            fn trivial_name<'e>(expr: &'e Expression<'_>) -> Option<&'e str> {
                match expr {
                    Expression::Identifier(id) => Some(id.name.as_str()),
                    Expression::ParenthesizedExpression(inner) => trivial_name(&inner.expression),
                    Expression::UnaryExpression(unary) if unary.operator == UnaryOperator::Void => {
                        trivial_name(&unary.argument)
                    }
                    _ => None,
                }
            }
            if let Some(name) = trivial_name(&statement.expression) {
                self.refs.push(VoidRefRecord {
                    name: name.to_string(),
                    statement_span: span_of(self.line_index, self.source, statement.span),
                });
            }
        }
    }

    let mut collector = Collector {
        source,
        line_index,
        refs: Vec::new(),
    };
    collector.visit_program(program);
    collector.refs
}

/// Byte ranges of top-level function statements that carry an implementation
/// body. A bodyless function with the same name is an overload signature, not
/// a separate symbol.
pub(super) fn function_implementation_spans(program: &Program<'_>) -> BTreeSet<(u32, u32)> {
    let mut spans = BTreeSet::new();
    for statement in &program.body {
        match statement {
            Statement::FunctionDeclaration(function) => {
                if function.body.is_some() {
                    spans.insert((function.span.start, function.span.end));
                }
            }
            Statement::ExportNamedDeclaration(export) => {
                if let Some(Declaration::FunctionDeclaration(function)) = &export.declaration
                    && function.body.is_some()
                {
                    spans.insert((export.span.start, export.span.end));
                }
            }
            Statement::ExportDefaultDeclaration(export) => {
                if let ExportDefaultDeclarationKind::FunctionDeclaration(function) =
                    &export.declaration
                    && function.body.is_some()
                {
                    spans.insert((export.span.start, export.span.end));
                }
            }
            _ => {}
        }
    }
    spans
}

/// Fold TypeScript overload signatures into the implementation record.
///
/// `function parse(value: string): number;` and its implementation are one
/// symbol. Keeping the signature records would duplicate graph symbols and
/// make deletion picks point at a bodyless declaration. Ambient overloads
/// without an implementation (`.d.ts` and `declare function`) are preserved:
/// there is no implementation span to fold them into.
pub(super) fn dedupe_function_overloads(
    summary: &mut FileSummary,
    implemented: &BTreeSet<(u32, u32)>,
) {
    let mut canonical: BTreeMap<(String, bool), usize> = BTreeMap::new();
    for (index, declaration) in summary.declarations.iter().enumerate() {
        if declaration.kind == DeclarationKind::Function
            && implemented.contains(&(declaration.span.start, declaration.span.end))
        {
            canonical.insert((declaration.name.clone(), declaration.default), index);
        }
    }
    if canonical.is_empty() {
        return;
    }

    let mut slots: Vec<Option<DeclarationRecord>> = std::mem::take(&mut summary.declarations)
        .into_iter()
        .map(Some)
        .collect();
    for index in 0..slots.len() {
        let key = match slots[index].as_ref() {
            Some(declaration) if declaration.kind == DeclarationKind::Function => {
                (declaration.name.clone(), declaration.default)
            }
            _ => continue,
        };
        let Some(&target) = canonical.get(&key) else {
            continue;
        };
        if target == index {
            continue;
        }
        let signature = slots[index]
            .take()
            .expect("overload slot checked before merge");
        let implementation = slots[target]
            .as_mut()
            .expect("implementation slot is never removed");
        implementation.exported |= signature.exported;
        implementation.directly_exported |= signature.directly_exported;
        implementation.type_only |= signature.type_only;
        implementation.references.merge_from(&signature.references);
    }
    summary.declarations = slots.into_iter().flatten().collect();
}

pub(super) fn declaration_record(
    declaration: &Declaration<'_>,
    statement_span: Span,
    exported: bool,
    default: bool,
    line_index: &LineIndex,
    source: &str,
    scoping: Option<&Scoping>,
) -> (DeclarationRecord, Vec<DynamicRecord>, Vec<UnknownRecord>) {
    match declaration {
        Declaration::FunctionDeclaration(function) => {
            let name = function
                .id
                .as_ref()
                .map_or_else(|| "__function".to_string(), |id| id.name.to_string());
            function_record(function, name, statement_span, exported, default, scoping)
        }
        Declaration::ClassDeclaration(class) => {
            let name = class
                .id
                .as_ref()
                .map_or_else(|| "__class".to_string(), |id| id.name.to_string());
            class_record(class, name, statement_span, exported, default, scoping)
        }
        Declaration::VariableDeclaration(variable) => {
            let names = variable
                .declarations
                .iter()
                .flat_map(|declarator| binding_names(&declarator.id))
                .collect::<Vec<_>>();
            let name = names
                .first()
                .cloned()
                .unwrap_or_else(|| "__variable".to_string());
            let declarators = variable
                .declarations
                .iter()
                .map(|declarator| DeclaratorRecord {
                    names: binding_names(&declarator.id),
                    span: span_of(line_index, source, declarator.span),
                    pure_initializer: is_pure_initializer(declarator.init.as_ref()),
                    module_only_trivial_refs: false,
                })
                .collect::<Vec<_>>();
            let (refs, dynamic, unknown) = refs_for_variable(variable, scoping);
            (
                DeclarationRecord {
                    name,
                    names,
                    kind: DeclarationKind::Variable,
                    span: statement_span,
                    declarators,
                    exported,
                    directly_exported: exported,
                    default,
                    type_only: false,
                    r#async: false,
                    directives: Vec::new(),
                    references: refs,
                },
                dynamic,
                unknown,
            )
        }
        Declaration::TSTypeAliasDeclaration(alias) => {
            let (refs, dynamic, unknown) = refs_for_type_alias(alias, scoping);
            (
                DeclarationRecord {
                    name: alias.id.name.to_string(),
                    names: vec![alias.id.name.to_string()],
                    kind: DeclarationKind::Type,
                    span: statement_span,
                    exported,
                    directly_exported: exported,
                    default,
                    type_only: true,
                    r#async: false,
                    directives: Vec::new(),
                    declarators: Vec::new(),
                    references: refs,
                },
                dynamic,
                unknown,
            )
        }
        Declaration::TSInterfaceDeclaration(interface) => {
            let (refs, dynamic, unknown) = refs_for_interface(interface, scoping);
            (
                DeclarationRecord {
                    name: interface.id.name.to_string(),
                    names: vec![interface.id.name.to_string()],
                    kind: DeclarationKind::Interface,
                    span: statement_span,
                    exported,
                    directly_exported: exported,
                    default,
                    type_only: true,
                    r#async: false,
                    directives: Vec::new(),
                    declarators: Vec::new(),
                    references: refs,
                },
                dynamic,
                unknown,
            )
        }
        Declaration::TSEnumDeclaration(enumeration) => {
            let (refs, dynamic, unknown) = refs_for_enum(enumeration, scoping);
            (
                DeclarationRecord {
                    name: enumeration.id.name.to_string(),
                    names: vec![enumeration.id.name.to_string()],
                    kind: DeclarationKind::Enum,
                    span: statement_span,
                    exported,
                    directly_exported: exported,
                    default,
                    type_only: false,
                    r#async: false,
                    directives: Vec::new(),
                    declarators: Vec::new(),
                    references: refs,
                },
                dynamic,
                unknown,
            )
        }
        Declaration::TSModuleDeclaration(module) => {
            let name = match &module.id {
                TSModuleDeclarationName::Identifier(id) => id.name.to_string(),
                TSModuleDeclarationName::StringLiteral(literal) => literal.value.to_string(),
            };
            let (refs, dynamic, unknown) = refs_for_module(module, scoping);
            (
                DeclarationRecord {
                    name: name.clone(),
                    names: vec![name],
                    kind: DeclarationKind::Namespace,
                    span: statement_span,
                    exported,
                    directly_exported: exported,
                    default,
                    type_only: false,
                    r#async: false,
                    directives: Vec::new(),
                    declarators: Vec::new(),
                    references: refs,
                },
                dynamic,
                unknown,
            )
        }
        Declaration::TSImportEqualsDeclaration(import) => {
            let name = import.id.name.to_string();
            (
                DeclarationRecord {
                    name: name.clone(),
                    names: vec![name],
                    kind: DeclarationKind::Variable,
                    span: statement_span,
                    exported,
                    directly_exported: exported,
                    default,
                    type_only: import.import_kind.is_type(),
                    r#async: false,
                    directives: Vec::new(),
                    declarators: Vec::new(),
                    references: ModuleRefs::default(),
                },
                Vec::new(),
                Vec::new(),
            )
        }
    }
}

pub(super) fn function_record(
    function: &Function<'_>,
    name: String,
    span: Span,
    exported: bool,
    default: bool,
    scoping: Option<&Scoping>,
) -> (DeclarationRecord, Vec<DynamicRecord>, Vec<UnknownRecord>) {
    let mut refs = scoping.map_or_else(RefCollector::default, RefCollector::new);
    refs.visit_function(function, oxc_syntax::scope::ScopeFlags::Function);
    let directives = function
        .body
        .as_ref()
        .map(|body| {
            body.directives
                .iter()
                .map(|directive| directive.directive.to_string())
                .collect()
        })
        .unwrap_or_default();
    let (references, dynamic, unknown) = refs.into_parts();
    let mut record = DeclarationRecord {
        name: name.clone(),
        names: vec![name],
        kind: DeclarationKind::Function,
        span,
        exported,
        directly_exported: exported,
        default,
        type_only: false,
        r#async: function.r#async,
        directives,
        declarators: Vec::new(),
        references,
    };
    // The function's own name is not a reference.
    record
        .references
        .identifiers
        .retain(|id| id != &record.name);
    record.references.free.retain(|id| id != &record.name);
    (record, dynamic, unknown)
}

pub(super) fn class_record(
    class: &Class<'_>,
    name: String,
    span: Span,
    exported: bool,
    default: bool,
    scoping: Option<&Scoping>,
) -> (DeclarationRecord, Vec<DynamicRecord>, Vec<UnknownRecord>) {
    let mut refs = scoping.map_or_else(RefCollector::default, RefCollector::new);
    refs.visit_class(class);
    let (references, dynamic, unknown) = refs.into_parts();
    let mut record = DeclarationRecord {
        name: name.clone(),
        names: vec![name],
        kind: DeclarationKind::Class,
        span,
        exported,
        directly_exported: exported,
        default,
        type_only: false,
        r#async: false,
        directives: Vec::new(),
        declarators: Vec::new(),
        references,
    };
    record
        .references
        .identifiers
        .retain(|id| id != &record.name);
    record.references.free.retain(|id| id != &record.name);
    (record, dynamic, unknown)
}

pub(super) fn refs_for_variable(
    variable: &oxc_ast::ast::VariableDeclaration<'_>,
    scoping: Option<&Scoping>,
) -> CollectedParts {
    let mut refs = scoping.map_or_else(RefCollector::default, RefCollector::new);
    refs.visit_variable_declaration(variable);
    refs.into_parts()
}

pub(super) fn refs_for_type_alias(
    alias: &oxc_ast::ast::TSTypeAliasDeclaration<'_>,
    scoping: Option<&Scoping>,
) -> CollectedParts {
    let mut refs = scoping.map_or_else(RefCollector::default, RefCollector::new);
    refs.visit_ts_type_alias_declaration(alias);
    refs.into_parts()
}

pub(super) fn refs_for_interface(
    interface: &oxc_ast::ast::TSInterfaceDeclaration<'_>,
    scoping: Option<&Scoping>,
) -> CollectedParts {
    let mut refs = scoping.map_or_else(RefCollector::default, RefCollector::new);
    refs.visit_ts_interface_declaration(interface);
    refs.into_parts()
}

pub(super) fn refs_for_enum(
    enumeration: &oxc_ast::ast::TSEnumDeclaration<'_>,
    scoping: Option<&Scoping>,
) -> CollectedParts {
    let mut refs = scoping.map_or_else(RefCollector::default, RefCollector::new);
    refs.visit_ts_enum_declaration(enumeration);
    refs.into_parts()
}

pub(super) fn refs_for_module(
    module: &oxc_ast::ast::TSModuleDeclaration<'_>,
    scoping: Option<&Scoping>,
) -> CollectedParts {
    let mut refs = scoping.map_or_else(RefCollector::default, RefCollector::new);
    refs.visit_ts_module_declaration(module);
    refs.into_parts()
}

pub(super) fn collect_expression_or_declaration_refs(
    statement: Option<&Statement<'_>>,
    default_kind: Option<&ExportDefaultDeclarationKind<'_>>,
    _source: &str,
    scoping: Option<&Scoping>,
) -> CollectedParts {
    let mut refs = scoping.map_or_else(RefCollector::default, RefCollector::new);
    if let Some(statement) = statement {
        refs.visit_statement(statement);
    }
    if let Some(kind) = default_kind {
        match kind {
            ExportDefaultDeclarationKind::FunctionDeclaration(function) => {
                refs.visit_function(function, oxc_syntax::scope::ScopeFlags::Function);
            }
            ExportDefaultDeclarationKind::ClassDeclaration(class) => refs.visit_class(class),
            other => {
                if let Some(expression) = other.as_expression() {
                    refs.visit_expression(expression);
                }
            }
        }
    }
    refs.into_parts()
}
