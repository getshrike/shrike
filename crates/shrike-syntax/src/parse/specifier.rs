//! What a computed module specifier can be, read from its static parts.
//!
//! An unbounded specifier keeps every module of its package alive, so each
//! shape bounded here is a whole package that can be analyzed again.

use oxc_ast::ast::{Argument, CallExpression, Expression, MemberExpression};
use oxc_syntax::operator::BinaryOperator;

use crate::summary::DynamicSpecifier;

/// Extensions a bundler or Node loads as data. No analyzed module can match.
const ASSETS: &[&str] = &[
    "avif", "bmp", "css", "csv", "eot", "gif", "glsl", "gql", "graphql", "ico", "jpeg", "jpg",
    "json", "json5", "less", "mp3", "mp4", "node", "otf", "pdf", "png", "sass", "scss", "styl",
    "svg", "toml", "ttf", "txt", "wasm", "wav", "webm", "webp", "woff", "woff2", "xml", "yaml",
    "yml",
];

/// The static start and end of a string expression.
#[derive(Default)]
struct StaticText {
    prefix: String,
    suffix: String,
    /// The whole value is static; `prefix` and `suffix` are both that value.
    complete: bool,
    /// The value starts with the module's own directory, written as `.`.
    module_directory: bool,
}

impl StaticText {
    fn complete(text: impl Into<String>) -> Self {
        let text = text.into();
        Self {
            prefix: text.clone(),
            suffix: text,
            complete: true,
            module_directory: false,
        }
    }

    fn then(self, next: Self) -> Self {
        if self.complete && self.prefix.is_empty() {
            return next;
        }
        // `"file://" + __dirname` does not start at the module directory.
        let next = if next.module_directory {
            Self::default()
        } else {
            next
        };
        Self {
            suffix: if next.complete {
                format!("{}{}", self.suffix, next.suffix)
            } else {
                next.suffix
            },
            complete: self.complete && next.complete,
            module_directory: self.module_directory,
            prefix: if self.complete {
                self.prefix + &next.prefix
            } else {
                self.prefix
            },
        }
    }
}

/// The specifier of `import(expression)` or `require(expression)`.
pub(super) fn module_specifier(expression: &Expression<'_>) -> DynamicSpecifier {
    let text = static_text(expression);
    if !text.complete && !text.prefix.contains('/') && !text.prefix.starts_with('.') {
        return if names_an_asset(&text.suffix) {
            no_module()
        } else {
            DynamicSpecifier::Unknown
        };
    }
    bounded(text)
}

/// The URL argument of a worker or worklet. A bare prefix is a relative URL.
pub(super) fn url_specifier(expression: &Expression<'_>) -> DynamicSpecifier {
    let text = static_text(expression);
    if !text.complete
        && text.prefix.is_empty()
        && !matches!(expression, Expression::TemplateLiteral(_))
    {
        return DynamicSpecifier::Unknown;
    }
    bounded(text)
}

fn bounded(text: StaticText) -> DynamicSpecifier {
    if text.complete {
        DynamicSpecifier::Literal(text.prefix)
    } else if names_an_asset(&text.suffix) {
        no_module()
    } else if text.prefix.starts_with("file:") {
        // An absolute path on this machine, which can be any module.
        DynamicSpecifier::Unknown
    } else {
        DynamicSpecifier::TemplatePrefix(text.prefix)
    }
}

/// A specifier that cannot name an analyzed module. [`loads_module`] drops the
/// record before the summary is stored.
fn no_module() -> DynamicSpecifier {
    DynamicSpecifier::Glob {
        patterns: Vec::new(),
        excludes: Vec::new(),
    }
}

pub(super) fn loads_module(specifier: &DynamicSpecifier) -> bool {
    !matches!(
        specifier,
        DynamicSpecifier::Glob { patterns, excludes } if patterns.is_empty() && excludes.is_empty()
    )
}

fn names_an_asset(suffix: &str) -> bool {
    suffix.rsplit_once('.').is_some_and(|(_, extension)| {
        ASSETS
            .binary_search(&extension.to_ascii_lowercase().as_str())
            .is_ok()
    })
}

fn static_text(expression: &Expression<'_>) -> StaticText {
    match expression {
        Expression::StringLiteral(literal) => StaticText::complete(literal.value.as_str()),
        Expression::TemplateLiteral(template) => {
            let mut text = StaticText::complete("");
            for (index, quasi) in template.quasis.iter().enumerate() {
                let value = quasi.value.cooked.as_ref().unwrap_or(&quasi.value.raw);
                text = text.then(StaticText::complete(value.as_str()));
                if let Some(expression) = template.expressions.get(index) {
                    text = text.then(static_text(expression));
                }
            }
            text
        }
        Expression::BinaryExpression(binary) if binary.operator == BinaryOperator::Addition => {
            static_text(&binary.left).then(static_text(&binary.right))
        }
        Expression::Identifier(identifier) if identifier.name == "__dirname" => module_directory(),
        Expression::StaticMemberExpression(member)
            if member.property.name == "dirname"
                && matches!(
                    &member.object,
                    Expression::MetaProperty(meta)
                        if meta.meta.name == "import" && meta.property.name == "meta"
                ) =>
        {
            module_directory()
        }
        Expression::CallExpression(call) => joined_path(call).unwrap_or_default(),
        Expression::ParenthesizedExpression(inner) => static_text(&inner.expression),
        Expression::TSAsExpression(inner) => static_text(&inner.expression),
        Expression::TSSatisfiesExpression(inner) => static_text(&inner.expression),
        Expression::TSTypeAssertion(inner) => static_text(&inner.expression),
        Expression::TSNonNullExpression(inner) => static_text(&inner.expression),
        _ => StaticText::default(),
    }
}

fn module_directory() -> StaticText {
    StaticText {
        module_directory: true,
        ..StaticText::complete(".")
    }
}

/// `path.join(__dirname, "a", name)` and `path.resolve(__dirname, ...)`.
fn joined_path(call: &CallExpression<'_>) -> Option<StaticText> {
    let name = match &call.callee {
        Expression::Identifier(callee) => callee.name.as_str(),
        callee => match callee.as_member_expression()? {
            MemberExpression::StaticMemberExpression(member) => member.property.name.as_str(),
            _ => return None,
        },
    };
    if !matches!(name, "join" | "resolve") {
        return None;
    }
    let mut arguments = call.arguments.iter().map(Argument::as_expression);
    let mut text = static_text(arguments.next()??);
    if !text.module_directory {
        return None;
    }
    for argument in arguments {
        let part = argument.map(static_text).unwrap_or_default();
        // `resolve` restarts at an absolute part.
        if name == "resolve" && (part.prefix.starts_with('/') || part.prefix.is_empty()) {
            return None;
        }
        text = text.then(StaticText::complete("/")).then(part);
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assets_are_sorted_for_binary_search() {
        assert!(ASSETS.is_sorted());
        assert!(names_an_asset("/messages.JSON"));
        assert!(!names_an_asset("/messages"));
        assert!(!names_an_asset(".ts"));
    }
}
