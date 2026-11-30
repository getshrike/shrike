use std::collections::{BTreeMap, BTreeSet};

use oxc_ast::ast::{
    Class, Declaration, ExportDefaultDeclarationKind, Function, Program, Statement,
    TSModuleDeclarationName,
};
use oxc_ast_visit::Visit;
use oxc_semantic::Scoping;
use shrike_core::{LineIndex, Span};

use crate::summary::{
    DeclarationKind, DeclarationRecord, DeclaratorRecord, DynamicRecord, FileSummary, ModuleRefs,
    UnknownRecord,
};

use super::collector::RefCollector;
use super::refs::{binding_names, span_of};

type CollectedParts = (ModuleRefs, Vec<DynamicRecord>, Vec<UnknownRecord>);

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
                if let Some(Declaration::FunctionDeclaration(function)) = &export.declaration {
                    if function.body.is_some() {
                        spans.insert((export.span.start, export.span.end));
                    }
                }
            }
            Statement::ExportDefaultDeclaration(export) => {
                if let ExportDefaultDeclarationKind::FunctionDeclaration(function) =
                    &export.declaration
                {
                    if function.body.is_some() {
                        spans.insert((export.span.start, export.span.end));
                    }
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
