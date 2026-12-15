//! CSS parsing and reference matching.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use rayon::prelude::*;
use shrike_core::{FastSet, LineIndex, Span, fast_set, fast_set_with_capacity, hash_bytes};

use crate::types::{
    BrokenReference, CssInput, DuplicateBlock, StyleDiagnostic, StyleOptions, StyleReport,
    StyleSummary, UnusedClass, UnusedCssItem,
};

#[derive(Clone, Debug)]
struct ClassDef {
    name: String,
    file: String,
    /// Body span, used for diagnostics.
    span: Span,
    /// Exact span of the whole top-level rule, when the selector is safe to
    /// remove as a unit.
    removal_span: Option<Span>,
    /// Every class named by this rule's selector.
    rule_classes: Vec<String>,
    module: bool,
}

#[derive(Clone, Debug)]
struct CssDef {
    name: String,
    file: String,
    span: Span,
    removal_span: Option<Span>,
    module: bool,
    /// True for a Tailwind v4 `@theme` token definition. Generated utilities
    /// may consume these without a literal `var()` reference.
    theme: bool,
    /// Other custom properties referenced in this definition's value.
    dependencies: Vec<String>,
}

#[derive(Clone, Debug, Default)]
struct RuleTokenRef {
    /// Class names in the rule's selector. Empty means a non-class rule that
    /// is kept conservatively live.
    classes: Vec<String>,
    tokens: Vec<String>,
}

#[derive(Clone, Debug)]
struct Block {
    selector: String,
    body: String,
    file: String,
    lines: u32,
}

#[derive(Clone, Debug)]
struct Decl {
    property: String,
    value: String,
    /// Byte offset of the property name.
    start: usize,
    /// Byte offset just past the trimmed value.
    end: usize,
}

#[derive(Default)]
struct Parsed {
    classes: Vec<ClassDef>,
    blocks: Vec<Block>,
    keyframes: BTreeSet<String>,
    keyframe_defs: Vec<CssDef>,
    keyframe_refs: Vec<(String, String, Span)>,
    font_face_defs: Vec<CssDef>,
    font_face_unparsed: Vec<(String, Span)>,
    font_family_refs: Vec<(String, String, Span)>,
    token_defs: Vec<CssDef>,
    vars: BTreeSet<String>,
    var_refs: Vec<(String, String, Span)>,
    rule_token_refs: Vec<RuleTokenRef>,
    applied_classes: BTreeSet<String>,
    composes: BTreeSet<String>,
    values: Vec<String>,
    animation_dynamic: bool,
    font_family_dynamic: bool,
}

/// Replace comments with spaces while preserving byte offsets.
///
/// Spans index the original source, so a shorter stripped copy would make
/// every span after a comment point at the wrong bytes. Newlines are kept so
/// line numbers still match.
fn strip_comments(source: &str) -> String {
    let mut bytes = source.as_bytes().to_vec();
    let mut index = 0;
    while index + 1 < bytes.len() {
        if bytes[index] == b'/' && bytes[index + 1] == b'*' {
            bytes[index] = b' ';
            bytes[index + 1] = b' ';
            index += 2;
            while index + 1 < bytes.len() {
                if bytes[index] == b'*' && bytes[index + 1] == b'/' {
                    bytes[index] = b' ';
                    bytes[index + 1] = b' ';
                    index += 2;
                    break;
                }
                if bytes[index] != b'\n' && bytes[index] != b'\r' {
                    bytes[index] = b' ';
                }
                index += 1;
            }
        } else {
            index += 1;
        }
    }
    String::from_utf8(bytes).unwrap_or_else(|_| source.to_string())
}

/// A selector made only of class names, combinators, and simple pseudos.
///
/// Deleting a rule is exact only when every class in its selector is unused
/// and no type, id, attribute, or functional pseudo selector can keep applying
/// to other elements. Anything else stays advisory.
fn selector_is_class_only(selector: &str) -> bool {
    selector
        .split(',')
        .all(|part| compound_is_class_only(part.trim()))
}

fn compound_is_class_only(part: &str) -> bool {
    if part.is_empty() {
        return false;
    }
    let bytes = part.as_bytes();
    let mut index = 0;
    let mut saw_class = false;
    while index < bytes.len() {
        match bytes[index] {
            b' ' | b'\t' | b'\n' | b'\r' | b'>' | b'+' | b'~' => index += 1,
            b'.' => {
                index += 1;
                let start = index;
                while index < bytes.len()
                    && (bytes[index].is_ascii_alphanumeric()
                        || bytes[index] == b'_'
                        || bytes[index] == b'-'
                        || bytes[index] >= 0x80)
                {
                    index += 1;
                }
                if index == start {
                    return false;
                }
                saw_class = true;
                while index < bytes.len() && bytes[index] == b':' {
                    index += 1;
                    if index < bytes.len() && bytes[index] == b':' {
                        index += 1;
                    }
                    let pseudo = index;
                    while index < bytes.len()
                        && (bytes[index].is_ascii_alphanumeric()
                            || bytes[index] == b'_'
                            || bytes[index] == b'-')
                    {
                        index += 1;
                    }
                    if index == pseudo || (index < bytes.len() && bytes[index] == b'(') {
                        return false;
                    }
                }
            }
            _ => return false,
        }
    }
    saw_class
}

fn classes_in_selector(selector: &str) -> Vec<(String, bool)> {
    let bytes = selector.as_bytes();
    let mut names = Vec::new();
    // `:global(...)`/`:local(...)` scopes, keyed by paren depth. The bool is
    // true for global scope. A bare `:global`/`:local` keeps applying until a
    // later scope overrides it.
    let mut scopes: Vec<(usize, bool)> = Vec::new();
    let mut depth = 0usize;
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'\'' | b'"' => {
                let quote = bytes[index];
                index += 1;
                while index < bytes.len() {
                    if bytes[index] == b'\\' {
                        index += 2;
                        continue;
                    }
                    if bytes[index] == quote {
                        break;
                    }
                    index += 1;
                }
                index += 1;
            }
            b'(' => {
                depth += 1;
                index += 1;
            }
            b')' => {
                if scopes
                    .last()
                    .is_some_and(|(scope_depth, _)| *scope_depth == depth)
                {
                    scopes.pop();
                }
                depth = depth.saturating_sub(1);
                index += 1;
            }
            b':' => {
                index += 1;
                if index < bytes.len() && bytes[index] == b':' {
                    index += 1;
                }
                let start = index;
                while index < bytes.len()
                    && (bytes[index].is_ascii_alphanumeric()
                        || bytes[index] == b'_'
                        || bytes[index] == b'-')
                {
                    index += 1;
                }
                let pseudo = &selector[start..index];
                if pseudo == "global" || pseudo == "local" {
                    let global = pseudo == "global";
                    if index < bytes.len() && bytes[index] == b'(' {
                        depth += 1;
                        index += 1;
                    }
                    scopes.push((depth, global));
                }
            }
            b'.' => {
                index += 1;
                let start = index;
                while index < bytes.len()
                    && (bytes[index].is_ascii_alphanumeric()
                        || bytes[index] == b'_'
                        || bytes[index] == b'-'
                        || bytes[index] >= 0x80)
                {
                    index += 1;
                }
                if index > start {
                    let global = scopes.last().is_some_and(|(_, global)| *global);
                    names.push((selector[start..index].to_string(), !global));
                }
            }
            _ => index += 1,
        }
    }
    names
}

/// Class names referenced by a `composes` declaration.
///
/// `global(...)` names a class outside the module, and anything after `from`
/// is the stylesheet import specifier. Both are skipped.
fn composes_classes(value: &str) -> Vec<String> {
    let mut classes = Vec::new();
    let lower = value.to_ascii_lowercase();
    let head = lower
        .find(" from ")
        .map_or(value, |position| &value[..position]);
    let mut rest = head;
    while !rest.is_empty() {
        let trimmed = rest.trim_start();
        if trimmed.len() != rest.len() {
            rest = trimmed;
            continue;
        }
        if let Some(stripped) = rest.strip_prefix("global(") {
            let mut depth = 1usize;
            let mut consumed = stripped.len();
            for (offset, ch) in stripped.char_indices() {
                match ch {
                    '(' => depth += 1,
                    ')' => {
                        depth -= 1;
                        if depth == 0 {
                            consumed = offset + 1;
                            break;
                        }
                    }
                    _ => {}
                }
            }
            rest = &stripped[consumed..];
            continue;
        }
        let end = rest
            .char_indices()
            .find(|(_, ch)| !(ch.is_alphanumeric() || *ch == '_' || *ch == '-' || !ch.is_ascii()))
            .map_or(rest.len(), |(offset, _)| offset);
        if end == 0 {
            let width = rest.chars().next().map_or(0, char::len_utf8);
            rest = &rest[width..];
        } else {
            classes.push(rest[..end].to_string());
            rest = &rest[end..];
        }
    }
    classes
}

fn declarations(body: &str, body_start: usize) -> Vec<Decl> {
    let mut result = Vec::new();
    for (cursor, end) in declaration_parts(body) {
        let part = &body[cursor..end];
        if let Some(colon) = part.find(':') {
            let property = part[..colon].trim();
            let raw_value = &part[colon + 1..];
            let value = raw_value.trim();
            if !property.is_empty() && !value.is_empty() {
                let property_start = part[..colon].len() - part[..colon].trim_start().len();
                let value_start = colon + 1 + (raw_value.len() - raw_value.trim_start().len());
                result.push(Decl {
                    property: property.to_string(),
                    value: value.to_string(),
                    start: body_start + cursor + property_start,
                    end: body_start + cursor + value_start + value.len(),
                });
            }
        }
    }
    result
}

/// Ranges of top-level declarations.
///
/// A `;` inside a quoted string or `url(...)` is not a declaration boundary.
fn declaration_parts(body: &str) -> Vec<(usize, usize)> {
    let bytes = body.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0;
    let mut index = 0;
    let mut quote: Option<u8> = None;
    let mut depth = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        match quote {
            Some(open) => {
                if byte == b'\\' {
                    index += 2;
                    continue;
                }
                if byte == open {
                    quote = None;
                }
            }
            None => match byte {
                b'\'' | b'"' => quote = Some(byte),
                b'(' => depth += 1,
                b')' => depth = depth.saturating_sub(1),
                b';' if depth == 0 => {
                    parts.push((start, index));
                    start = index + 1;
                }
                _ => {}
            },
        }
        index += 1;
    }
    if start < body.len() {
        parts.push((start, body.len()));
    }
    parts
}

/// Exact span for a declaration that owns its line, including the newline.
///
/// A token shared with another declaration on the same line has no safe
/// line-level removal span and stays advisory.
fn declaration_line_span(
    source: &str,
    index: &LineIndex,
    start: usize,
    end: usize,
) -> Option<Span> {
    if start >= end || source.get(start..end)?.contains('\n') {
        return None;
    }
    let line_start = source[..start].rfind('\n').map_or(0, |offset| offset + 1);
    let line_end = source[end..]
        .find('\n')
        .map_or(source.len(), |offset| end + offset);
    if !source.get(line_start..start)?.trim().is_empty() {
        return None;
    }
    let after = source.get(end..line_end)?.trim();
    if !(after.is_empty() || after == ";") {
        return None;
    }
    let span_end = if line_end < source.len() {
        line_end + 1
    } else {
        line_end
    };
    Some(index.span(source, line_start as u32, span_end as u32))
}

fn whole_rule_span(
    source: &str,
    index: &LineIndex,
    segment: usize,
    open: usize,
    close: usize,
) -> Option<Span> {
    let selector = source.get(segment..open)?;
    let rule_start = segment + (selector.len() - selector.trim_start().len());
    Some(index.span(source, rule_start as u32, (close + 1) as u32))
}

fn strip_quotes(value: &str) -> &str {
    value.trim().trim_matches(|ch| ch == '"' || ch == '\'')
}

fn is_animation_keyword(token: &str) -> bool {
    matches!(
        token.to_ascii_lowercase().as_str(),
        "none"
            | "initial"
            | "inherit"
            | "unset"
            | "revert"
            | "ease"
            | "ease-in"
            | "ease-out"
            | "ease-in-out"
            | "linear"
            | "step-start"
            | "step-end"
            | "infinite"
            | "normal"
            | "reverse"
            | "alternate"
            | "alternate-reverse"
            | "forwards"
            | "backwards"
            | "both"
            | "running"
            | "paused"
    )
}

fn looks_like_number(token: &str) -> bool {
    let mut chars = token.chars();
    let first = chars.next().unwrap_or('\0');
    if first.is_ascii_digit() || first == '.' {
        return true;
    }
    if (first == '-' || first == '+')
        && chars
            .next()
            .is_some_and(|next| next.is_ascii_digit() || next == '.')
    {
        return true;
    }
    token.contains("cubic-bezier(") || token.starts_with("steps(") || token.starts_with("linear(")
}

fn animation_name(token: &str) -> Option<String> {
    let name = strip_quotes(token);
    if name.is_empty()
        || is_animation_keyword(name)
        || looks_like_number(name)
        || name.contains('(')
        || name.contains(')')
    {
        return None;
    }
    Some(name.to_string())
}

fn animation_names(property: &str, value: &str) -> Vec<String> {
    if property.eq_ignore_ascii_case("animation-name") {
        value.split(',').filter_map(animation_name).collect()
    } else {
        value
            .split(|ch: char| ch.is_whitespace() || ch == ',')
            .filter_map(animation_name)
            .collect()
    }
}

fn is_font_size(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "xx-small"
            | "x-small"
            | "small"
            | "medium"
            | "large"
            | "x-large"
            | "xx-large"
            | "xxx-large"
            | "smaller"
            | "larger"
    ) {
        return true;
    }
    let numeric = lower.trim_start_matches(['+', '-']);
    if numeric == "0" {
        return true;
    }
    let starts_numeric = numeric
        .chars()
        .next()
        .is_some_and(|ch| ch.is_ascii_digit() || ch == '.');
    // A bare number is a font weight (`400`), not a size. A size always
    // carries a unit or is zero.
    starts_numeric
        && [
            "px", "em", "rem", "%", "pt", "pc", "cm", "mm", "in", "q", "ch", "ex", "vh", "vw",
            "vmin", "vmax", "lh", "rlh", "svh", "lvh", "dvh",
        ]
        .iter()
        .any(|unit| lower.contains(unit))
}

/// Families named by a `font` shorthand, in source order.
///
/// The shorthand has no `font-family` property to read, so the family list is
/// whatever follows the size (and optional `/ line-height`). `None` means the
/// value could not be parsed safely and font-face definitions must fail closed.
fn font_shorthand_families(value: &str) -> Option<Vec<String>> {
    let lower = value.trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "caption" | "icon" | "menu" | "message-box" | "small-caption" | "status-bar"
    ) {
        return Some(Vec::new());
    }
    if lower.contains("calc(") || lower.contains("var(") || lower.contains("env(") {
        return None;
    }
    let tokens: Vec<&str> = value.split_whitespace().collect();
    let mut size = None;
    for (index, token) in tokens.iter().enumerate() {
        if !is_font_size(token) {
            continue;
        }
        // A percentage followed by another size token is `font-stretch`, not
        // the size. Percentages are the only shorthand component that can be
        // mistaken for a size.
        if token.ends_with('%') && tokens[index + 1..].iter().any(|later| is_font_size(later)) {
            continue;
        }
        size = Some(index);
        break;
    }
    let mut rest = tokens[size? + 1..].join(" ");
    if let Some(stripped) = rest.strip_prefix('/') {
        rest = stripped.trim_start().to_string();
        let space = rest.find(char::is_whitespace)?;
        rest = rest[space..].trim_start().to_string();
    }
    Some(family_list(&rest))
}

/// Split a comma-separated family list without splitting inside quotes.
fn family_list(value: &str) -> Vec<String> {
    let mut families = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        match quote {
            Some(_) if ch == '\\' => {
                current.push(ch);
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            }
            Some(q) if ch == q => {
                quote = None;
                current.push(ch);
            }
            Some(_) => current.push(ch),
            None if ch == '"' || ch == '\'' => {
                quote = Some(ch);
                current.push(ch);
            }
            None if ch == ',' => {
                let name = strip_quotes(current.trim());
                if !name.is_empty() {
                    families.push(name.to_string());
                }
                current.clear();
            }
            None => current.push(ch),
        }
    }
    let name = strip_quotes(current.trim());
    if !name.is_empty() {
        families.push(name.to_string());
    }
    families
}

/// Names of custom properties read through `var()` in a declaration body.
///
/// The scan continues inside the argument so a nested fallback such as
/// `var(--a, var(--b))` records both reads.
fn var_references(body: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut rest = body;
    while let Some(position) = rest.find("var(") {
        rest = &rest[position + 4..];
        let end = rest.find([',', ')']).unwrap_or(rest.len());
        let name = rest[..end].trim();
        if name.starts_with("--") {
            names.push(name.to_string());
        }
    }
    names
}

/// The first `{` or `;` outside quotes and parentheses.
fn next_rule_boundary(source: &str, start: usize, end: usize) -> Option<(usize, u8)> {
    let bytes = source.as_bytes();
    let mut index = start;
    let mut quote: Option<u8> = None;
    let mut depth = 0usize;
    while index < end {
        let byte = bytes[index];
        match quote {
            Some(open) => {
                if byte == b'\\' {
                    index += 2;
                    continue;
                }
                if byte == open {
                    quote = None;
                }
            }
            None => match byte {
                b'\'' | b'"' => quote = Some(byte),
                b'(' => depth += 1,
                b')' => depth = depth.saturating_sub(1),
                b'{' | b';' if depth == 0 => return Some((index, byte)),
                _ => {}
            },
        }
        index += 1;
    }
    None
}

fn add_apply_classes(body: &str, classes: &mut BTreeSet<String>) {
    let mut rest = body;
    while let Some(position) = rest.find("@apply") {
        let after = &rest[position + "@apply".len()..];
        let end = after.find([';', '}']).unwrap_or(after.len());
        for token in after[..end].split_whitespace() {
            if token == "!important" || token.starts_with('@') {
                continue;
            }
            classes.insert(token.to_string());
        }
        rest = &after[end..];
    }
}

fn theme_utility_prefixes(family: &str) -> Option<&'static [&'static str]> {
    match family {
        "color" => Some(&[
            "bg",
            "text",
            "border",
            "ring",
            "outline",
            "fill",
            "stroke",
            "from",
            "via",
            "to",
            "divide",
            "accent",
            "caret",
            "decoration",
            "placeholder",
            "shadow",
            "inset-shadow",
            "inset-ring",
            "drop-shadow",
        ]),
        "font" => Some(&["font"]),
        "text" => Some(&["text"]),
        "tracking" => Some(&["tracking"]),
        "leading" => Some(&["leading"]),
        "radius" => Some(&["rounded"]),
        "shadow" => Some(&["shadow"]),
        "inset-shadow" => Some(&["inset-shadow"]),
        "drop-shadow" => Some(&["drop-shadow"]),
        "blur" => Some(&["blur"]),
        "perspective" => Some(&["perspective"]),
        "animate" => Some(&["animate"]),
        "ease" => Some(&["ease"]),
        "aspect" => Some(&["aspect"]),
        _ => None,
    }
}

fn class_core(class: &str) -> &str {
    let last = class.rsplit(':').next().unwrap_or(class);
    last.trim_start_matches('!').trim_start_matches('-')
}

fn class_matches_utility(classes: &BTreeSet<String>, utility: &str, suffix: &str) -> bool {
    let base = if suffix.is_empty() {
        utility.to_string()
    } else {
        format!("{utility}-{suffix}")
    };
    let slash = format!("{base}/");
    classes.iter().any(|class| {
        let core = class_core(class);
        core == base || core.starts_with(&slash)
    })
}

fn theme_token_live(def: &CssDef, classes: &BTreeSet<String>) -> bool {
    if !def.theme {
        return false;
    }
    let Some(stem) = def.name.strip_prefix("--") else {
        return true;
    };
    let Some((family, suffix)) = stem.split_once('-') else {
        // A bare `--spacing`-style namespace token can be consumed by
        // generated spacing utilities; keep it conservatively live.
        return true;
    };
    if family == "breakpoint" {
        return classes
            .iter()
            .any(|class| class.split(':').any(|variant| variant == suffix));
    }
    let Some(prefixes) = theme_utility_prefixes(family) else {
        return true;
    };
    prefixes
        .iter()
        .any(|utility| class_matches_utility(classes, utility, suffix))
}

fn parse_css(input: &CssInput) -> Parsed {
    let source = strip_comments(&input.source);
    let index = LineIndex::new(&input.source);
    parse_range(input, &source, &index, 0, source.len(), true)
}

/// Parse `[start, end)` of a comment-stripped source.
///
/// Offsets stay relative to the original source so spans in nested at-rules
/// point at the real file. Only top-level rules carry a removal span; nested
/// rules keep the body span and stay advisory.
fn parse_range(
    input: &CssInput,
    source: &str,
    index: &LineIndex,
    start: usize,
    end: usize,
    top_level: bool,
) -> Parsed {
    let module = input.kind == "module" || input.path.contains(".module.");
    let mut parsed = Parsed::default();
    let mut cursor = start;
    let mut segment = start;
    while cursor < end {
        let Some((boundary, kind)) = next_rule_boundary(source, cursor, end) else {
            break;
        };
        if kind == b';' {
            // A statement at-rule (`@value`, `@import`, `@charset`, ...) or a
            // preprocessor variable has no block. Skip it so the following
            // selector is not swallowed into this segment.
            cursor = boundary + 1;
            segment = cursor;
            continue;
        }
        let open = boundary;
        let selector = source[segment..open].trim().to_string();
        let mut depth = 1usize;
        let mut close = open + 1;
        let mut quote: Option<u8> = None;
        while close < end {
            let byte = source.as_bytes()[close];
            match quote {
                Some(open_quote) => {
                    if byte == b'\\' {
                        close += 2;
                        continue;
                    }
                    if byte == open_quote {
                        quote = None;
                    }
                }
                None => match byte {
                    b'\'' | b'"' => quote = Some(byte),
                    b'{' => depth += 1,
                    b'}' => {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    _ => {}
                },
            }
            close += 1;
        }
        if close >= end {
            break;
        }
        let body = &source[open + 1..close];
        let span = index.span(&input.source, open as u32, close as u32);
        let start_line = span.line;
        let end_line = span.end_line;
        let lines = end_line.saturating_sub(start_line) + 1;

        if selector.starts_with("@keyframes") || selector.starts_with("@-webkit-keyframes") {
            if let Some(raw_name) = selector.split_whitespace().nth(1) {
                let name = strip_quotes(raw_name).to_string();
                if !name.is_empty() {
                    parsed.keyframes.insert(name.clone());
                    parsed.keyframe_defs.push(CssDef {
                        name,
                        file: input.path.clone(),
                        span,
                        removal_span: top_level
                            .then(|| whole_rule_span(source, index, segment, open, close))
                            .flatten(),
                        module,
                        theme: false,
                        dependencies: Vec::new(),
                    });
                }
            }
            let refs = var_references(body);
            for name in &refs {
                parsed
                    .var_refs
                    .push((name.clone(), input.path.clone(), span));
            }
            parsed.rule_token_refs.push(RuleTokenRef {
                classes: Vec::new(),
                tokens: refs,
            });
        } else if selector.starts_with("@font-face") {
            let family = declarations(body, open + 1)
                .into_iter()
                .find(|decl| decl.property.eq_ignore_ascii_case("font-family"))
                .and_then(|decl| family_list(&decl.value).into_iter().next())
                .filter(|name| {
                    let lower = name.to_ascii_lowercase();
                    !lower.contains("var(") && !lower.contains("env(") && !lower.contains("calc(")
                });
            if let Some(name) = family {
                parsed.font_face_defs.push(CssDef {
                    name,
                    file: input.path.clone(),
                    span,
                    removal_span: top_level
                        .then(|| whole_rule_span(source, index, segment, open, close))
                        .flatten(),
                    module,
                    theme: false,
                    dependencies: Vec::new(),
                });
            } else {
                parsed.font_face_unparsed.push((input.path.clone(), span));
            }
            let refs = var_references(body);
            for name in &refs {
                parsed
                    .var_refs
                    .push((name.clone(), input.path.clone(), span));
            }
            parsed.rule_token_refs.push(RuleTokenRef {
                classes: Vec::new(),
                tokens: refs,
            });
        } else if selector.starts_with("@property") {
            if let Some(raw_name) = selector.split_whitespace().nth(1) {
                let name = strip_quotes(raw_name).to_string();
                if name.starts_with("--") {
                    parsed.vars.insert(name.clone());
                    parsed.token_defs.push(CssDef {
                        name,
                        file: input.path.clone(),
                        span,
                        removal_span: top_level
                            .then(|| whole_rule_span(source, index, segment, open, close))
                            .flatten(),
                        module,
                        theme: false,
                        dependencies: var_references(body),
                    });
                }
            }
            let refs = var_references(body);
            for name in &refs {
                parsed
                    .var_refs
                    .push((name.clone(), input.path.clone(), span));
            }
            parsed.rule_token_refs.push(RuleTokenRef {
                classes: Vec::new(),
                tokens: refs,
            });
        } else if selector.starts_with("@theme") {
            for decl in declarations(body, open + 1) {
                let value = &decl.value;
                parsed.values.push(value.clone());
                let refs = var_references(value);
                for name in &refs {
                    parsed
                        .var_refs
                        .push((name.clone(), input.path.clone(), span));
                }
                if decl.property.starts_with("--") {
                    parsed.vars.insert(decl.property.clone());
                    let declaration_span =
                        index.span(&input.source, decl.start as u32, decl.end as u32);
                    parsed.token_defs.push(CssDef {
                        name: decl.property.clone(),
                        file: input.path.clone(),
                        span: declaration_span,
                        removal_span: declaration_line_span(source, index, decl.start, decl.end),
                        module,
                        theme: true,
                        dependencies: refs,
                    });
                }
            }
        } else if selector.starts_with("@media")
            || selector.starts_with("@supports")
            || selector.starts_with("@layer")
            || selector.starts_with("@container")
            || selector.starts_with("@scope")
            || selector.starts_with("@document")
        {
            let inner = parse_range(input, source, index, open + 1, close, false);
            parsed.classes.extend(inner.classes);
            parsed.blocks.extend(inner.blocks);
            parsed.keyframes.extend(inner.keyframes);
            parsed.keyframe_defs.extend(inner.keyframe_defs);
            parsed.keyframe_refs.extend(inner.keyframe_refs);
            parsed.font_face_defs.extend(inner.font_face_defs);
            parsed.font_face_unparsed.extend(inner.font_face_unparsed);
            parsed.font_family_refs.extend(inner.font_family_refs);
            parsed.token_defs.extend(inner.token_defs);
            parsed.vars.extend(inner.vars);
            parsed.var_refs.extend(inner.var_refs);
            parsed.rule_token_refs.extend(inner.rule_token_refs);
            parsed.applied_classes.extend(inner.applied_classes);
            parsed.composes.extend(inner.composes);
            parsed.values.extend(inner.values);
            parsed.animation_dynamic |= inner.animation_dynamic;
            parsed.font_family_dynamic |= inner.font_family_dynamic;
        } else if selector.starts_with("@utility") {
            let utility_name = selector
                .split_whitespace()
                .nth(1)
                .map(|name| name.trim_start_matches('.'))
                .filter(|name| !name.is_empty());
            let mut rule_tokens = Vec::new();
            for decl in declarations(body, open + 1) {
                let value = &decl.value;
                parsed.values.push(value.clone());
                let refs = var_references(value);
                for name in &refs {
                    rule_tokens.push(name.clone());
                    parsed
                        .var_refs
                        .push((name.clone(), input.path.clone(), span));
                }
                if decl.property.starts_with("--") {
                    parsed.vars.insert(decl.property.clone());
                    let declaration_span =
                        index.span(&input.source, decl.start as u32, decl.end as u32);
                    parsed.token_defs.push(CssDef {
                        name: decl.property.clone(),
                        file: input.path.clone(),
                        span: declaration_span,
                        removal_span: declaration_line_span(source, index, decl.start, decl.end),
                        module,
                        theme: false,
                        dependencies: refs,
                    });
                }
            }
            if let Some(name) = utility_name {
                parsed.classes.push(ClassDef {
                    name: name.to_string(),
                    file: input.path.clone(),
                    span,
                    removal_span: None,
                    rule_classes: vec![name.to_string()],
                    module,
                });
                parsed.rule_token_refs.push(RuleTokenRef {
                    classes: vec![name.to_string()],
                    tokens: rule_tokens,
                });
            } else {
                parsed.rule_token_refs.push(RuleTokenRef {
                    classes: Vec::new(),
                    tokens: rule_tokens,
                });
            }
        } else if !selector.starts_with('@') {
            let selector_classes = classes_in_selector(&selector);
            let rule_classes: Vec<String> = selector_classes
                .iter()
                .map(|(name, _)| name.clone())
                .collect();
            let selector_start =
                segment + (source[segment..open].len() - source[segment..open].trim_start().len());
            let removal_span = (top_level && selector_is_class_only(&selector))
                .then(|| index.span(&input.source, selector_start as u32, (close + 1) as u32));
            add_apply_classes(body, &mut parsed.applied_classes);
            let mut rule_tokens = Vec::new();
            for (name, local) in &selector_classes {
                parsed.classes.push(ClassDef {
                    name: name.clone(),
                    file: input.path.clone(),
                    span,
                    removal_span,
                    rule_classes: rule_classes.clone(),
                    module: module && *local,
                });
            }
            for decl in declarations(body, open + 1) {
                let property = &decl.property;
                let value = &decl.value;
                parsed.values.push(value.clone());
                if property.eq_ignore_ascii_case("animation")
                    || property.eq_ignore_ascii_case("animation-name")
                {
                    if value.contains("var(") {
                        parsed.animation_dynamic = true;
                    }
                    for name in animation_names(property, value) {
                        parsed.keyframe_refs.push((name, input.path.clone(), span));
                    }
                }
                if property.eq_ignore_ascii_case("font-family") {
                    if value.contains("var(") {
                        parsed.font_family_dynamic = true;
                    }
                    for name in family_list(value) {
                        parsed
                            .font_family_refs
                            .push((name, input.path.clone(), span));
                    }
                }
                if property.eq_ignore_ascii_case("font") {
                    match font_shorthand_families(value) {
                        Some(families) => {
                            for name in families {
                                parsed
                                    .font_family_refs
                                    .push((name, input.path.clone(), span));
                            }
                        }
                        None => parsed.font_family_dynamic = true,
                    }
                }
                if property.eq_ignore_ascii_case("composes") {
                    for name in composes_classes(value) {
                        parsed.composes.insert(name);
                    }
                }
                let refs = var_references(value);
                if property.starts_with("--") {
                    parsed.vars.insert(property.clone());
                    let declaration_span =
                        index.span(&input.source, decl.start as u32, decl.end as u32);
                    parsed.token_defs.push(CssDef {
                        name: property.clone(),
                        file: input.path.clone(),
                        span: declaration_span,
                        removal_span: declaration_line_span(source, index, decl.start, decl.end),
                        module,
                        theme: false,
                        dependencies: refs.clone(),
                    });
                }
                for name in &refs {
                    rule_tokens.push(name.clone());
                    parsed
                        .var_refs
                        .push((name.clone(), input.path.clone(), span));
                }
            }
            parsed.rule_token_refs.push(RuleTokenRef {
                classes: rule_classes.clone(),
                tokens: rule_tokens,
            });
            parsed.blocks.push(Block {
                selector,
                body: body.to_string(),
                file: input.path.clone(),
                lines,
            });
        } else {
            // Any other at-rule (for example `@page` or `@layer`) can still
            // name a font family, animation, or custom property. Keep its body
            // as text so the reference checks fail closed instead of deleting
            // a definition this parser does not understand.
            parsed.values.push(body.to_string());
            let refs = var_references(body);
            for name in &refs {
                parsed
                    .var_refs
                    .push((name.clone(), input.path.clone(), span));
            }
            parsed.rule_token_refs.push(RuleTokenRef {
                classes: Vec::new(),
                tokens: refs,
            });
        }
        cursor = close + 1;
        segment = cursor;
    }
    parsed
}

#[derive(Clone, Debug, Default)]
struct Usage {
    classes: BTreeSet<String>,
    module_members: BTreeSet<String>,
    dynamic: bool,
    unparsed_component: bool,
    /// CSS custom properties written from JavaScript (`setProperty`,
    /// `next/font` variables, and string-literal object keys).
    custom_property_definitions: BTreeSet<String>,
    /// Literal JavaScript reads through `getPropertyValue("--x")`.
    custom_property_reads: Vec<(String, String, Span)>,
    /// Custom properties referenced inside class strings, for example
    /// arbitrary Tailwind values such as `bg-[var(--brand)]`.
    custom_property_uses: BTreeSet<String>,
    /// A dynamic property name could inject any custom property, so token
    /// deletions and broken-property reports fail closed.
    property_dynamic: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum TokenKind {
    Ident(String),
    Literal { value: String, dynamic: bool },
    Number,
    Punct(char),
}

#[derive(Clone, Debug)]
struct Token {
    kind: TokenKind,
    start: usize,
    end: usize,
}

/// Skip a quoted JavaScript string, returning the byte offset just past it.
fn skip_js_quoted(source: &str, start: usize, quote: u8) -> usize {
    let bytes = source.as_bytes();
    let mut index = start + 1;
    while index < bytes.len() {
        if bytes[index] == b'\\' {
            index += 2;
            continue;
        }
        if bytes[index] == quote {
            return index + 1;
        }
        if bytes[index] == b'\n' && quote != b'`' {
            return index;
        }
        index += 1;
    }
    index
}

/// A small lexer that removes comments and exposes string literals so the
/// styling scanner never mistakes a method name inside a comment or string for
/// source usage.
fn tokenize_js(source: &str) -> Vec<Token> {
    let bytes = source.as_bytes();
    let mut tokens = Vec::new();
    let mut index = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte.is_ascii_whitespace() {
            index += 1;
            continue;
        }
        if byte == b'/' && bytes.get(index + 1) == Some(&b'/') {
            index += 2;
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            continue;
        }
        if byte == b'/' && bytes.get(index + 1) == Some(&b'*') {
            index += 2;
            while index + 1 < bytes.len() && !(bytes[index] == b'*' && bytes[index + 1] == b'/') {
                index += 1;
            }
            index = (index + 2).min(bytes.len());
            continue;
        }
        if byte == b'\'' || byte == b'"' || byte == b'`' {
            let quote = byte;
            let start = index;
            index += 1;
            let mut value = String::new();
            let mut dynamic = false;
            while index < bytes.len() {
                let current = bytes[index];
                if current == b'\\' {
                    index += 1;
                    if let Some(ch) = source[index..].chars().next() {
                        value.push(match ch {
                            'n' => '\n',
                            'r' => '\r',
                            't' => '\t',
                            other => other,
                        });
                        index += ch.len_utf8();
                    }
                    continue;
                }
                if quote == b'`' && current == b'$' && bytes.get(index + 1) == Some(&b'{') {
                    dynamic = true;
                    index += 2;
                    let mut depth = 1usize;
                    while index < bytes.len() && depth > 0 {
                        match bytes[index] {
                            b'\'' | b'"' | b'`' => {
                                let inner = bytes[index];
                                index = skip_js_quoted(source, index, inner);
                            }
                            b'/' if bytes.get(index + 1) == Some(&b'/') => {
                                index += 2;
                                while index < bytes.len() && bytes[index] != b'\n' {
                                    index += 1;
                                }
                            }
                            b'/' if bytes.get(index + 1) == Some(&b'*') => {
                                index += 2;
                                while index + 1 < bytes.len()
                                    && !(bytes[index] == b'*' && bytes[index + 1] == b'/')
                                {
                                    index += 1;
                                }
                                index = (index + 2).min(bytes.len());
                            }
                            b'{' => {
                                depth += 1;
                                index += 1;
                            }
                            b'}' => {
                                depth -= 1;
                                index += 1;
                            }
                            _ => index += 1,
                        }
                    }
                    continue;
                }
                if current == quote {
                    index += 1;
                    break;
                }
                let ch = source[index..].chars().next().unwrap_or('\0');
                value.push(ch);
                index += ch.len_utf8();
            }
            tokens.push(Token {
                kind: TokenKind::Literal { value, dynamic },
                start,
                end: index,
            });
            continue;
        }
        if byte.is_ascii_alphabetic() || byte == b'_' || byte == b'$' {
            let start = index;
            index += 1;
            while index < bytes.len()
                && (bytes[index].is_ascii_alphanumeric()
                    || bytes[index] == b'_'
                    || bytes[index] == b'$')
            {
                index += 1;
            }
            tokens.push(Token {
                kind: TokenKind::Ident(source[start..index].to_string()),
                start,
                end: index,
            });
            continue;
        }
        if byte.is_ascii_digit() {
            let start = index;
            index += 1;
            while index < bytes.len()
                && (bytes[index].is_ascii_alphanumeric()
                    || bytes[index] == b'.'
                    || bytes[index] == b'_')
            {
                index += 1;
            }
            tokens.push(Token {
                kind: TokenKind::Number,
                start,
                end: index,
            });
            continue;
        }
        let ch = source[index..].chars().next().unwrap_or('\0');
        let width = ch.len_utf8();
        tokens.push(Token {
            kind: TokenKind::Punct(ch),
            start: index,
            end: index + width,
        });
        index += width;
    }
    tokens
}

fn token_is_punct(token: Option<&Token>, expected: char) -> bool {
    matches!(token, Some(Token { kind: TokenKind::Punct(ch), .. }) if *ch == expected)
}

fn token_is_ident(token: Option<&Token>, expected: &str) -> bool {
    matches!(token, Some(Token { kind: TokenKind::Ident(name), .. }) if name == expected)
}

fn matching_token(
    tokens: &[Token],
    open: usize,
    open_char: char,
    close_char: char,
) -> Option<usize> {
    let mut depth = 0usize;
    for (index, token) in tokens.iter().enumerate().skip(open) {
        if let TokenKind::Punct(ch) = token.kind {
            if ch == open_char {
                depth += 1;
            } else if ch == close_char {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(index);
                }
            }
        }
    }
    None
}

fn token_arguments(tokens: &[Token], open: usize, close: usize) -> Vec<(usize, usize)> {
    if open + 1 >= close {
        return Vec::new();
    }
    let mut ranges = Vec::new();
    let mut start = open + 1;
    let mut depth = 0usize;
    let mut index = open + 1;
    while index < close {
        if let TokenKind::Punct(ch) = tokens[index].kind {
            match ch {
                '(' | '[' | '{' => depth += 1,
                ')' | ']' | '}' => depth = depth.saturating_sub(1),
                ',' if depth == 0 => {
                    ranges.push((start, index));
                    start = index + 1;
                }
                _ => {}
            }
        }
        index += 1;
    }
    ranges.push((start, close));
    ranges
}

/// A literal argument must contain exactly one non-interpolated string token.
fn static_argument_token(tokens: &[Token], range: (usize, usize)) -> Option<(String, Span)> {
    if range.1 != range.0 + 1 {
        return None;
    }
    let token = tokens.get(range.0)?;
    match &token.kind {
        TokenKind::Literal {
            value,
            dynamic: false,
        } => {
            let span = Span::new(
                u32::try_from(token.start).unwrap_or(0),
                u32::try_from(token.end).unwrap_or(0),
                1,
                1,
            );
            Some((value.clone(), span))
        }
        _ => None,
    }
}

fn method_call_arguments(tokens: &[Token], method: &str) -> Vec<(usize, usize)> {
    let mut calls = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        if !token_is_punct(Some(token), '.') {
            continue;
        }
        if !token_is_ident(tokens.get(index + 1), method) {
            continue;
        }
        let mut cursor = index + 2;
        if token_is_punct(tokens.get(cursor), '?') && token_is_punct(tokens.get(cursor + 1), '.') {
            cursor += 2;
        }
        if !token_is_punct(tokens.get(cursor), '(') {
            continue;
        }
        if let Some(close) = matching_token(tokens, cursor, '(', ')') {
            calls.push((cursor, close));
        }
    }
    calls
}

fn is_custom_property_name(name: &str) -> bool {
    name.starts_with("--")
        && name.len() > 2
        && name[2..]
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || !ch.is_ascii())
}

fn add_class_tokens(usage: &mut Usage, value: &str) {
    for token in value.split_whitespace() {
        if !token.is_empty() && !token.contains('$') && !token.contains('{') {
            usage.classes.insert(token.to_string());
        }
        for name in var_references(token) {
            usage.custom_property_uses.insert(name);
        }
    }
}

fn add_class_list_call(
    usage: &mut Usage,
    tokens: &[Token],
    method: &str,
    open: usize,
    close: usize,
) {
    for (argument_index, range) in token_arguments(tokens, open, close).into_iter().enumerate() {
        if method == "toggle" && argument_index > 0 {
            // `toggle(token, force)` takes a boolean condition, not a class.
            continue;
        }
        if let Some((value, _)) = static_argument_token(tokens, range) {
            add_class_tokens(usage, &value);
        } else {
            let empty = range.1 <= range.0;
            if method == "toggle" && argument_index == 0 && empty {
                continue;
            }
            usage.dynamic = true;
        }
    }
}

fn add_static_strings_in_range(usage: &mut Usage, tokens: &[Token], start: usize, end: usize) {
    for token in &tokens[start..end.min(tokens.len())] {
        if let TokenKind::Literal { value, dynamic } = &token.kind {
            add_class_tokens(usage, value);
            if *dynamic {
                usage.dynamic = true;
            }
            for name in var_references(value) {
                usage.custom_property_uses.insert(name);
            }
        }
    }
}

fn next_font_bindings(tokens: &[Token]) -> (BTreeSet<String>, BTreeSet<String>, bool) {
    let mut bindings = BTreeSet::new();
    let mut namespaces = BTreeSet::new();
    let mut direct_require = false;
    for (position, token) in tokens.iter().enumerate() {
        if token_is_ident(Some(token), "import") {
            if token_is_punct(tokens.get(position + 1), '(')
                || token_is_punct(tokens.get(position + 1), '.')
            {
                continue;
            }
            let mut cursor = position + 1;
            let mut depth = 0usize;
            let mut from = None;
            while cursor < tokens.len() {
                match tokens[cursor].kind {
                    TokenKind::Punct(';') if depth == 0 => break,
                    TokenKind::Punct('{') => depth += 1,
                    TokenKind::Punct('}') => depth = depth.saturating_sub(1),
                    TokenKind::Ident(ref name) if name == "from" && depth == 0 => {
                        from = Some(cursor);
                        break;
                    }
                    _ => {}
                }
                cursor += 1;
            }
            let Some(from) = from else { continue };
            let Some(Token {
                kind:
                    TokenKind::Literal {
                        value,
                        dynamic: false,
                    },
                ..
            }) = tokens.get(from + 1)
            else {
                continue;
            };
            if value != "next/font/google" && value != "next/font/local" {
                continue;
            }
            let mut cursor = position + 1;
            while cursor < from {
                match &tokens[cursor].kind {
                    TokenKind::Punct('{') => {
                        cursor += 1;
                        while cursor < from && !token_is_punct(tokens.get(cursor), '}') {
                            if token_is_punct(tokens.get(cursor), ',')
                                || token_is_ident(tokens.get(cursor), "type")
                            {
                                cursor += 1;
                                continue;
                            }
                            if let TokenKind::Ident(name) = &tokens[cursor].kind {
                                cursor += 1;
                                if token_is_ident(tokens.get(cursor), "as") {
                                    cursor += 1;
                                    if let Some(Token {
                                        kind: TokenKind::Ident(alias),
                                        ..
                                    }) = tokens.get(cursor)
                                    {
                                        bindings.insert(alias.clone());
                                        cursor += 1;
                                    }
                                } else {
                                    bindings.insert(name.clone());
                                }
                            } else {
                                cursor += 1;
                            }
                        }
                        cursor += 1;
                    }
                    TokenKind::Punct('*') => {
                        if token_is_ident(tokens.get(cursor + 1), "as") {
                            if let Some(Token {
                                kind: TokenKind::Ident(namespace),
                                ..
                            }) = tokens.get(cursor + 2)
                            {
                                namespaces.insert(namespace.clone());
                            }
                            cursor += 3;
                        } else {
                            cursor += 1;
                        }
                    }
                    TokenKind::Ident(name) if name != "type" => {
                        bindings.insert(name.clone());
                        cursor += 1;
                    }
                    _ => cursor += 1,
                }
            }
            continue;
        }
        let TokenKind::Literal {
            value,
            dynamic: false,
        } = &token.kind
        else {
            continue;
        };
        if value != "next/font/google" && value != "next/font/local" {
            continue;
        }
        if !token_is_punct(tokens.get(position.wrapping_sub(1)), '(')
            || !token_is_ident(tokens.get(position.wrapping_sub(2)), "require")
        {
            continue;
        }
        if token_is_punct(tokens.get(position + 1), ')')
            && token_is_punct(tokens.get(position + 2), '(')
        {
            direct_require = true;
        }
        // `const Inter = require(...)` / `const { Inter } = require(...)`.
        if token_is_punct(tokens.get(position.wrapping_sub(3)), '=') {
            let binding = position.wrapping_sub(4);
            if let Some(Token {
                kind: TokenKind::Ident(name),
                ..
            }) = tokens.get(binding)
            {
                bindings.insert(name.clone());
            } else if token_is_punct(tokens.get(binding), '}') {
                let mut cursor = binding;
                while cursor > 0 && !token_is_punct(tokens.get(cursor), '{') {
                    if let Some(Token {
                        kind: TokenKind::Ident(name),
                        ..
                    }) = tokens.get(cursor)
                        && name != "type"
                        && name != "as"
                    {
                        bindings.insert(name.clone());
                    }
                    cursor -= 1;
                }
            }
        }
    }
    (bindings, namespaces, direct_require)
}

fn collect_next_font_variables(
    tokens: &[Token],
    start: usize,
    end: usize,
    variables: &mut BTreeSet<String>,
) {
    let mut cursor = start;
    while cursor < end.min(tokens.len()) {
        let is_variable_key = token_is_ident(tokens.get(cursor), "variable")
            || matches!(&tokens[cursor].kind, TokenKind::Literal { value, dynamic: false } if value == "variable");
        if is_variable_key
            && token_is_punct(tokens.get(cursor + 1), ':')
            && let Some(Token {
                kind:
                    TokenKind::Literal {
                        value,
                        dynamic: false,
                    },
                ..
            }) = tokens.get(cursor + 2)
            && is_custom_property_name(value)
        {
            variables.insert(value.clone());
        }
        cursor += 1;
    }
}

fn scan_source(input: &CssInput) -> Usage {
    let mut usage = Usage::default();
    let source = &input.source;
    let extension = input
        .path
        .rsplit_once('.')
        .map_or("", |(_, extension)| extension)
        .to_ascii_lowercase();
    if matches!(extension.as_str(), "vue" | "svelte" | "astro") {
        usage.unparsed_component = true;
        return usage;
    }
    let tokens = tokenize_js(source);
    let index = LineIndex::new(source);

    // `className="a b"`, `className={'a'}`, `className={cn('a', 'b')}`.
    for (position, token) in tokens.iter().enumerate() {
        let Some(name) = (match &token.kind {
            TokenKind::Ident(name) => Some(name.as_str()),
            _ => None,
        }) else {
            continue;
        };
        if !matches!(name, "className" | "class") {
            continue;
        }
        if token_is_punct(tokens.get(position.wrapping_sub(1)), '.') {
            continue;
        }
        if !token_is_punct(tokens.get(position + 1), '=') {
            continue;
        }
        let value_position = position + 2;
        match tokens.get(value_position).map(|token| &token.kind) {
            Some(TokenKind::Literal { value, dynamic }) => {
                add_class_tokens(&mut usage, value);
                if *dynamic {
                    usage.dynamic = true;
                }
            }
            Some(TokenKind::Punct('{')) => {
                if let Some(close) = matching_token(&tokens, value_position, '{', '}') {
                    add_static_strings_in_range(&mut usage, &tokens, value_position + 1, close);
                }
            }
            _ => {}
        }
    }

    // CSS Module member access: `styles.name`, `classes["name"]`.
    for (position, token) in tokens.iter().enumerate() {
        let TokenKind::Ident(name) = &token.kind else {
            continue;
        };
        if name != "styles" && name != "classes" {
            continue;
        }
        if token_is_punct(tokens.get(position.wrapping_sub(1)), '.') {
            // `object.styles.foo` is still a member access on the object
            // named `styles`; keep the previous behavior and scan it.
        }
        if token_is_punct(tokens.get(position + 1), '.') {
            if let Some(Token {
                kind: TokenKind::Ident(member),
                ..
            }) = tokens.get(position + 2)
            {
                usage.module_members.insert(member.clone());
            }
        } else if token_is_punct(tokens.get(position + 1), '[')
            && let Some(close) = matching_token(&tokens, position + 1, '[', ']')
        {
            if let Some((member, _)) = static_argument_token(&tokens, (position + 2, close)) {
                usage.module_members.insert(member);
            } else {
                usage.dynamic = true;
            }
        }
    }

    // String-literal `var(--x)` values in source (inline styles/arbitrary
    // Tailwind values such as `bg-[var(--brand)]`). Comments and non-literal
    // text are already excluded by the tokenizer.
    for token in &tokens {
        if let TokenKind::Literal { value, .. } = &token.kind {
            for name in var_references(value) {
                usage.custom_property_uses.insert(name);
            }
        }
    }

    // clsx/cn/classnames string arguments.
    for (position, token) in tokens.iter().enumerate() {
        let TokenKind::Ident(name) = &token.kind else {
            continue;
        };
        if !matches!(name.as_str(), "clsx" | "cn" | "classnames") {
            continue;
        }
        let mut cursor = position + 1;
        if token_is_punct(tokens.get(cursor), '?') && token_is_punct(tokens.get(cursor + 1), '.') {
            cursor += 2;
        }
        if !token_is_punct(tokens.get(cursor), '(') {
            continue;
        }
        if let Some(close) = matching_token(&tokens, cursor, '(', ')') {
            add_static_strings_in_range(&mut usage, &tokens, cursor + 1, close);
        }
    }

    let (next_font_bindings, next_font_namespaces, has_direct_next_font_require) =
        next_font_bindings(&tokens);
    let mut next_font_variables = BTreeSet::new();
    for (position, token) in tokens.iter().enumerate() {
        let TokenKind::Ident(name) = &token.kind else {
            continue;
        };
        let mut cursor = position + 1;
        let is_font_call = if next_font_bindings.contains(name) {
            true
        } else if next_font_namespaces.contains(name) {
            if token_is_punct(tokens.get(cursor), '.')
                && matches!(
                    tokens.get(cursor + 1),
                    Some(Token {
                        kind: TokenKind::Ident(_),
                        ..
                    })
                )
            {
                cursor += 2;
                true
            } else {
                false
            }
        } else {
            false
        };
        if !is_font_call {
            continue;
        }
        if token_is_punct(tokens.get(cursor), '?') && token_is_punct(tokens.get(cursor + 1), '.') {
            cursor += 2;
        }
        if !token_is_punct(tokens.get(cursor), '(') {
            continue;
        }
        if let Some(close) = matching_token(&tokens, cursor, '(', ')') {
            collect_next_font_variables(&tokens, cursor + 1, close, &mut next_font_variables);
        }
    }
    if has_direct_next_font_require {
        for (position, token) in tokens.iter().enumerate() {
            if !matches!(
                &token.kind,
                TokenKind::Literal { value, dynamic: false }
                    if value == "next/font/google" || value == "next/font/local"
            ) || !token_is_punct(tokens.get(position.wrapping_sub(1)), '(')
                || !token_is_ident(tokens.get(position.wrapping_sub(2)), "require")
            {
                continue;
            }
            let Some(require_close) = matching_token(&tokens, position - 1, '(', ')') else {
                continue;
            };
            if token_is_punct(tokens.get(require_close + 1), '(')
                && let Some(close) = matching_token(&tokens, require_close + 1, '(', ')')
            {
                collect_next_font_variables(
                    &tokens,
                    require_close + 2,
                    close,
                    &mut next_font_variables,
                );
            }
        }
    }

    for (position, token) in tokens.iter().enumerate() {
        // `style={{ [property]: value }}`: a computed style key could write
        // any custom property, so property liveness fails closed.
        if token_is_ident(Some(token), "style")
            && token_is_punct(tokens.get(position + 1), '=')
            && token_is_punct(tokens.get(position + 2), '{')
            && let Some(close) = matching_token(&tokens, position + 2, '{', '}')
        {
            let mut cursor = position + 3;
            while cursor < close {
                if token_is_punct(tokens.get(cursor), '{')
                    && let Some(inner_close) = matching_token(&tokens, cursor, '{', '}')
                {
                    let mut inner = cursor + 1;
                    while inner < inner_close {
                        if token_is_punct(tokens.get(inner), '[')
                            && let Some(bracket_close) = matching_token(&tokens, inner, '[', ']')
                            && token_is_punct(tokens.get(bracket_close + 1), ':')
                            && static_argument_token(&tokens, (inner + 1, bracket_close)).is_none()
                        {
                            usage.property_dynamic = true;
                        }
                        inner += 1;
                    }
                    cursor = inner_close;
                }
                cursor += 1;
            }
        }
        // Object-literal string keys `{ "--reveal-x": value }`.
        if let TokenKind::Literal {
            value,
            dynamic: false,
        } = &token.kind
            && is_custom_property_name(value)
            && token_is_punct(tokens.get(position + 1), ':')
            && (position == 0
                || token_is_punct(tokens.get(position - 1), '{')
                || token_is_punct(tokens.get(position - 1), ','))
        {
            usage.custom_property_definitions.insert(value.clone());
        }
        // A next/font call option `variable: "--font-inter"`.
        if (token_is_ident(Some(token), "variable")
            || matches!(&token.kind, TokenKind::Literal { value, dynamic: false } if value == "variable"))
            && token_is_punct(tokens.get(position + 1), ':')
            && let Some(Token {
                kind:
                    TokenKind::Literal {
                        value,
                        dynamic: false,
                    },
                ..
            }) = tokens.get(position + 2)
            && is_custom_property_name(value)
            && next_font_variables.contains(value)
        {
            usage.custom_property_definitions.insert(value.clone());
        }
        // `el.style["--x"] = ...` assignments.
        if token_is_punct(Some(token), '.')
            && token_is_ident(tokens.get(position + 1), "style")
            && token_is_punct(tokens.get(position + 2), '[')
            && let Some(close) = matching_token(&tokens, position + 2, '[', ']')
            && token_is_punct(tokens.get(close + 1), '=')
            && !token_is_punct(tokens.get(close + 2), '=')
        {
            match static_argument_token(&tokens, (position + 3, close)) {
                Some((value, _)) if is_custom_property_name(&value) => {
                    usage.custom_property_definitions.insert(value);
                }
                _ => usage.property_dynamic = true,
            }
        }
    }

    // `classList.add/remove/toggle/replace/contains("...")`.
    for marker in ["classList"] {
        for (position, token) in tokens.iter().enumerate() {
            if !token_is_ident(Some(token), marker) {
                continue;
            }
            // Require member access `.classList` or optional `?.classList`.
            if !token_is_punct(tokens.get(position.wrapping_sub(1)), '.') {
                continue;
            }
            let mut cursor = position + 1;
            if token_is_punct(tokens.get(cursor), '?')
                && token_is_punct(tokens.get(cursor + 1), '.')
            {
                cursor += 2;
            } else if token_is_punct(tokens.get(cursor), '.') {
                cursor += 1;
            } else {
                continue;
            }
            let Some(Token {
                kind: TokenKind::Ident(method),
                ..
            }) = tokens.get(cursor)
            else {
                continue;
            };
            if !matches!(
                method.as_str(),
                "add" | "remove" | "toggle" | "replace" | "contains"
            ) {
                continue;
            }
            cursor += 1;
            if token_is_punct(tokens.get(cursor), '?')
                && token_is_punct(tokens.get(cursor + 1), '.')
            {
                cursor += 2;
            }
            if !token_is_punct(tokens.get(cursor), '(') {
                continue;
            }
            if let Some(close) = matching_token(&tokens, cursor, '(', ')') {
                add_class_list_call(&mut usage, &tokens, method, cursor, close);
            }
        }
    }

    // `style.setProperty("--x", ...)`: literals define custom properties,
    // dynamic names fail closed because they may target any custom property.
    for (open, close) in method_call_arguments(&tokens, "setProperty") {
        let arguments = token_arguments(&tokens, open, close);
        let Some(first) = arguments.first() else {
            usage.property_dynamic = true;
            continue;
        };
        match static_argument_token(&tokens, *first) {
            Some((value, _)) if is_custom_property_name(&value) => {
                usage.custom_property_definitions.insert(value);
            }
            Some(_) => {}
            None => usage.property_dynamic = true,
        }
    }

    // `getComputedStyle(element).getPropertyValue("--x")` and direct
    // declaration reads. Dynamic property expressions are intentionally
    // ignored rather than reported.
    for (open, close) in method_call_arguments(&tokens, "getPropertyValue") {
        let arguments = token_arguments(&tokens, open, close);
        let Some(first) = arguments.first() else {
            continue;
        };
        match static_argument_token(&tokens, *first) {
            Some((value, raw_span)) if is_custom_property_name(&value) => {
                let start = raw_span.start;
                let end = raw_span.end;
                let span = index.span(source, start, end);
                usage
                    .custom_property_reads
                    .push((value, input.path.clone(), span));
            }
            Some(_) => {}
            None => {
                // A computed property name could read any custom property.
                usage.property_dynamic = true;
            }
        }
    }

    usage
}

fn normalize_block(body: &str) -> String {
    let mut parts: Vec<String> = declaration_parts(body)
        .into_iter()
        .map(|(start, end)| {
            body[start..end]
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        })
        .filter(|part| !part.is_empty())
        .collect();
    parts.sort();
    parts.join(";")
}

fn css_deletability(
    module: bool,
    global_scope: bool,
    allow_unused: bool,
    dynamic: bool,
    reason: &str,
) -> (bool, String) {
    if dynamic {
        (false, "dynamic-usage".to_string())
    } else if !module && !global_scope {
        (false, "global-css".to_string())
    } else if global_scope && !allow_unused {
        (false, "global-css-advisory".to_string())
    } else {
        (true, reason.to_string())
    }
}

fn unused_css_items(
    defs: &[CssDef],
    global_scope: bool,
    allow_unused: bool,
    dynamic: bool,
    reason: &str,
    referenced: impl Fn(&CssDef) -> bool + Sync,
) -> Vec<UnusedCssItem> {
    let mut items: Vec<UnusedCssItem> = defs
        .par_iter()
        .filter_map(|def| {
            if referenced(def) {
                return None;
            }
            let (deletable, item_reason) =
                css_deletability(def.module, global_scope, allow_unused, dynamic, reason);
            Some(UnusedCssItem {
                name: def.name.clone(),
                file: def.file.clone(),
                span: def.span,
                removal_span: if deletable { def.removal_span } else { None },
                deletable,
                reason: item_reason,
            })
        })
        .collect();
    items.sort_by(|left, right| {
        left.file
            .cmp(&right.file)
            .then_with(|| left.span.start.cmp(&right.span.start))
            .then_with(|| left.name.cmp(&right.name))
    });
    items.dedup_by(|left, right| {
        left.file == right.file && left.name == right.name && left.span.start == right.span.start
    });
    items
}

enum ScannedCssInput<'a> {
    CssUnparsed,
    CssParsed(Box<Parsed>),
    Source { usage: Usage, source: &'a str },
}

/// Analyze styling references.
#[must_use]
pub fn analyze(inputs: &[CssInput], options: &StyleOptions, graph_hash: &str) -> StyleReport {
    let mut diagnostics = Vec::new();
    let mut classes: Vec<ClassDef> = Vec::new();
    let mut blocks: Vec<Block> = Vec::new();
    let mut keyframes: BTreeSet<String> = BTreeSet::new();
    let mut keyframe_defs = Vec::new();
    let mut keyframe_refs = Vec::new();
    let mut font_face_defs = Vec::new();
    let mut font_face_unparsed = Vec::new();
    let mut font_family_refs = Vec::new();
    let mut token_defs = Vec::new();
    let mut vars: BTreeSet<String> = BTreeSet::new();
    let mut var_refs = Vec::new();
    let mut rule_token_refs: Vec<RuleTokenRef> = Vec::new();
    let mut values = Vec::new();
    let mut source_texts: Vec<&str> = Vec::new();
    let mut animation_dynamic = false;
    let mut font_family_dynamic = false;
    let mut usage = Usage::default();
    let mut saw_css = false;

    let scanned: Vec<Option<ScannedCssInput<'_>>> = inputs
        .par_iter()
        .map(|input| {
            let extension = input
                .path
                .rsplit_once('.')
                .map_or("", |(_, extension)| extension);
            if extension.eq_ignore_ascii_case("css")
                || extension.eq_ignore_ascii_case("scss")
                || extension.eq_ignore_ascii_case("sass")
                || extension.eq_ignore_ascii_case("less")
            {
                if input.parse_status != "ok" {
                    return Some(ScannedCssInput::CssUnparsed);
                }
                Some(ScannedCssInput::CssParsed(Box::new(parse_css(input))))
            } else if input.parse_status == "ok" {
                Some(ScannedCssInput::Source {
                    usage: scan_source(input),
                    source: &input.source,
                })
            } else {
                None
            }
        })
        .collect();

    for (input, outcome) in inputs.iter().zip(scanned) {
        let Some(outcome) = outcome else {
            continue;
        };
        match outcome {
            ScannedCssInput::CssUnparsed => {
                diagnostics.push(StyleDiagnostic {
                    code: "styling_unparsed".to_string(),
                    message: "stylesheet has a parse error; classes are not candidates".to_string(),
                    category: shrike_core::DiagnosticCategory::Parse,
                    actionable: true,
                    file: Some(input.path.clone()),
                });
            }
            ScannedCssInput::CssParsed(mut parsed) => {
                saw_css = true;
                usage.classes.extend(std::mem::take(&mut parsed.composes));
                usage
                    .classes
                    .extend(std::mem::take(&mut parsed.applied_classes));
                classes.extend(parsed.classes);
                blocks.extend(parsed.blocks);
                keyframes.extend(parsed.keyframes);
                keyframe_defs.extend(parsed.keyframe_defs);
                keyframe_refs.extend(parsed.keyframe_refs);
                font_face_defs.extend(parsed.font_face_defs);
                font_face_unparsed.extend(parsed.font_face_unparsed);
                font_family_refs.extend(parsed.font_family_refs);
                token_defs.extend(parsed.token_defs);
                vars.extend(parsed.vars);
                var_refs.extend(parsed.var_refs);
                rule_token_refs.extend(parsed.rule_token_refs);
                values.extend(parsed.values);
                animation_dynamic |= parsed.animation_dynamic;
                font_family_dynamic |= parsed.font_family_dynamic;
            }
            ScannedCssInput::Source {
                usage: file_usage,
                source,
            } => {
                if file_usage.unparsed_component {
                    diagnostics.push(StyleDiagnostic {
                        code: "styling_unparsed_component".to_string(),
                        message: "component body is not parsed; its class usage is unknown"
                            .to_string(),
                        category: shrike_core::DiagnosticCategory::Parse,
                        actionable: true,
                        file: Some(input.path.clone()),
                    });
                }
                usage.classes.extend(file_usage.classes);
                usage.module_members.extend(file_usage.module_members);
                usage.dynamic |= file_usage.dynamic;
                usage
                    .custom_property_definitions
                    .extend(file_usage.custom_property_definitions);
                usage
                    .custom_property_reads
                    .extend(file_usage.custom_property_reads);
                usage
                    .custom_property_uses
                    .extend(file_usage.custom_property_uses);
                usage.property_dynamic |= file_usage.property_dynamic;
                source_texts.push(source);
            }
        }
    }

    for (file, _) in &font_face_unparsed {
        diagnostics.push(StyleDiagnostic {
            code: "styling_font_face_unparsed".to_string(),
            message: "font-face has no font-family declaration; it is not a candidate".to_string(),
            category: shrike_core::DiagnosticCategory::Parse,
            actionable: true,
            file: Some(file.clone()),
        });
    }

    let unparsed_component = diagnostics
        .iter()
        .any(|diagnostic| diagnostic.code == "styling_unparsed_component");
    let dynamic = usage.dynamic || unparsed_component;
    let global_scope = options.scope == "global";

    let mut used_classes: FastSet<&str> = fast_set_with_capacity(usage.classes.len());
    for class in &usage.classes {
        used_classes.insert(class.as_str());
    }
    let mut used_members: FastSet<&str> = fast_set_with_capacity(usage.module_members.len());
    for member in &usage.module_members {
        used_members.insert(member.as_str());
    }

    let mut unused_classes = Vec::new();
    for class in &classes {
        let used = used_classes.contains(class.name.as_str())
            || used_members.contains(class.name.as_str());
        if used {
            continue;
        }
        let (deletable, reason) = if dynamic {
            (false, "dynamic-class-name".to_string())
        } else if !class.module && !global_scope {
            (false, "global-css".to_string())
        } else if global_scope && !options.allow_unused {
            (false, "global-css-advisory".to_string())
        } else {
            (true, "unreferenced-class".to_string())
        };
        let rule_used = class.rule_classes.iter().any(|name| {
            used_classes.contains(name.as_str()) || used_members.contains(name.as_str())
        });
        let removal_span = if deletable && !rule_used {
            class.removal_span
        } else {
            None
        };
        unused_classes.push(UnusedClass {
            name: class.name.clone(),
            file: class.file.clone(),
            span: class.span,
            removal_span,
            deletable,
            reason,
        });
    }
    unused_classes.sort_by(|left, right| {
        left.file
            .cmp(&right.file)
            .then_with(|| left.span.start.cmp(&right.span.start))
            .then_with(|| left.name.cmp(&right.name))
    });
    unused_classes.dedup_by(|left, right| {
        left.file == right.file && left.name == right.name && left.span.start == right.span.start
    });

    let mut keyframe_ref_set: FastSet<&str> = fast_set_with_capacity(keyframe_refs.len());
    for (name, _, _) in &keyframe_refs {
        keyframe_ref_set.insert(name.as_str());
    }
    let unused_keyframes = unused_css_items(
        &keyframe_defs,
        global_scope,
        options.allow_unused,
        dynamic || animation_dynamic,
        "unreferenced-keyframes",
        |def| {
            keyframe_ref_set.contains(def.name.as_str())
                || values.iter().any(|value| value.contains(&def.name))
                || source_texts.iter().any(|text| text.contains(&def.name))
        },
    );

    let (font_family_ref_lowers, lower_values, lower_sources) = if font_face_defs.is_empty() {
        (fast_set(), Vec::new(), Vec::new())
    } else {
        let mut refs = fast_set_with_capacity(font_family_refs.len());
        for (name, _, _) in &font_family_refs {
            refs.insert(name.to_lowercase());
        }
        let l_vals: Vec<String> = values.par_iter().map(|v| v.to_lowercase()).collect();
        let l_srcs: Vec<String> = source_texts.par_iter().map(|s| s.to_lowercase()).collect();
        (refs, l_vals, l_srcs)
    };
    let unused_font_faces = unused_css_items(
        &font_face_defs,
        global_scope,
        options.allow_unused,
        dynamic || font_family_dynamic,
        "unreferenced-font-face",
        |def| {
            let lower = def.name.to_lowercase();
            font_family_ref_lowers.contains(&lower)
                || lower_values.iter().any(|value| value.contains(&lower))
                || lower_sources.iter().any(|text| text.contains(&lower))
        },
    );

    let mut known_vars = vars.clone();
    known_vars.extend(usage.custom_property_definitions.iter().cloned());

    // Token liveness is a small dependency graph: live rules and JS reads or
    // writes seed tokens, then token -> token `var()` dependencies propagate.
    // Raw source substring matching is intentionally gone: text in comments,
    // strings, or dead selectors must not keep a token alive.
    let mut live_tokens: BTreeSet<String> = BTreeSet::new();
    for def in &token_defs {
        if def.theme && (dynamic || theme_token_live(def, &usage.classes)) {
            live_tokens.insert(def.name.clone());
        }
    }
    live_tokens.extend(usage.custom_property_definitions.iter().cloned());
    live_tokens.extend(usage.custom_property_uses.iter().cloned());
    for (name, _, _) in &usage.custom_property_reads {
        live_tokens.insert(name.clone());
    }
    for rule in &rule_token_refs {
        let rule_live = rule.classes.is_empty()
            || rule.classes.iter().any(|class| {
                used_classes.contains(class.as_str()) || used_members.contains(class.as_str())
            });
        if rule_live {
            live_tokens.extend(rule.tokens.iter().cloned());
        }
    }
    let mut token_dependencies: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for def in &token_defs {
        token_dependencies
            .entry(def.name.clone())
            .or_default()
            .extend(def.dependencies.iter().cloned());
    }
    let mut queue: VecDeque<String> = live_tokens.iter().cloned().collect();
    while let Some(name) = queue.pop_front() {
        if let Some(dependencies) = token_dependencies.get(&name) {
            for dependency in dependencies {
                if live_tokens.insert(dependency.clone()) {
                    queue.push_back(dependency.clone());
                }
            }
        }
    }
    let token_dynamic = dynamic || usage.property_dynamic;
    let unused_tokens = unused_css_items(
        &token_defs,
        global_scope,
        options.allow_unused,
        token_dynamic,
        "unreferenced-custom-property",
        |def| live_tokens.contains(&def.name),
    );

    let mut duplicate_blocks = Vec::new();
    let fingerprinted_blocks: Vec<Option<(String, &Block)>> = blocks
        .par_iter()
        .map(|block| {
            let normalized = normalize_block(&block.body);
            if normalized.is_empty() {
                None
            } else {
                let hash = hash_bytes(normalized.as_bytes());
                let hex = hash.split_once(':').map_or(hash.as_str(), |(_, hex)| hex);
                Some((format!("css:{}", &hex[..16]), block))
            }
        })
        .collect();
    let mut by_body: BTreeMap<String, Vec<&Block>> = BTreeMap::new();
    for (fp, block) in fingerprinted_blocks.into_iter().flatten() {
        by_body.entry(fp).or_default().push(block);
    }
    for (fingerprint, entries) in by_body {
        if entries.len() < 2 {
            continue;
        }
        let mut selectors: Vec<String> =
            entries.iter().map(|block| block.selector.clone()).collect();
        selectors.sort();
        selectors.dedup();
        let mut files: Vec<String> = entries.iter().map(|block| block.file.clone()).collect();
        files.sort();
        files.dedup();
        let lines = entries.iter().map(|block| block.lines).max().unwrap_or(0);
        duplicate_blocks.push(DuplicateBlock {
            fingerprint,
            selectors,
            files,
            lines,
        });
    }
    duplicate_blocks.sort_by(|left, right| left.fingerprint.cmp(&right.fingerprint));

    let mut broken_references = Vec::new();
    for name in &usage.module_members {
        if !classes.iter().any(|class| &class.name == name) {
            broken_references.push(BrokenReference {
                kind: "class".to_string(),
                name: name.clone(),
                file: String::new(),
                span: Span::default(),
                detail: "CSS Module member is used but not defined".to_string(),
            });
        }
    }
    for (name, file, span) in &keyframe_refs {
        if !keyframes.contains(name) && name != "none" && name != "initial" && name != "inherit" {
            broken_references.push(BrokenReference {
                kind: "keyframes".to_string(),
                name: name.clone(),
                file: file.clone(),
                span: *span,
                detail: "animation references a keyframe that is not defined".to_string(),
            });
        }
    }
    for (name, file, span) in &var_refs {
        if !usage.property_dynamic && !known_vars.contains(name) {
            broken_references.push(BrokenReference {
                kind: "custom-property".to_string(),
                name: name.clone(),
                file: file.clone(),
                span: *span,
                detail: "var() references a custom property that is not defined".to_string(),
            });
        }
    }
    for (name, file, span) in &usage.custom_property_reads {
        if !usage.property_dynamic && !known_vars.contains(name) {
            broken_references.push(BrokenReference {
                kind: "custom-property".to_string(),
                name: name.clone(),
                file: file.clone(),
                span: *span,
                detail: "JavaScript reads a custom property that is not defined".to_string(),
            });
        }
    }
    broken_references.sort_by(|left, right| {
        left.file
            .cmp(&right.file)
            .then_with(|| left.span.start.cmp(&right.span.start))
            .then_with(|| left.name.cmp(&right.name))
    });
    broken_references.dedup_by(|left, right| {
        left.kind == right.kind && left.name == right.name && left.file == right.file
    });

    if !saw_css {
        diagnostics.push(StyleDiagnostic {
            code: "styling_no_stylesheets".to_string(),
            message: "no CSS files were analyzed".to_string(),
            category: shrike_core::DiagnosticCategory::Other,
            actionable: false,
            file: None,
        });
    }

    StyleReport {
        schema_version: "1.2".to_string(),
        graph_hash: graph_hash.to_string(),
        summary: StyleSummary {
            classes: u32::try_from(classes.len()).unwrap_or(0),
            unused: u32::try_from(unused_classes.len()).unwrap_or(0),
            duplicates: u32::try_from(duplicate_blocks.len()).unwrap_or(0),
            broken_references: u32::try_from(broken_references.len()).unwrap_or(0),
            unused_keyframes: u32::try_from(unused_keyframes.len()).unwrap_or(0),
            unused_font_faces: u32::try_from(unused_font_faces.len()).unwrap_or(0),
            unused_tokens: u32::try_from(unused_tokens.len()).unwrap_or(0),
        },
        unused_classes,
        unused_keyframes,
        unused_font_faces,
        unused_tokens,
        duplicate_blocks,
        broken_references,
        diagnostics,
    }
}
