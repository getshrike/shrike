//! Differential check against the TypeScript compiler's AST.
//!
//! `scripts/check-parser-oracle.mjs` derives the expected declaration names,
//! imports, and export statements for each case with the TypeScript compiler.
//! This test parses the same source with Shrike and compares the summary. The
//! oracle is a finite, explicit domain: it proves agreement for these syntax
//! families, not for every TypeScript program.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use serde::Deserialize;
use shrike_syntax::{BindingKind, ParseStatus, parse_source};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Oracle {
    schema_version: String,
    typescript: String,
    cases: Vec<OracleCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OracleCase {
    id: String,
    file: String,
    source: String,
    declarations: Vec<String>,
    imports: Vec<OracleImport>,
    local_exports: Vec<OracleLocalExport>,
    re_exports: Vec<OracleReExport>,
    export_alls: Vec<OracleExportAll>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OracleImport {
    source: String,
    bindings: Vec<OracleBinding>,
    type_only: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OracleBinding {
    imported: String,
    local: String,
    kind: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OracleLocalExport {
    local: String,
    exported: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OracleReExport {
    imported: String,
    exported: String,
    source: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OracleExportAll {
    source: String,
    exported: Option<String>,
}

type ImportShape = (String, bool, Vec<(String, String, String)>);
type LocalExportShape = (String, String);
type ReExportShape = (String, String, String);
type ExportAllShape = (String, Option<String>);

fn binding_kind(kind: BindingKind) -> &'static str {
    match kind {
        BindingKind::Named => "named",
        BindingKind::Default => "default",
        BindingKind::Namespace => "namespace",
    }
}

#[test]
fn shrike_summaries_match_the_typescript_compiler_for_the_oracle_cases() {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/parser-oracle/oracle.json");
    let oracle: Oracle = serde_json::from_str(
        &fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("read {}: {error}", path.display())),
    )
    .unwrap_or_else(|error| panic!("parse {}: {error}", path.display()));
    assert_eq!(oracle.schema_version, "1.0");
    assert!(
        !oracle.typescript.is_empty(),
        "the oracle must name the reference TypeScript version"
    );
    assert!(oracle.cases.len() >= 15, "oracle shrank unexpectedly");

    let mut failures = Vec::new();
    for case in &oracle.cases {
        let summary = parse_source(&case.file, &case.source);
        if summary.parse_status != ParseStatus::Ok {
            failures.push(format!(
                "{}: parse {:?}: {}",
                case.id,
                summary.parse_status,
                summary.parse_message.as_deref().unwrap_or("")
            ));
            continue;
        }

        let declarations: BTreeSet<String> = summary
            .declarations
            .iter()
            .flat_map(|declaration| declaration.names.iter().cloned())
            .collect();
        let expected_declarations: BTreeSet<String> = case.declarations.iter().cloned().collect();
        if declarations != expected_declarations {
            failures.push(format!(
                "{}: declarations {declarations:?} != {expected_declarations:?}",
                case.id
            ));
        }

        let imports: BTreeSet<ImportShape> = summary
            .imports
            .iter()
            .map(|import| {
                let mut bindings: Vec<(String, String, String)> = import
                    .bindings
                    .iter()
                    .map(|binding| {
                        (
                            binding.imported.clone(),
                            binding.local.clone(),
                            binding_kind(binding.kind).to_string(),
                        )
                    })
                    .collect();
                bindings.sort();
                (import.source.clone(), import.type_only, bindings)
            })
            .collect();
        let expected_imports: BTreeSet<ImportShape> = case
            .imports
            .iter()
            .map(|import| {
                let mut bindings: Vec<(String, String, String)> = import
                    .bindings
                    .iter()
                    .map(|binding| {
                        (
                            binding.imported.clone(),
                            binding.local.clone(),
                            binding.kind.clone(),
                        )
                    })
                    .collect();
                bindings.sort();
                (import.source.clone(), import.type_only, bindings)
            })
            .collect();
        if imports != expected_imports {
            failures.push(format!(
                "{}: imports {imports:?} != {expected_imports:?}",
                case.id
            ));
        }

        let local_exports: BTreeSet<LocalExportShape> = summary
            .local_exports
            .iter()
            .map(|record| (record.local.clone(), record.exported.clone()))
            .collect();
        let expected_local_exports: BTreeSet<LocalExportShape> = case
            .local_exports
            .iter()
            .map(|record| (record.local.clone(), record.exported.clone()))
            .collect();
        if local_exports != expected_local_exports {
            failures.push(format!(
                "{}: local exports {local_exports:?} != {expected_local_exports:?}",
                case.id
            ));
        }

        let re_exports: BTreeSet<ReExportShape> = summary
            .re_exports
            .iter()
            .map(|record| {
                (
                    record.imported.clone(),
                    record.exported.clone(),
                    record.source.clone(),
                )
            })
            .collect();
        let expected_re_exports: BTreeSet<ReExportShape> = case
            .re_exports
            .iter()
            .map(|record| {
                (
                    record.imported.clone(),
                    record.exported.clone(),
                    record.source.clone(),
                )
            })
            .collect();
        if re_exports != expected_re_exports {
            failures.push(format!(
                "{}: re-exports {re_exports:?} != {expected_re_exports:?}",
                case.id
            ));
        }

        let export_alls: BTreeSet<ExportAllShape> = summary
            .export_alls
            .iter()
            .map(|record| (record.source.clone(), record.exported.clone()))
            .collect();
        let expected_export_alls: BTreeSet<ExportAllShape> = case
            .export_alls
            .iter()
            .map(|record| (record.source.clone(), record.exported.clone()))
            .collect();
        if export_alls != expected_export_alls {
            failures.push(format!(
                "{}: export-alls {export_alls:?} != {expected_export_alls:?}",
                case.id
            ));
        }
    }

    assert!(
        failures.is_empty(),
        "{} oracle case(s) disagree with TypeScript:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
