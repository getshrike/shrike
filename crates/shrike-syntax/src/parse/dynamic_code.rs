//! Dynamic code widens liveness to the whole file.
//!
//! `eval` and `new Function` can read any binding in the surrounding scope, so
//! a static reference graph cannot prove that a symbol in the same file is
//! dead. The parser records one file-scope unknown per file; the graph seeds
//! every symbol in that file as live. This is deliberately conservative: a
//! local function named `eval` also blocks the file.

use oxc_ast::ast::{CallExpression, Expression, NewExpression, Program};
use oxc_ast_visit::Visit;
use oxc_ast_visit::walk::{walk_call_expression, walk_new_expression};
use shrike_core::LineIndex;

use crate::summary::{UnknownRecord, UnknownScope};

pub(super) fn detect(
    program: &Program<'_>,
    source: &str,
    line_index: &LineIndex,
) -> Option<UnknownRecord> {
    let mut visitor = DynamicCodeVisitor { span: None };
    visitor.visit_program(program);
    let span = visitor.span?;
    Some(UnknownRecord {
        reason: "eval or new Function can reach any binding in this file".to_string(),
        scope: UnknownScope::File,
        span: line_index.span(source, span.start, span.end),
    })
}

struct DynamicCodeVisitor {
    span: Option<oxc_span::Span>,
}

impl<'a> Visit<'a> for DynamicCodeVisitor {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if self.span.is_none() && is_eval_callee(&call.callee) {
            self.span = Some(call.span);
        }
        walk_call_expression(self, call);
    }

    fn visit_new_expression(&mut self, new: &NewExpression<'a>) {
        if self.span.is_none() {
            if let Expression::Identifier(callee) = &new.callee {
                if callee.name == "Function" {
                    self.span = Some(new.span);
                }
            }
        }
        walk_new_expression(self, new);
    }
}

fn is_eval_callee(callee: &Expression<'_>) -> bool {
    match callee {
        Expression::Identifier(identifier) => identifier.name == "eval",
        Expression::StaticMemberExpression(member) => {
            member.property.name == "eval"
                && matches!(
                    &member.object,
                    Expression::Identifier(object)
                        if matches!(object.name.as_str(), "globalThis" | "window" | "self")
                )
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use crate::parse::parse_source;
    use crate::summary::UnknownScope;

    fn has_file_scope(source: &str) -> bool {
        parse_source("src/dynamic.ts", source)
            .unknown
            .iter()
            .any(|record| matches!(record.scope, UnknownScope::File))
    }

    #[test]
    fn direct_eval_blocks_the_file() {
        assert!(has_file_scope("export const value = 1;\neval('value');\n"));
    }

    #[test]
    fn global_eval_blocks_the_file() {
        assert!(has_file_scope(
            "export const value = 1;\nglobalThis.eval('value');\n"
        ));
    }

    #[test]
    fn new_function_blocks_the_file() {
        assert!(has_file_scope(
            "export const value = 1;\nnew Function('return value')();\n"
        ));
    }

    #[test]
    fn similar_names_do_not_block_the_file() {
        assert!(!has_file_scope(
            "export const value = 1;\nfunction evaluate() { return value; }\nevaluate();\n"
        ));
        assert!(!has_file_scope(
            "export const value = 1;\nconst Functionality = class {};\nnew Functionality();\n"
        ));
    }

    #[test]
    fn span_points_at_the_dynamic_call() {
        let summary = parse_source(
            "src/dynamic.ts",
            "export const value = 1;\nexport function run() { return eval('value'); }\n",
        );
        let record = summary
            .unknown
            .iter()
            .find(|record| matches!(record.scope, UnknownScope::File))
            .expect("file-scope unknown");
        assert_eq!(record.span.line, 2);
        assert!(record.reason.contains("eval"));
    }
}
