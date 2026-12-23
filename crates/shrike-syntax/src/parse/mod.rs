//! `oxc_parser` integration and summary extraction.
//!
//! Rule B2: semantics come from the AST, never from a text scan. The AST is
//! dropped at the end of this function; only the summary survives.

use oxc_ast::ast::Program;
use oxc_parser::Parser;
use oxc_semantic::Semantic;
use oxc_span::SourceType;
use shrike_core::{Diagnostic, LineIndex, content_hash, is_component_file, is_declaration_file};

use crate::summary::{FileSummary, ModuleRefs, ParseStatus};

mod assertion_uses;
mod classes;
mod collector;
mod component_loader;
mod component_props;
mod dead_branch;
mod declarations;
mod dynamic_code;
mod enums;
mod html;
mod mdx;
mod namespaces;
mod next_dynamic;
mod next_segment;
mod pages_router;
mod refs;
mod returned_imports;
mod server_actions;
mod sfc;
mod specifier;
mod statements;
mod type_refs;

#[cfg(test)]
mod tests;

/// Parse a plain JavaScript or TypeScript module and run `visit` with its AST
/// and lexical scopes.
///
/// This is the entry point for opt-in analyses that need call expressions or
/// identifier bindings rather than the summary records. It refuses parse
/// errors and unsupported extensions so a caller never treats a partial AST as
/// complete source. Component formats are intentionally excluded: their
/// executable body needs the framework extraction in [`parse_source`].
pub fn with_semantic<R>(
    path: &str,
    source: &str,
    visit: impl FnOnce(&Program<'_>, &Semantic<'_>) -> R,
) -> Option<R> {
    let source_type = source_type_for(path)?;
    let allocator = oxc_allocator::Allocator::default();
    let parsed = Parser::new(&allocator, source, source_type).parse();
    if !parsed.errors.is_empty() {
        return None;
    }
    let semantic = oxc_semantic::SemanticBuilder::new()
        .build(&parsed.program)
        .semantic;
    Some(visit(&parsed.program, &semantic))
}

/// The parser mode used for a supported JavaScript or TypeScript path.
fn source_type_for(path: &str) -> Option<SourceType> {
    let source_type = SourceType::from_path(path).ok()?;
    let lower = path.to_ascii_lowercase();
    Some(if lower.ends_with(".js") {
        // Modern `.js` files are ESM and commonly contain JSX (Next.js,
        // Gatsby, Create React App). Treat them as modules so top-level await
        // and import/export parse correctly.
        SourceType::mjs().with_jsx(true)
    } else if lower.ends_with(".mjs") || lower.ends_with(".cjs") {
        source_type.with_jsx(true)
    } else {
        source_type
    })
}

/// Parse source text and build a deterministic summary.
#[must_use]
pub fn parse_source(path: &str, source: &str) -> FileSummary {
    let hash = content_hash(source);
    let module_kind = module_kind(path).to_string();
    let line_index = LineIndex::new(source);
    let line_count = line_index.line_count();
    let generated = looks_generated(source);

    if path.to_ascii_lowercase().ends_with(".html") {
        return html::parse(path, source, hash, &line_index, line_count, generated);
    }

    if path.to_ascii_lowercase().ends_with(".mdx") || path.to_ascii_lowercase().ends_with(".md") {
        return mdx::parse(path, source, hash, &line_index, line_count, generated);
    }

    let extracted = if is_component_file(path) {
        sfc::extract(source, path.to_ascii_lowercase().ends_with(".astro"))
    } else {
        None
    };
    let mut component_source = None;
    let source_type = match source_type_for(path) {
        Some(source_type) => source_type,
        None => {
            let component = is_component_file(path);
            if let Some(extracted) = extracted {
                let source_type = extracted.source_type;
                component_source = Some(extracted.source);
                source_type
            } else {
                let diagnostics = if component {
                    vec![
                        Diagnostic::info(shrike_core::DiagnosticCategory::Other, false, "framework_component",
                            "framework component body is not parsed; it is never a deletion candidate",
                        )
                        .in_file(path),
                    ]
                } else {
                    vec![
                        Diagnostic::warning(
                            shrike_core::DiagnosticCategory::Other,
                            true,
                            "unsupported_extension",
                            "file is not a supported JavaScript or TypeScript source",
                        )
                        .in_file(path),
                    ]
                };
                return FileSummary {
                    path: path.to_string(),
                    content_hash: hash,
                    module_kind,
                    parse_status: ParseStatus::Skipped,
                    parse_message: Some("unsupported source extension".to_string()),
                    line_count,
                    directives: Vec::new(),
                    server_action_module: false,
                    inline_server_action_exports: Vec::new(),
                    invalid_server_exports: Vec::new(),
                    next_segment_exports: Vec::new(),
                    exported_const_values: Vec::new(),
                    default_export_local: None,
                    default_export_has_get_initial_props: false,
                    pages_config_runtime: None,
                    unused_page_data_keys: Vec::new(),
                    misplaced_directives: Vec::new(),
                    component_props: Vec::new(),
                    component_contracts: Vec::new(),
                    jsx_uses: Vec::new(),
                    jsx_namespace_uses: Vec::new(),
                    component_value_uses: Vec::new(),
                    enums: Vec::new(),
                    classes: Vec::new(),
                    class_bindings: Vec::new(),
                    class_value_escapes: Vec::new(),
                    namespaces: Vec::new(),
                    namespace_member_uses: Vec::new(),
                    imports: Vec::new(),
                    declarations: Vec::new(),
                    local_exports: Vec::new(),
                    re_exports: Vec::new(),
                    export_alls: Vec::new(),
                    module_refs: ModuleRefs::default(),
                    void_refs: Vec::new(),
                    type_refs: Vec::new(),
                    type_imports: Vec::new(),
                    ambient_modules: Vec::new(),
                    dynamic: Vec::new(),
                    client_only_dynamic_specifiers: Vec::new(),
                    unknown: Vec::new(),
                    dead_branches: Vec::new(),
                    generated,
                    diagnostics,
                };
            }
        }
    };

    let allocator = oxc_allocator::Allocator::default();
    let parsed = Parser::new(
        &allocator,
        component_source.as_deref().unwrap_or(source),
        source_type,
    )
    .parse();
    if !parsed.errors.is_empty() {
        let message = parsed
            .errors
            .first()
            .map_or_else(|| "parse error".to_string(), ToString::to_string);
        let message = message.lines().next().unwrap_or("parse error").to_string();
        return FileSummary {
            path: path.to_string(),
            content_hash: hash,
            module_kind,
            parse_status: ParseStatus::Error,
            parse_message: Some(message.clone()),
            line_count,
            directives: Vec::new(),
            server_action_module: false,
            inline_server_action_exports: Vec::new(),
            invalid_server_exports: Vec::new(),
            next_segment_exports: Vec::new(),
            exported_const_values: Vec::new(),
            default_export_local: None,
            default_export_has_get_initial_props: false,
            pages_config_runtime: None,
            unused_page_data_keys: Vec::new(),
            misplaced_directives: Vec::new(),
            component_props: Vec::new(),
            component_contracts: Vec::new(),
            jsx_uses: Vec::new(),
            jsx_namespace_uses: Vec::new(),
            component_value_uses: Vec::new(),
            enums: Vec::new(),
            classes: Vec::new(),
            class_bindings: Vec::new(),
            class_value_escapes: Vec::new(),
            namespaces: Vec::new(),
            namespace_member_uses: Vec::new(),
            imports: Vec::new(),
            declarations: Vec::new(),
            local_exports: Vec::new(),
            re_exports: Vec::new(),
            export_alls: Vec::new(),
            module_refs: ModuleRefs::default(),
            void_refs: Vec::new(),
            type_refs: Vec::new(),
            type_imports: Vec::new(),
            ambient_modules: Vec::new(),
            dynamic: Vec::new(),
            client_only_dynamic_specifiers: Vec::new(),
            unknown: Vec::new(),
            dead_branches: Vec::new(),
            generated,
            diagnostics: vec![
                Diagnostic::error(
                    shrike_core::DiagnosticCategory::Parse,
                    true,
                    "parse_error",
                    message,
                )
                .in_file(path),
            ],
        };
    }

    let program = parsed.program;
    let directives: Vec<String> = program
        .directives
        .iter()
        .map(|directive| directive.directive.to_string())
        .collect();

    let mut summary = FileSummary {
        path: path.to_string(),
        content_hash: hash,
        module_kind,
        parse_status: ParseStatus::Ok,
        parse_message: None,
        line_count,
        directives,
        server_action_module: false,
        inline_server_action_exports: Vec::new(),
        invalid_server_exports: Vec::new(),
        next_segment_exports: Vec::new(),
        exported_const_values: Vec::new(),
        default_export_local: None,
        default_export_has_get_initial_props: false,
        pages_config_runtime: None,
        unused_page_data_keys: Vec::new(),
        misplaced_directives: Vec::new(),
        component_props: Vec::new(),
        component_contracts: Vec::new(),
        jsx_uses: Vec::new(),
        jsx_namespace_uses: Vec::new(),
        component_value_uses: Vec::new(),
        enums: Vec::new(),
        classes: Vec::new(),
        class_bindings: Vec::new(),
        class_value_escapes: Vec::new(),
        namespaces: Vec::new(),
        namespace_member_uses: Vec::new(),
        imports: Vec::new(),
        declarations: Vec::new(),
        local_exports: Vec::new(),
        re_exports: Vec::new(),
        export_alls: Vec::new(),
        module_refs: ModuleRefs::default(),
        void_refs: Vec::new(),
        type_refs: Vec::new(),
        type_imports: Vec::new(),
        ambient_modules: Vec::new(),
        dynamic: Vec::new(),
        client_only_dynamic_specifiers: Vec::new(),
        unknown: Vec::new(),
        dead_branches: Vec::new(),
        generated,
        diagnostics: Vec::new(),
    };

    // Build lexical scope information once. Extraction visitors ask it
    // whether an identifier resolves to a module-scope binding, so a local
    // shadowing an import never creates a false reachability edge.
    let semantic = oxc_semantic::SemanticBuilder::new().build(&program);
    let scoping = semantic.semantic.scoping();
    let implemented_functions = declarations::function_implementation_spans(&program);
    for statement in &program.body {
        statements::extract_statement(statement, source, &line_index, &mut summary, Some(scoping));
    }
    declarations::dedupe_function_overloads(&mut summary, &implemented_functions);
    summary.dead_branches = dead_branch::detect(&program, source, &line_index);
    if let Some(record) = dynamic_code::detect(&program, source, &line_index) {
        summary.unknown.push(record);
    }
    summary.server_action_module = server_actions::is_server_action_module(&program);
    summary.inline_server_action_exports = server_actions::inline_server_action_exports(&program);
    summary.invalid_server_exports =
        server_actions::invalid_server_exports(&program, source, &line_index);
    summary.next_segment_exports =
        next_segment::next_segment_exports(&program, source, &line_index);
    summary.exported_const_values =
        next_segment::exported_const_values(&program, source, &line_index);
    let pages_router = pages_router::pages_router_info(&program, source, &line_index);
    summary.default_export_local = pages_router.default_export_local;
    summary.default_export_has_get_initial_props =
        pages_router.default_export_has_get_initial_props;
    summary.pages_config_runtime = pages_router.pages_config_runtime;
    summary.unused_page_data_keys = pages_router.unused_page_data_keys;
    summary.client_only_dynamic_specifiers =
        next_dynamic::client_only_dynamic_specifiers(&program, &summary.imports);
    summary
        .dynamic
        .retain(|record| specifier::loads_module(&record.specifier));
    next_dynamic::assign_dynamic_spans(source, &line_index, &mut summary);
    component_loader::narrow_component_loader_imports(&program, &mut summary);
    returned_imports::narrow_returned_dynamic_imports(&program, source, &line_index, &mut summary);
    next_dynamic::finish_spans(source, &line_index, &mut summary);

    let type_refs = type_refs::collect(&program, source);
    summary.type_refs = type_refs.modules;
    summary.type_imports = type_refs.imports;
    refs::narrow_dynamic_bindings(&mut summary);
    assertion_uses::narrow_assertion_bindings(&program, &mut summary);
    refs::mark_local_exports(&mut summary);
    declarations::mark_trivial_module_refs(&program, &mut summary);
    summary.void_refs = declarations::collect_void_refs(&program, source, &line_index);
    refs::finalize_refs(&mut summary);
    summary.component_props = component_props::collect(&program, source, &line_index, &summary);
    summary.component_contracts =
        component_props::collect_contracts(&program, source, &line_index, &summary);
    let (jsx_uses, jsx_namespace_uses, component_value_uses) =
        component_props::collect_jsx_uses(&program, source, &line_index);
    summary.jsx_uses = jsx_uses;
    summary.jsx_namespace_uses = jsx_namespace_uses;
    summary.component_value_uses = component_value_uses;
    summary.enums = enums::collect(&program, source, &line_index);
    let namespaces = namespaces::collect(&program, source, &line_index);
    summary.namespaces = namespaces.records;
    summary.namespace_member_uses = namespaces.member_uses;
    let classes = classes::collect(&program, source, &line_index, &summary);
    summary.classes = classes.classes;
    summary.class_bindings = classes.bindings;
    summary.class_value_escapes = classes.value_escapes;
    summary
        .module_refs
        .members
        .extend(classes.member_accesses.iter().cloned());
    summary
        .module_refs
        .module_members
        .extend(classes.member_accesses);
    summary.module_refs.members.sort_by(|a, b| {
        a.object
            .cmp(&b.object)
            .then_with(|| a.property.cmp(&b.property))
            .then_with(|| a.computed.cmp(&b.computed))
            .then_with(|| a.instance.cmp(&b.instance))
    });
    summary.module_refs.members.dedup();
    summary.module_refs.module_members.sort_by(|a, b| {
        a.object
            .cmp(&b.object)
            .then_with(|| a.property.cmp(&b.property))
            .then_with(|| a.computed.cmp(&b.computed))
            .then_with(|| a.instance.cmp(&b.instance))
    });
    summary.module_refs.module_members.dedup();
    summary
}

fn module_kind(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if is_declaration_file(path) {
        "dts"
    } else if lower.ends_with(".tsx") {
        "tsx"
    } else if lower.ends_with(".ts") {
        "ts"
    } else if lower.ends_with(".jsx") {
        "jsx"
    } else if lower.ends_with(".mjs") {
        "mjs"
    } else if lower.ends_with(".cjs") {
        "cjs"
    } else if lower.ends_with(".mdx") || lower.ends_with(".md") {
        // `pageExtensions` can make plain Markdown routable. The ESM boundary
        // is identical, so reuse the MDX module kind rather than widening the
        // snapshot schema for a second Markdown spelling.
        "mdx"
    } else if lower.ends_with(".vue") {
        "vue"
    } else if lower.ends_with(".svelte") {
        "svelte"
    } else if lower.ends_with(".astro") {
        "astro"
    } else if lower.ends_with(".html") {
        "html"
    } else {
        "js"
    }
}

/// Whether a comment near the top of the file says a tool wrote it. A string
/// or JSX text that contains the same words ("Do not edit this field") is
/// product code, and treating it as generated would hide the file's findings.
fn looks_generated(source: &str) -> bool {
    let head = source
        .char_indices()
        .nth(4096)
        .map_or(source, |(end, _)| &source[..end]);
    let comments = comment_text(head).to_ascii_lowercase();
    [
        "@generated",
        "do not edit",
        "auto-generated",
        "autogenerated",
        "this file is generated",
    ]
    .iter()
    .any(|marker| comments.contains(marker))
}

/// The text of every JavaScript and HTML comment in `source`. Quoted strings
/// are skipped so a URL or a message is never read as a comment; a quote in
/// markup text or a regular expression ends at the line break.
fn comment_text(source: &str) -> String {
    let mut output = String::new();
    let mut rest = source;
    while let Some(character) = rest.chars().next() {
        let comment = [("//", "\n"), ("/*", "*/"), ("<!--", "-->")]
            .into_iter()
            .find(|(open, _)| rest.starts_with(open));
        if let Some((open, close)) = comment {
            let body = &rest[open.len()..];
            let end = body.find(close).unwrap_or(body.len());
            output.push_str(&body[..end]);
            output.push('\n');
            rest = body[end..].strip_prefix(close).unwrap_or("");
            continue;
        }
        rest = &rest[character.len_utf8()..];
        if !matches!(character, '"' | '\'' | '`') {
            continue;
        }
        let mut escaped = false;
        let end = rest.find(|next: char| {
            if escaped {
                escaped = false;
                return false;
            }
            escaped = next == '\\';
            next == character || (next == '\n' && character != '`')
        });
        rest = end.map_or("", |end| &rest[end + 1..]);
    }
    output
}
