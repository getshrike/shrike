//! Token normalization for the three clone modes.

use serde::{Deserialize, Serialize};

use crate::lexer::{Token, TokenKind};

/// Clone mode. `strict` keeps identifiers and literals, `mild` replaces them
/// with placeholders, and `weak` is `mild` plus near-match grouping in
/// [`crate::group`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Normalization {
    Strict,
    #[default]
    Mild,
    Weak,
}

impl Normalization {
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "strict" => Some(Self::Strict),
            "mild" => Some(Self::Mild),
            "weak" => Some(Self::Weak),
            _ => None,
        }
    }

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Strict => "strict",
            Self::Mild => "mild",
            Self::Weak => "weak",
        }
    }
}

/// Normalize one token. Keywords and punctuation are preserved so structural
/// clones stay structural; identifiers and literals collapse to placeholders.
#[must_use]
pub(crate) fn normalize_token(token: &Token, mode: Normalization) -> String {
    if mode == Normalization::Strict {
        return token.text.clone();
    }
    match token.kind {
        TokenKind::Identifier | TokenKind::PrivateName => "$ID".to_string(),
        TokenKind::Number => "$NUM".to_string(),
        TokenKind::String => "$STR".to_string(),
        TokenKind::Template => "$TMPL".to_string(),
        TokenKind::Regex => "$REGEX".to_string(),
        TokenKind::Keyword | TokenKind::Punct => token.text.clone(),
    }
}

/// Normalize a token stream.
#[must_use]
pub fn normalize(tokens: &[Token], mode: Normalization) -> Vec<String> {
    tokens
        .iter()
        .map(|token| normalize_token(token, mode))
        .collect()
}
