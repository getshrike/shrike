//! Deterministic source scan for flag reads.

use std::collections::{BTreeMap, BTreeSet};

use shrike_core::{LineIndex, Span};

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

fn identifier_at(source: &str, start: usize) -> Option<(String, usize)> {
    let mut end = start;
    for (offset, ch) in source[start..].char_indices() {
        let allowed = ch == '_' || ch == '$' || ch.is_alphanumeric() || !ch.is_ascii();
        if allowed {
            end = start + offset + ch.len_utf8();
        } else {
            break;
        }
    }
    if end == start {
        None
    } else {
        Some((source[start..end].to_string(), end))
    }
}

fn skip_whitespace(source: &str, mut index: usize) -> usize {
    while let Some(ch) = source[index..].chars().next() {
        if ch.is_whitespace() {
            index += ch.len_utf8();
        } else {
            break;
        }
    }
    index
}

fn string_at(source: &str, index: usize) -> Option<(String, usize)> {
    let quote = source[index..].chars().next()?;
    if quote != '\'' && quote != '"' && quote != '`' {
        return None;
    }
    let mut end = index + quote.len_utf8();
    let mut value = String::new();
    while let Some(ch) = source[end..].chars().next() {
        if ch == '\\' {
            let next = source[end + ch.len_utf8()..].chars().next()?;
            value.push(next);
            end += ch.len_utf8() + next.len_utf8();
            continue;
        }
        end += ch.len_utf8();
        if ch == quote {
            return Some((value, end));
        }
        if ch == '\n' {
            return None;
        }
        value.push(ch);
    }
    None
}

fn find_all(source: &str, needle: &str) -> Vec<usize> {
    source
        .match_indices(needle)
        .map(|(index, _)| index)
        .collect()
}

fn add_site(
    flags: &mut BTreeMap<String, FlagRecord>,
    name: &str,
    provider: &str,
    file: &str,
    span: shrike_core::Span,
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

/// Bytes that are executable code, excluding comments and string literals.
///
/// Branch detection is deliberately conservative. A brace or `if` inside a
/// string or comment must never become a deletion span, so the mask marks
/// those bytes as non-code before any structural scan.
fn code_mask(source: &str) -> Vec<bool> {
    let bytes = source.as_bytes();
    let mut mask = vec![true; bytes.len()];
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'/' if index + 1 < bytes.len() && bytes[index + 1] == b'/' => {
                while index < bytes.len() && bytes[index] != b'\n' {
                    mask[index] = false;
                    index += 1;
                }
            }
            b'/' if index + 1 < bytes.len() && bytes[index + 1] == b'*' => {
                mask[index] = false;
                mask[index + 1] = false;
                index += 2;
                while index + 1 < bytes.len() {
                    mask[index] = false;
                    if bytes[index] == b'*' && bytes[index + 1] == b'/' {
                        mask[index + 1] = false;
                        index += 2;
                        break;
                    }
                    index += 1;
                }
            }
            b'\'' | b'"' | b'`' => {
                let quote = bytes[index];
                mask[index] = false;
                index += 1;
                while index < bytes.len() {
                    mask[index] = false;
                    if bytes[index] == b'\\' && index + 1 < bytes.len() {
                        mask[index + 1] = false;
                        index += 2;
                        continue;
                    }
                    if bytes[index] == quote {
                        index += 1;
                        break;
                    }
                    index += 1;
                }
            }
            _ => index += 1,
        }
    }
    mask
}

fn is_identifier(text: &str) -> bool {
    let mut chars = text.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first == '_' || first == '$' || first.is_alphabetic() || !first.is_ascii()) {
        return false;
    }
    chars.all(|ch| ch == '_' || ch == '$' || ch.is_alphanumeric() || !ch.is_ascii())
}

fn word_at(source: &str, mask: &[bool], position: usize, word: &str) -> bool {
    let end = position + word.len();
    if end > source.len() || !mask[position..end].iter().all(|flag| *flag) {
        return false;
    }
    if &source[position..end] != word {
        return false;
    }
    if position > 0 {
        let previous = source.as_bytes()[position - 1];
        if previous.is_ascii_alphanumeric() || previous == b'_' || previous == b'$' {
            return false;
        }
    }
    if end < source.len() {
        let next = source.as_bytes()[end];
        if next.is_ascii_alphanumeric() || next == b'_' || next == b'$' {
            return false;
        }
    }
    true
}

fn matching_brace(
    source: &str,
    mask: &[bool],
    open: usize,
    open_byte: u8,
    close_byte: u8,
) -> Option<usize> {
    if open >= source.len() || !mask[open] || source.as_bytes()[open] != open_byte {
        return None;
    }
    let mut depth = 1usize;
    let mut index = open + 1;
    while index < source.len() {
        if mask[index] {
            if source.as_bytes()[index] == open_byte {
                depth += 1;
            } else if source.as_bytes()[index] == close_byte {
                depth -= 1;
                if depth == 0 {
                    return Some(index);
                }
            }
        }
        index += 1;
    }
    None
}

fn identifier_occurrences<'a>(
    source: &'a str,
    mask: &'a [bool],
    name: &'a str,
) -> impl Iterator<Item = usize> + 'a {
    source
        .match_indices(name)
        .map(|(position, _)| position)
        .filter(move |position| {
            let end = position + name.len();
            mask.get(*position..end)
                .is_some_and(|slice| slice.iter().all(|flag| *flag))
                && (*position == 0
                    || !matches!(source.as_bytes()[position - 1], b'_' | b'$')
                        && !source.as_bytes()[position - 1].is_ascii_alphanumeric())
                && (end >= source.len()
                    || !matches!(source.as_bytes()[end], b'_' | b'$')
                        && !source.as_bytes()[end].is_ascii_alphanumeric())
        })
}

fn line_prefix_is_whitespace(source: &str, position: usize) -> bool {
    let start = source[..position].rfind('\n').map_or(0, |index| index + 1);
    source[start..position].chars().all(char::is_whitespace)
}

/// Find literal-constant `if` guards whose live path is empty.
///
/// Only braced `if (FLAG) { ... } else { ... }` forms are considered. The
/// whole statement is removable only when the branch that executes contains no
/// code; anything else would need a rewrite that can change scoping.
fn flag_branches(
    source: &str,
    index: &LineIndex,
    literals: &BTreeMap<String, (bool, Span)>,
    exported: &BTreeSet<String>,
) -> (
    Vec<(String, FlagBranch)>,
    BTreeSet<String>,
    BTreeSet<String>,
) {
    let mask = code_mask(source);
    let mut branches = Vec::new();
    let mut identical = BTreeSet::new();
    let mut empty = BTreeSet::new();
    let mut position = 0usize;
    while position < source.len() {
        if !word_at(source, &mask, position, "if") {
            position += 1;
            continue;
        }
        // `else if` would leave a dangling `else` if this span were removed.
        let mut previous = position;
        while previous > 0 && source.as_bytes()[previous - 1].is_ascii_whitespace() {
            previous -= 1;
        }
        if previous >= 4 && &source[previous - 4..previous] == "else" {
            position += 2;
            continue;
        }
        if !line_prefix_is_whitespace(source, position) {
            position += 2;
            continue;
        }
        let cursor = skip_whitespace(source, position + 2);
        if cursor >= source.len() || source.as_bytes()[cursor] != b'(' || !mask[cursor] {
            position += 2;
            continue;
        }
        let Some(test_close) = matching_brace(source, &mask, cursor, b'(', b')') else {
            position += 2;
            continue;
        };
        let test = source[cursor + 1..test_close].trim();
        let (name, negated) = if let Some(rest) = test.strip_prefix('!') {
            (rest.trim(), true)
        } else {
            (test, false)
        };
        if !is_identifier(name) {
            position = test_close + 1;
            continue;
        }
        let Some((value, declaration_span)) = literals.get(name) else {
            position = test_close + 1;
            continue;
        };
        if exported.contains(name) {
            position = test_close + 1;
            continue;
        }
        let then_start = skip_whitespace(source, test_close + 1);
        if then_start >= source.len() || source.as_bytes()[then_start] != b'{' || !mask[then_start]
        {
            position = test_close + 1;
            continue;
        }
        let Some(then_close) = matching_brace(source, &mask, then_start, b'{', b'}') else {
            position = test_close + 1;
            continue;
        };
        let then_body = source[then_start + 1..then_close].trim();

        let mut has_else = false;
        let mut else_body = "";
        let mut statement_end = then_close;
        if word_at(
            source,
            &mask,
            skip_whitespace(source, then_close + 1),
            "else",
        ) {
            let else_word = skip_whitespace(source, then_close + 1);
            let brace = skip_whitespace(source, else_word + 4);
            if brace >= source.len() || source.as_bytes()[brace] != b'{' || !mask[brace] {
                position = then_close + 1;
                continue;
            }
            let Some(else_close) = matching_brace(source, &mask, brace, b'{', b'}') else {
                position = then_close + 1;
                continue;
            };
            has_else = true;
            else_body = source[brace + 1..else_close].trim();
            statement_end = else_close;
        }

        let then_executes = *value ^ negated;
        let (dead, live_empty) = if then_executes {
            ("else", then_body.is_empty())
        } else {
            ("then", if has_else { else_body.is_empty() } else { true })
        };
        if has_else && then_body == else_body && !then_body.is_empty() {
            identical.insert(name.to_string());
        }
        if then_body.is_empty() || (has_else && else_body.is_empty()) {
            empty.insert(name.to_string());
        }
        let dead_body = if dead == "then" { then_body } else { else_body };
        if dead_body.is_empty() {
            position = statement_end + 1;
            continue;
        }
        let other_reference = identifier_occurrences(source, &mask, name).any(|occurrence| {
            !(declaration_span.start as usize <= occurrence
                && occurrence < declaration_span.end as usize)
                && !(position <= occurrence && occurrence <= statement_end)
        });
        if other_reference {
            position = statement_end + 1;
            continue;
        }
        branches.push((
            name.to_string(),
            FlagBranch {
                file: String::new(),
                span: index.span(source, position as u32, (statement_end + 1) as u32),
                dead: dead.to_string(),
                removal_span: live_empty
                    .then(|| index.span(source, position as u32, (statement_end + 1) as u32)),
            },
        ));
        position = statement_end + 1;
    }
    (branches, identical, empty)
}

fn scan_file(
    input: &FlagInput,
    flags: &mut BTreeMap<String, FlagRecord>,
    declarations: &mut BTreeMap<String, (Option<bool>, String, shrike_core::Span)>,
    branches: &mut BTreeMap<String, Vec<FlagBranch>>,
    identical: &mut BTreeSet<String>,
    empty: &mut BTreeSet<String>,
    dynamic_files: &mut Vec<String>,
) {
    let source = &input.source;
    let index = LineIndex::new(source);
    let mut dynamic = false;

    // `process.env.NAME`, `process.env["NAME"]`, `import.meta.env.NAME`.
    for prefix in ["process.env", "import.meta.env"] {
        for position in find_all(source, prefix) {
            let mut cursor = position + prefix.len();
            cursor = skip_whitespace(source, cursor);
            if source[cursor..].starts_with('.') {
                cursor += 1;
                if let Some((name, _)) = identifier_at(source, cursor) {
                    let span = index.span(source, position as u32, (cursor + name.len()) as u32);
                    add_site(flags, &name, "env", &input.path, span);
                }
            } else if source[cursor..].starts_with('[') {
                let value_start = skip_whitespace(source, cursor + 1);
                if let Some((name, end)) = string_at(source, value_start) {
                    let span = index.span(source, position as u32, end as u32);
                    add_site(flags, &name, "env", &input.path, span);
                } else {
                    dynamic = true;
                }
            }
        }
    }

    // `Deno.env.get("NAME")`.
    for position in find_all(source, "Deno.env.get") {
        let mut cursor = skip_whitespace(source, position + "Deno.env.get".len());
        if source[cursor..].starts_with('(') {
            cursor = skip_whitespace(source, cursor + 1);
            if let Some((name, end)) = string_at(source, cursor) {
                let span = index.span(source, position as u32, end as u32);
                add_site(flags, &name, "deno", &input.path, span);
            } else {
                dynamic = true;
            }
        }
    }

    // Provider calls: `boolVariation("NAME", ...)`.
    for (function, provider) in CALL_PROVIDERS {
        for position in find_all(source, function) {
            // Require a word boundary before the function name.
            if position > 0 {
                let previous = source[..position].chars().next_back();
                if previous.is_some_and(|ch| ch.is_alphanumeric() || ch == '_' || ch == '$') {
                    continue;
                }
            }
            let mut cursor = skip_whitespace(source, position + function.len());
            if !source[cursor..].starts_with('(') {
                continue;
            }
            cursor = skip_whitespace(source, cursor + 1);
            if let Some((name, end)) = string_at(source, cursor) {
                let span = index.span(source, position as u32, end as u32);
                add_site(flags, &name, provider, &input.path, span);
            }
        }
    }

    // Config-object reads: `flags.NAME`, `featureFlags.NAME`.
    for prefix in ["flags.", "featureFlags.", "features."] {
        for position in find_all(source, prefix) {
            let cursor = position + prefix.len();
            if let Some((name, end)) = identifier_at(source, cursor) {
                let span = index.span(source, position as u32, end as u32);
                add_site(flags, &name, "config", &input.path, span);
            }
        }
        // Dynamic access on the same object.
        let bracket = format!("{}[", prefix.trim_end_matches('.'));
        for position in find_all(source, &bracket) {
            let cursor = skip_whitespace(source, position + bracket.len());
            if string_at(source, cursor).is_none() {
                dynamic = true;
            }
        }
    }

    // Literal declarations: `const NAME = true`.
    let mut local_literals: BTreeMap<String, (bool, Span)> = BTreeMap::new();
    let mut exported: BTreeSet<String> = BTreeSet::new();
    for keyword in ["export const ", "export let ", "export var "] {
        for position in find_all(source, keyword) {
            if let Some((name, _)) = identifier_at(source, position + keyword.len()) {
                exported.insert(name);
            }
        }
    }
    for keyword in ["const ", "let ", "var "] {
        for position in find_all(source, keyword) {
            let name_start = position + keyword.len();
            let Some((name, after_name)) = identifier_at(source, name_start) else {
                continue;
            };
            let mut cursor = skip_whitespace(source, after_name);
            if !source[cursor..].starts_with('=') {
                continue;
            }
            cursor = skip_whitespace(source, cursor + 1);
            let value = if source[cursor..].starts_with("true") {
                Some(true)
            } else if source[cursor..].starts_with("false") {
                Some(false)
            } else {
                None
            };
            let end = cursor + if value.is_some() { 4 } else { name.len() };
            let span = index.span(source, position as u32, end as u32);
            if let Some(value) = value {
                if line_prefix_is_whitespace(source, position) {
                    local_literals.insert(name.clone(), (value, span));
                }
            }
            declarations.insert(name, (value, input.path.clone(), span));
        }
    }
    let (found, same, blank) = flag_branches(source, &index, &local_literals, &exported);
    identical.extend(same);
    empty.extend(blank);
    for (name, mut branch) in found {
        branch.file = input.path.clone();
        branches.entry(name).or_default().push(branch);
    }

    if dynamic {
        dynamic_files.push(input.path.clone());
    }
}

/// Analyze flag reads.
#[must_use]
pub fn analyze(inputs: &[FlagInput], options: &FlagsOptions, graph_hash: &str) -> FlagsReport {
    let mut flags: BTreeMap<String, FlagRecord> = BTreeMap::new();
    let mut declarations: BTreeMap<String, (Option<bool>, String, shrike_core::Span)> =
        BTreeMap::new();
    let mut branches: BTreeMap<String, Vec<FlagBranch>> = BTreeMap::new();
    let mut identical: BTreeSet<String> = BTreeSet::new();
    let mut empty: BTreeSet<String> = BTreeSet::new();
    let mut dynamic_files = Vec::new();
    for input in inputs {
        if input.generated || input.parse_status != "ok" {
            continue;
        }
        scan_file(
            input,
            &mut flags,
            &mut declarations,
            &mut branches,
            &mut identical,
            &mut empty,
            &mut dynamic_files,
        );
    }
    dynamic_files.sort();
    dynamic_files.dedup();

    let test_files: std::collections::BTreeSet<&str> = inputs
        .iter()
        .filter(|input| input.test_file)
        .map(|input| input.path.as_str())
        .collect();

    let dynamic_anywhere = !dynamic_files.is_empty();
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
        if let Some((Some(value), _, _)) = declarations.get(name) {
            record.state = if *value { "on" } else { "off" }.to_string();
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

    // A declaration with no read is retirable only when it is not exported.
    for (name, (value, file, _span)) in &declarations {
        if flags.contains_key(name) {
            continue;
        }
        let exported = inputs.iter().any(|input| {
            input.path == *file
                && (input.source.contains(&format!("export const {name}"))
                    || input.source.contains(&format!("export let {name}"))
                    || input.source.contains(&format!("export var {name}")))
        });
        if exported || dynamic_anywhere {
            continue;
        }
        let mut retirement = vec!["defined-never-read".to_string()];
        if value.is_some() {
            retirement.push("literal-constant".to_string());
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
        let (value, _, _) =
            declarations
                .get(&name)
                .cloned()
                .unwrap_or((None, String::new(), Span::default()));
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
    for flag in &mut report.flags {
        if flag.dynamic {
            continue;
        }
        let guards_dead = flag.branches.iter().any(|branch| {
            dead.iter().any(|(file, span)| {
                *file == branch.file
                    && branch.span.start <= span.start
                    && span.end <= branch.span.end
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
