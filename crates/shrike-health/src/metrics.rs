//! AST walk and metric computation.

use std::collections::{BTreeMap, BTreeSet};

use oxc_ast::ast::{
    ArrowFunctionExpression, BindingPattern, BindingPatternKind, CatchClause,
    ConditionalExpression, DoWhileStatement, ForInStatement, ForOfStatement, ForStatement,
    Function, FunctionBody, IfStatement, LogicalExpression, LogicalOperator, SwitchCase,
    SwitchStatement, WhileStatement,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_span::{SourceType, Span as OxcSpan};
use rayon::prelude::*;
use shrike_core::{
    DEFAULT_REPORT_SCHEMA_VERSION, FastMap, LineIndex, fast_map_with_capacity, is_declaration_file,
};

use crate::types::{
    FileHealth, FunctionHealth, HealthInput, HealthOptions, HealthReport, HealthSummary, Hotspot,
};

/// Cyclomatic and cognitive counter for one function body.
#[derive(Debug)]
struct Counter {
    cyclomatic: u32,
    cognitive: u32,
    nesting: u32,
    max_nesting: u32,
}

impl Default for Counter {
    fn default() -> Self {
        Self {
            cyclomatic: 1,
            cognitive: 0,
            nesting: 0,
            max_nesting: 0,
        }
    }
}

impl Counter {
    fn enter(&mut self) {
        self.nesting += 1;
        self.max_nesting = self.max_nesting.max(self.nesting);
    }

    fn exit(&mut self) {
        self.nesting = self.nesting.saturating_sub(1);
    }

    fn decision(&mut self) {
        self.cyclomatic += 1;
        self.cognitive += 1 + self.nesting;
    }
}

impl<'a> Visit<'a> for Counter {
    fn visit_if_statement(&mut self, it: &IfStatement<'a>) {
        self.decision();
        self.visit_expression(&it.test);
        self.enter();
        self.visit_statement(&it.consequent);
        self.exit();
        if let Some(alternate) = &it.alternate {
            if matches!(alternate, oxc_ast::ast::Statement::IfStatement(_)) {
                // `else if` continues the chain instead of nesting.
                self.visit_statement(alternate);
            } else {
                self.cognitive += 1;
                self.enter();
                self.visit_statement(alternate);
                self.exit();
            }
        }
    }

    fn visit_for_statement(&mut self, it: &ForStatement<'a>) {
        self.decision();
        if let Some(init) = &it.init {
            self.visit_for_statement_init(init);
        }
        if let Some(test) = &it.test {
            self.visit_expression(test);
        }
        if let Some(update) = &it.update {
            self.visit_expression(update);
        }
        self.enter();
        self.visit_statement(&it.body);
        self.exit();
    }

    fn visit_for_in_statement(&mut self, it: &ForInStatement<'a>) {
        self.decision();
        self.visit_for_statement_left(&it.left);
        self.visit_expression(&it.right);
        self.enter();
        self.visit_statement(&it.body);
        self.exit();
    }

    fn visit_for_of_statement(&mut self, it: &ForOfStatement<'a>) {
        self.decision();
        self.visit_for_statement_left(&it.left);
        self.visit_expression(&it.right);
        self.enter();
        self.visit_statement(&it.body);
        self.exit();
    }

    fn visit_while_statement(&mut self, it: &WhileStatement<'a>) {
        self.decision();
        self.visit_expression(&it.test);
        self.enter();
        self.visit_statement(&it.body);
        self.exit();
    }

    fn visit_do_while_statement(&mut self, it: &DoWhileStatement<'a>) {
        self.decision();
        self.enter();
        self.visit_statement(&it.body);
        self.exit();
        self.visit_expression(&it.test);
    }

    fn visit_switch_statement(&mut self, it: &SwitchStatement<'a>) {
        self.cognitive += 1 + self.nesting;
        self.visit_expression(&it.discriminant);
        self.enter();
        for case in &it.cases {
            self.visit_switch_case(case);
        }
        self.exit();
    }

    fn visit_switch_case(&mut self, it: &SwitchCase<'a>) {
        if it.test.is_some() {
            self.cyclomatic += 1;
        }
        if let Some(test) = &it.test {
            self.visit_expression(test);
        }
        for statement in &it.consequent {
            self.visit_statement(statement);
        }
    }

    fn visit_catch_clause(&mut self, it: &CatchClause<'a>) {
        self.cyclomatic += 1;
        self.cognitive += 1 + self.nesting;
        if let Some(param) = &it.param {
            self.visit_catch_parameter(param);
        }
        self.enter();
        self.visit_block_statement(&it.body);
        self.exit();
    }

    fn visit_logical_expression(&mut self, it: &LogicalExpression<'a>) {
        if matches!(
            it.operator,
            LogicalOperator::And | LogicalOperator::Or | LogicalOperator::Coalesce
        ) {
            self.cyclomatic += 1;
            self.cognitive += 1;
        }
        self.visit_expression(&it.left);
        self.visit_expression(&it.right);
    }

    fn visit_conditional_expression(&mut self, it: &ConditionalExpression<'a>) {
        self.cyclomatic += 1;
        self.cognitive += 1;
        self.visit_expression(&it.test);
        self.visit_expression(&it.consequent);
        self.visit_expression(&it.alternate);
    }

    // Nested functions are measured separately.
    fn visit_function(&mut self, _it: &Function<'a>, _flags: oxc_syntax::scope::ScopeFlags) {}

    fn visit_arrow_function_expression(&mut self, _it: &ArrowFunctionExpression<'a>) {}
}

struct Collector<'a> {
    path: &'a str,
    line_index: &'a LineIndex,
    functions: Vec<FunctionHealth>,
    seen: BTreeSet<u32>,
}

impl<'a> Collector<'a> {
    fn record(
        &mut self,
        name: Option<&str>,
        span: OxcSpan,
        params: &oxc_ast::ast::FormalParameters<'a>,
        body: &FunctionBody<'a>,
    ) {
        if !self.seen.insert(span.start) {
            return;
        }
        let mut counter = Counter::default();
        counter.visit_function_body(body);
        let start_line = self.line_index.line_of(span.start);
        let end_line = self
            .line_index
            .line_of(span.end.saturating_sub(1).max(span.start));
        let name = name.unwrap_or("anonymous");
        self.functions.push(FunctionHealth {
            symbol: format!("{}#{name}", self.path),
            file: self.path.to_string(),
            cyclomatic: counter.cyclomatic,
            cognitive: counter.cognitive,
            lines: end_line.saturating_sub(start_line) + 1,
            params: u32::try_from(params.items.len() + usize::from(params.rest.is_some()))
                .unwrap_or(u32::MAX),
            nesting: counter.max_nesting,
            crap_basis_points: None,
            start_line,
            end_line,
        });
    }
}

fn binding_name<'a>(pattern: &'a BindingPattern<'a>) -> Option<&'a str> {
    match &pattern.kind {
        BindingPatternKind::BindingIdentifier(identifier) => Some(identifier.name.as_str()),
        _ => None,
    }
}

impl<'a> Visit<'a> for Collector<'a> {
    fn visit_function(&mut self, it: &Function<'a>, flags: oxc_syntax::scope::ScopeFlags) {
        let name = it.id.as_ref().map(|identifier| identifier.name.as_str());
        if let Some(body) = &it.body {
            self.record(name, it.span, &it.params, body);
        }
        walk::walk_function(self, it, flags);
    }

    fn visit_variable_declarator(&mut self, it: &oxc_ast::ast::VariableDeclarator<'a>) {
        let name = binding_name(&it.id);
        if let Some(init) = &it.init {
            match init {
                oxc_ast::ast::Expression::ArrowFunctionExpression(arrow) => {
                    self.record(name, arrow.span, &arrow.params, &arrow.body);
                }
                oxc_ast::ast::Expression::FunctionExpression(function) => {
                    if let Some(body) = &function.body {
                        self.record(name, function.span, &function.params, body);
                    }
                }
                _ => {}
            }
        }
        walk::walk_variable_declarator(self, it);
    }

    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        self.record(None, it.span, &it.params, &it.body);
        walk::walk_arrow_function_expression(self, it);
    }
}

fn source_type(path: &str) -> SourceType {
    SourceType::from_path(path).unwrap_or_else(|_| SourceType::tsx())
}

/// Compute cyclomatic complexity for every function in one source string.
/// Returned values are ordered by source position; this helper exists for tests
/// and documentation, not for the report path.
#[must_use]
pub fn cyclomatic_of(source: &str) -> Vec<u32> {
    let allocator = oxc_allocator::Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::tsx()).parse();
    let line_index = LineIndex::new(source);
    let mut collector = Collector {
        path: "test.ts",
        line_index: &line_index,
        functions: Vec::new(),
        seen: BTreeSet::new(),
    };
    collector.visit_program(&parsed.program);
    collector
        .functions
        .into_iter()
        .map(|function| function.cyclomatic)
        .collect()
}

/// Compute a health report. Generated and unparsed files are excluded.
#[must_use]
pub fn analyze(inputs: &[HealthInput], options: &HealthOptions, graph_hash: &str) -> HealthReport {
    let mut functions: Vec<FunctionHealth> = inputs
        .par_iter()
        .filter_map(|input| {
            if input.generated || input.parse_status != "ok" || is_declaration_file(&input.path) {
                return None;
            }
            let allocator = oxc_allocator::Allocator::default();
            let parsed = Parser::new(&allocator, &input.source, source_type(&input.path)).parse();
            if !parsed.errors.is_empty() {
                return None;
            }
            let line_index = LineIndex::new(&input.source);
            let mut collector = Collector {
                path: &input.path,
                line_index: &line_index,
                functions: Vec::new(),
                seen: BTreeSet::new(),
            };
            collector.visit_program(&parsed.program);
            Some(collector.functions)
        })
        .flatten()
        .collect();
    functions.sort_by(|left, right| {
        right
            .cyclomatic
            .cmp(&left.cyclomatic)
            .then_with(|| left.symbol.cmp(&right.symbol))
            .then_with(|| left.start_line.cmp(&right.start_line))
    });

    let coverage: FastMap<&str, u32> = options
        .coverage
        .iter()
        .map(|entry| {
            (
                entry.symbol.as_str(),
                entry.covered_basis_points.min(10_000),
            )
        })
        .collect();
    for function in &mut functions {
        if let Some(covered) = coverage.get(function.symbol.as_str()) {
            let complexity = u64::from(function.cyclomatic);
            let uncovered = 10_000 - u64::from(*covered);
            // CRAP = comp^2 * (1 - coverage)^2 + comp, in basis points.
            function.crap_basis_points = Some(
                complexity * complexity * uncovered * uncovered / 10_000 + complexity * 10_000,
            );
        }
    }

    let mut input_lines: FastMap<&str, u32> = fast_map_with_capacity(inputs.len());
    for input in inputs {
        input_lines
            .entry(input.path.as_str())
            .or_insert(input.lines);
    }

    let mut by_file: BTreeMap<&str, Vec<&FunctionHealth>> = BTreeMap::new();
    for function in &functions {
        by_file
            .entry(function.file.as_str())
            .or_default()
            .push(function);
    }
    let files: Vec<FileHealth> = by_file
        .into_iter()
        .map(|(path, entries)| {
            let lines = input_lines.get(path).copied().unwrap_or(0);
            FileHealth {
                path: path.to_string(),
                functions: u32::try_from(entries.len()).unwrap_or(0),
                lines,
                max_cyclomatic: entries
                    .iter()
                    .map(|entry| entry.cyclomatic)
                    .max()
                    .unwrap_or(0),
                max_cognitive: entries
                    .iter()
                    .map(|entry| entry.cognitive)
                    .max()
                    .unwrap_or(0),
            }
        })
        .collect();

    let high_complexity = functions
        .iter()
        .filter(|function| function.cyclomatic > options.complexity_threshold)
        .count();
    let high_crap = functions
        .iter()
        .filter(|function| {
            function
                .crap_basis_points
                .is_some_and(|value| value > u64::from(options.crap_threshold) * 100)
        })
        .count();

    let mut hotspots = Vec::new();
    if options.hotspots {
        let churn: BTreeMap<&str, u32> = options
            .churn
            .iter()
            .map(|entry| (entry.file.as_str(), entry.commits))
            .collect();
        for file in &files {
            let Some(commits) = churn.get(file.path.as_str()) else {
                continue;
            };
            hotspots.push(Hotspot {
                symbol: file.path.clone(),
                file: file.path.clone(),
                cyclomatic: file.max_cyclomatic,
                churn: *commits,
                score: u64::from(file.max_cyclomatic) * u64::from(*commits),
            });
        }
        hotspots.sort_by(|left, right| {
            right
                .score
                .cmp(&left.score)
                .then_with(|| left.file.cmp(&right.file))
        });
    }

    HealthReport {
        schema_version: DEFAULT_REPORT_SCHEMA_VERSION.to_string(),
        graph_hash: graph_hash.to_string(),
        summary: HealthSummary {
            functions: u32::try_from(functions.len()).unwrap_or(0),
            files: u32::try_from(files.len()).unwrap_or(0),
            high_complexity: u32::try_from(high_complexity).unwrap_or(0),
            high_crap: u32::try_from(high_crap).unwrap_or(0),
        },
        functions,
        files,
        hotspots,
    }
}
