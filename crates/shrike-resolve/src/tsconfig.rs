//! Drop tsconfig dependencies that are not present before the resolver reads
//! a config.
//!
//! `oxc_resolver` treats a missing `extends` target or project reference as an
//! error for the whole config, so the config's own `paths` disappear with it.
//! That state is normal for this tool: a commit tree never has `node_modules`,
//! a CI job may analyze before it installs, and a framework generates some
//! bases (`.nuxt/tsconfig.json`) at build time. The options the repository
//! itself declares are still correct, so keep them and report what is missing.

use std::borrow::Cow;
use std::ops::Range;

/// A config a tsconfig depends on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ConfigDependency {
    Extends(String),
    Reference(String),
}

impl ConfigDependency {
    pub(crate) fn specifier(&self) -> &str {
        match self {
            Self::Extends(value) | Self::Reference(value) => value,
        }
    }
}

/// Remove every `extends` target and project reference for which `present`
/// returns false. Returns the config text and the removed dependencies.
pub(crate) fn drop_missing<'a>(
    text: &'a str,
    present: impl Fn(&ConfigDependency) -> bool,
) -> (Cow<'a, str>, Vec<ConfigDependency>) {
    let mut missing = Vec::new();
    let mut edits: Vec<(Range<usize>, String)> = Vec::new();
    if let Some(range) = value_of(text, 0, "extends") {
        let (kept, dropped): (Vec<_>, Vec<_>) = strings_in(text, &range)
            .into_iter()
            .map(ConfigDependency::Extends)
            .partition(&present);
        if !dropped.is_empty() {
            let kept: Vec<&str> = kept.iter().map(ConfigDependency::specifier).collect();
            edits.push((range, serde_json::json!(kept).to_string()));
            missing.extend(dropped);
        }
    }
    if let Some(range) = value_of(text, 0, "references") {
        let (kept, dropped): (Vec<_>, Vec<_>) = reference_paths(text, &range)
            .into_iter()
            .map(ConfigDependency::Reference)
            .partition(&present);
        if !dropped.is_empty() {
            let kept: Vec<serde_json::Value> = kept
                .iter()
                .map(|dependency| serde_json::json!({ "path": dependency.specifier() }))
                .collect();
            edits.push((range, serde_json::json!(kept).to_string()));
            missing.extend(dropped);
        }
    }
    if edits.is_empty() {
        return (Cow::Borrowed(text), missing);
    }
    // Apply from the end so earlier ranges stay valid.
    edits.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
    let mut output = text.to_string();
    for (range, replacement) in edits {
        output.replace_range(range, &replacement);
    }
    (Cow::Owned(output), missing)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Token {
    Text,
    Punctuation(u8),
    Scalar,
}

/// The next JSONC token at or after `from`, skipping whitespace and comments.
fn next_token(text: &str, mut from: usize) -> Option<(Token, Range<usize>)> {
    let bytes = text.as_bytes();
    loop {
        let byte = *bytes.get(from)?;
        if byte.is_ascii_whitespace() || text[from..].starts_with('\u{feff}') {
            from += text[from..].chars().next().map_or(1, char::len_utf8);
        } else if text[from..].starts_with("//") {
            from += text[from..].find('\n').unwrap_or(text.len() - from);
        } else if text[from..].starts_with("/*") {
            from += text[from..]
                .find("*/")
                .map_or(text.len() - from, |end| end + 2);
        } else {
            break;
        }
    }
    let start = from;
    match bytes[start] {
        b'"' => {
            let mut end = start + 1;
            while end < bytes.len() && bytes[end] != b'"' {
                end += if bytes[end] == b'\\' { 2 } else { 1 };
            }
            Some((Token::Text, start..(end + 1).min(bytes.len())))
        }
        byte @ (b'{' | b'}' | b'[' | b']' | b':' | b',') => {
            Some((Token::Punctuation(byte), start..start + 1))
        }
        _ => {
            let length = text[start..]
                .find(|character: char| {
                    character.is_whitespace() || matches!(character, ',' | '}' | ']' | ':' | '/')
                })
                .unwrap_or(text.len() - start)
                .max(text[start..].chars().next().map_or(1, char::len_utf8));
            Some((Token::Scalar, start..start + length))
        }
    }
}

/// The end of the value that starts with `token` at `range`.
fn value_end(text: &str, token: Token, range: &Range<usize>) -> Option<usize> {
    if !matches!(token, Token::Punctuation(b'{' | b'[')) {
        return Some(range.end);
    }
    let mut depth = 1usize;
    let mut position = range.end;
    while let Some((token, range)) = next_token(text, position) {
        position = range.end;
        match token {
            Token::Punctuation(b'{' | b'[') => depth += 1,
            Token::Punctuation(b'}' | b']') => {
                depth -= 1;
                if depth == 0 {
                    return Some(range.end);
                }
            }
            _ => {}
        }
    }
    None
}

/// The byte range of `key`'s value in the object that starts at or after
/// `from`. Nested objects and comments are never searched.
fn value_of(text: &str, from: usize, key: &str) -> Option<Range<usize>> {
    let (Token::Punctuation(b'{'), open) = next_token(text, from)? else {
        return None;
    };
    let mut position = open.end;
    loop {
        let (token, range) = next_token(text, position)?;
        match token {
            Token::Punctuation(b',') => {
                position = range.end;
                continue;
            }
            Token::Text => {}
            _ => return None,
        }
        let name = decode(&text[range.clone()]);
        let (Token::Punctuation(b':'), colon) = next_token(text, range.end)? else {
            return None;
        };
        let (token, value) = next_token(text, colon.end)?;
        let end = value_end(text, token, &value)?;
        if name.as_deref() == Some(key) {
            return Some(value.start..end);
        }
        position = end;
    }
}

/// Every string in a value that is one string or an array of strings.
fn strings_in(text: &str, range: &Range<usize>) -> Vec<String> {
    let mut output = Vec::new();
    let mut position = range.start;
    while let Some((token, item)) = next_token(text, position)
        && item.start < range.end
    {
        position = item.end;
        if token == Token::Text {
            output.extend(decode(&text[item]));
        }
    }
    output
}

/// The `path` of every object in a `references` array.
fn reference_paths(text: &str, range: &Range<usize>) -> Vec<String> {
    let mut output = Vec::new();
    let mut position = range.start + 1;
    while let Some((token, item)) = next_token(text, position)
        && item.start < range.end
    {
        let Some(end) = value_end(text, token, &item) else {
            break;
        };
        if token == Token::Punctuation(b'{')
            && let Some(path) = value_of(text, item.start, "path")
        {
            output.extend(decode(&text[path]));
        }
        position = end;
    }
    output
}

fn decode(literal: &str) -> Option<String> {
    serde_json::from_str(literal).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn missing(text: &str, absent: &[&str]) -> (String, Vec<String>) {
        let (text, dropped) =
            drop_missing(text, |dependency| !absent.contains(&dependency.specifier()));
        (
            text.into_owned(),
            dropped
                .iter()
                .map(|dependency| dependency.specifier().to_string())
                .collect(),
        )
    }

    #[test]
    fn a_config_with_every_dependency_is_unchanged() {
        let text = r#"{ "extends": "./base", "references": [{ "path": "./a" }] }"#;
        let (output, dropped) = drop_missing(text, |_| true);
        assert!(matches!(output, Cow::Borrowed(value) if value == text));
        assert!(dropped.is_empty());
    }

    #[test]
    fn missing_dependencies_are_removed_and_everything_else_is_kept() {
        for (text, absent, expected) in [
            (r#"{"extends":"gone"}"#, "gone", r#"{"extends":[]}"#),
            (
                r#"{"extends":["./a","gone"],"files":[]}"#,
                "gone",
                r#"{"extends":["./a"],"files":[]}"#,
            ),
            (
                "{\n  // \"extends\": \"other\"\n  \"extends\": \"gone\", // why\n}",
                "gone",
                "{\n  // \"extends\": \"other\"\n  \"extends\": [], // why\n}",
            ),
            (
                r#"{"compilerOptions":{"extends":"gone"},"extends":"gone"}"#,
                "gone",
                r#"{"compilerOptions":{"extends":"gone"},"extends":[]}"#,
            ),
            (
                r#"{"references":[{"path":"./a"},{"path":"gone"}],"extends":"./b"}"#,
                "gone",
                r#"{"references":[{"path":"./a"}],"extends":"./b"}"#,
            ),
        ] {
            let (output, dropped) = missing(text, &[absent]);
            assert_eq!(output, expected, "{text}");
            assert_eq!(dropped, [absent], "{text}");
        }
    }

    #[test]
    fn malformed_configs_are_returned_unchanged() {
        for text in [
            "",
            "[]",
            "{",
            r#"{"extends""#,
            r#"{"extends":"#,
            r#"{"extends":["gone""#,
            r#"{"extends":"gone"#,
            "{\"a\": /* open",
            "\u{feff}{}",
            "{\"é\": é}",
        ] {
            let (output, _) = missing(text, &[]);
            assert_eq!(output, text);
        }
    }
}
