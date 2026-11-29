//! Literal dead-branch detection.
//!
//! Two shapes are provable from syntax alone and are removable without a
//! rewrite:
//!
//! - `if (false) { ... }` with no `else`: the whole statement is dead;
//! - `if (true) { ... } else { ... }`: the alternate is dead.
//!
//! Anything else (a non-literal test, or `if (false) ... else ...`) needs a
//! transform that keeps the live branch, so it is left to the flag analysis or
//! to manual review.

use oxc_ast::ast::{Expression, IfStatement, Program};
use oxc_ast_visit::Visit;
use oxc_ast_visit::walk::walk_if_statement;
use oxc_span::{GetSpan, Span};
use shrike_core::LineIndex;

use crate::summary::DeadBranchRecord;

pub(super) fn detect(
    program: &Program<'_>,
    source: &str,
    line_index: &LineIndex,
) -> Vec<DeadBranchRecord> {
    let mut visitor = DeadBranchVisitor {
        source,
        line_index,
        found: Vec::new(),
    };
    visitor.visit_program(program);
    visitor.found.sort_by(|left, right| {
        left.span
            .start
            .cmp(&right.span.start)
            .then_with(|| left.removal_span.start.cmp(&right.removal_span.start))
    });
    visitor.found
}

struct DeadBranchVisitor<'a> {
    source: &'a str,
    line_index: &'a LineIndex,
    found: Vec<DeadBranchRecord>,
}

impl<'a> Visit<'a> for DeadBranchVisitor<'_> {
    fn visit_if_statement(&mut self, statement: &IfStatement<'a>) {
        let literal = match &statement.test {
            Expression::BooleanLiteral(literal) => Some(literal.value),
            _ => None,
        };
        match literal {
            // The whole statement never executes. Do not descend: any nested
            // finding would be removed by the same span.
            Some(false) if statement.alternate.is_none() => {
                self.record(false, "then", statement.span, statement.span);
                return;
            }
            // The alternate never executes. Keep walking the live consequent,
            // but skip the removed branch.
            Some(true) if statement.alternate.is_some() => {
                let removal = Span::new(statement.consequent.span().end, statement.span.end);
                if removal.start < removal.end {
                    self.record(true, "else", statement.span, removal);
                    self.visit_statement(&statement.consequent);
                    return;
                }
            }
            _ => {}
        }
        walk_if_statement(self, statement);
    }
}

impl DeadBranchVisitor<'_> {
    fn record(&mut self, test: bool, branch: &str, anchor: Span, removal: Span) {
        self.found.push(DeadBranchRecord {
            test: if test { "true" } else { "false" }.to_string(),
            branch: branch.to_string(),
            span: self.line_index.span(self.source, anchor.start, anchor.end),
            removal_span: self
                .line_index
                .span(self.source, removal.start, removal.end),
        });
    }
}

#[cfg(test)]
mod tests {
    use crate::parse::parse_source;

    fn records(source: &str) -> Vec<crate::summary::DeadBranchRecord> {
        parse_source("src/branch.ts", source).dead_branches
    }

    #[test]
    fn false_without_else_removes_the_whole_statement() {
        let source =
            "export function run() {\n  if (false) {\n    return 1;\n  }\n  return 2;\n}\n";
        let found = records(source);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].test, "false");
        assert_eq!(found[0].branch, "then");
        assert_eq!(found[0].span.line, 2);
        assert_eq!(found[0].removal_span.line, 2);
        assert_eq!(found[0].removal_span.end_line, 4);
        assert_eq!(
            &source[found[0].removal_span.start as usize..found[0].removal_span.end as usize],
            "if (false) {\n    return 1;\n  }"
        );
    }

    #[test]
    fn true_with_else_removes_only_the_alternate() {
        let source = "export function run() {\n  if (true) {\n    return 1;\n  } else {\n    return 2;\n  }\n}\n";
        let found = records(source);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].test, "true");
        assert_eq!(found[0].branch, "else");
        assert_eq!(
            &source[found[0].removal_span.start as usize..found[0].removal_span.end as usize],
            " else {\n    return 2;\n  }"
        );
    }

    #[test]
    fn live_and_transformable_shapes_are_not_reported() {
        let source = concat!(
            "export function run(flag: boolean) {\n",
            "  if (true) { return 1; }\n",
            "  if (flag) { return 2; }\n",
            "  if (false) { return 3; } else { return 4; }\n",
            "  return 5;\n",
            "}\n",
        );
        assert!(records(source).is_empty());
    }

    #[test]
    fn a_removed_branch_does_not_report_nested_branches() {
        let source =
            "export function run() {\n  if (false) {\n    if (false) { return 1; }\n  }\n}\n";
        let found = records(source);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].span.line, 2);
    }
}
