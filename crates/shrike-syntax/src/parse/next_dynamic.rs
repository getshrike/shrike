//! Detect the `next/dynamic` client-only escape hatch.
//!
//! `next/dynamic(() => import("./chart"), { ssr: false })` tells Next.js that
//! the target never renders on the server. The target still ships to the
//! browser, but the static client/server leak scan treats it as intentional
//! client-only code instead of a server boundary crossing, matching fallow
//! 3.45.0's `client_only_dynamic_import_spans` exclusion.

use std::collections::BTreeSet;

use oxc_ast::ast::{
    Argument, CallExpression, Expression, ImportExpression, ObjectPropertyKind, Program,
    PropertyKey,
};
use oxc_ast_visit::Visit;
use oxc_ast_visit::walk::{walk_call_expression, walk_import_expression};
use shrike_core::{LineIndex, Span};

use crate::summary::{BindingKind, DynamicKind, DynamicSpecifier, FileSummary, ImportRecord};

/// The specifiers of `import()` calls inside a literal
/// `next/dynamic(..., { ssr: false })` call. The caller stores them on the
/// summary so the graph builder can skip that edge when it is the only way the
/// target is reached.
pub(super) fn client_only_dynamic_specifiers(
    program: &Program<'_>,
    imports: &[ImportRecord],
) -> Vec<String> {
    let mut aliases = BTreeSet::new();
    let mut namespaces = BTreeSet::new();
    for import in imports {
        if import.source != "next/dynamic" || import.type_only {
            continue;
        }
        for binding in &import.bindings {
            if binding.type_only {
                continue;
            }
            match binding.kind {
                BindingKind::Default => {
                    aliases.insert(binding.local.clone());
                }
                BindingKind::Named
                    if matches!(binding.imported.as_str(), "default" | "dynamic") =>
                {
                    aliases.insert(binding.local.clone());
                }
                BindingKind::Namespace => {
                    namespaces.insert(binding.local.clone());
                }
                BindingKind::Named => {}
            }
        }
    }
    if aliases.is_empty() && namespaces.is_empty() {
        return Vec::new();
    }

    let mut visitor = ClientOnlyDynamicVisitor {
        aliases,
        namespaces,
        specifiers: Vec::new(),
    };
    visitor.visit_program(program);
    visitor.specifiers.sort();
    visitor.specifiers.dedup();
    visitor.specifiers
}

/// Complete the span of every literal `import()` record.
///
/// The collector records the byte range of the node; the line and column need
/// the source text. The narrowing passes that run next match a record by its
/// completed span and are defined for literal imports only, so every other
/// shape is completed later by [`finish_spans`].
pub(super) fn assign_dynamic_spans(
    source: &str,
    line_index: &LineIndex,
    summary: &mut FileSummary,
) {
    for record in &mut summary.dynamic {
        if record.kind == DynamicKind::Import
            && matches!(record.specifier, DynamicSpecifier::Literal(_))
        {
            complete_span(source, line_index, &mut record.span);
        }
    }
}

/// Complete the span of every remaining record: templates, globs, `require`,
/// workers, unbounded specifiers, and unknown accesses. A record without a
/// position is attributed to whatever is declared at byte 0 of the file, which
/// makes its targets depend on an unrelated declaration.
pub(super) fn finish_spans(source: &str, line_index: &LineIndex, summary: &mut FileSummary) {
    for record in &mut summary.dynamic {
        complete_span(source, line_index, &mut record.span);
    }
    for record in &mut summary.unknown {
        complete_span(source, line_index, &mut record.span);
    }
}

fn complete_span(source: &str, line_index: &LineIndex, span: &mut Span) {
    if span.line == 0 && span.end > span.start {
        *span = line_index.span(source, span.start, span.end);
    }
}

struct ClientOnlyDynamicVisitor {
    aliases: BTreeSet<String>,
    namespaces: BTreeSet<String>,
    specifiers: Vec<String>,
}

impl<'a> Visit<'a> for ClientOnlyDynamicVisitor {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if self.is_client_only_dynamic(call)
            && let Some(argument) = call.arguments.first()
        {
            let mut finder = ImportSpecifierFinder {
                specifiers: &mut self.specifiers,
            };
            finder.visit_argument(argument);
        }
        walk_call_expression(self, call);
    }
}

impl ClientOnlyDynamicVisitor {
    fn is_client_only_dynamic(&self, call: &CallExpression<'_>) -> bool {
        let is_dynamic = match &call.callee {
            Expression::Identifier(identifier) => self.aliases.contains(identifier.name.as_str()),
            Expression::StaticMemberExpression(member) => {
                member.property.name == "default"
                    && matches!(
                        &member.object,
                        Expression::Identifier(identifier)
                            if self.namespaces.contains(identifier.name.as_str())
                    )
            }
            _ => false,
        };
        if !is_dynamic {
            return false;
        }
        let Some(Expression::ObjectExpression(options)) =
            call.arguments.get(1).and_then(Argument::as_expression)
        else {
            return false;
        };
        options.properties.iter().any(|property| {
            let ObjectPropertyKind::ObjectProperty(property) = property else {
                return false;
            };
            if property.computed {
                return false;
            }
            let key = match &property.key {
                PropertyKey::StaticIdentifier(identifier) => identifier.name.as_str(),
                PropertyKey::StringLiteral(literal) => literal.value.as_str(),
                _ => return false,
            };
            key == "ssr"
                && matches!(&property.value, Expression::BooleanLiteral(literal) if !literal.value)
        })
    }
}

struct ImportSpecifierFinder<'a> {
    specifiers: &'a mut Vec<String>,
}

impl<'a> Visit<'a> for ImportSpecifierFinder<'_> {
    fn visit_import_expression(&mut self, import: &ImportExpression<'a>) {
        if let Expression::StringLiteral(literal) = &import.source {
            self.specifiers.push(literal.value.to_string());
        }
        walk_import_expression(self, import);
    }
}
