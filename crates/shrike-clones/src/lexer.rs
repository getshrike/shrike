//! A deterministic JavaScript/TypeScript lexer.
//!
//! It is not a full parser: clone detection only needs a stable token sequence.
//! The lexer therefore handles the lexical grammar (comments, literals,
//! identifiers, punctuation, regex-vs-division) and treats JSX tags as ordinary
//! punctuation plus identifiers. A malformed construct is consumed to the next
//! safe boundary instead of panicking; the file is excluded by parse status
//! before the lexer runs.

use serde::{Deserialize, Serialize};

use shrike_core::Span;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TokenKind {
    Identifier,
    Keyword,
    Number,
    String,
    Template,
    Regex,
    Punct,
    PrivateName,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Token {
    pub kind: TokenKind,
    /// Raw token text. Clone output never serializes this; it is only used for
    /// equality and for `strict` normalization.
    pub text: String,
    pub span: Span,
}

const KEYWORDS: &[&str] = &[
    "as",
    "async",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "from",
    "function",
    "get",
    "if",
    "implements",
    "import",
    "in",
    "instanceof",
    "interface",
    "let",
    "new",
    "null",
    "of",
    "package",
    "private",
    "protected",
    "public",
    "return",
    "set",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "type",
    "typeof",
    "undefined",
    "var",
    "void",
    "while",
    "with",
    "yield",
    "satisfies",
    "keyof",
    "infer",
    "readonly",
    "declare",
    "namespace",
    "module",
    "abstract",
    "override",
    "accessor",
    "using",
];

fn is_identifier_start(ch: char) -> bool {
    ch == '_' || ch == '$' || ch.is_alphabetic() || (!ch.is_ascii() && !ch.is_whitespace())
}

fn is_identifier_part(ch: char) -> bool {
    is_identifier_start(ch) || ch.is_ascii_digit() || ch == '\u{200c}' || ch == '\u{200d}'
}

fn keyword(text: &str) -> bool {
    KEYWORDS.contains(&text)
}

struct Lexer<'a> {
    source: &'a str,
    bytes: &'a [u8],
    offset: usize,
    line: u32,
    column: u32,
    tokens: Vec<Token>,
}

impl<'a> Lexer<'a> {
    fn new(source: &'a str) -> Self {
        Self {
            source,
            bytes: source.as_bytes(),
            offset: 0,
            line: 1,
            column: 1,
            tokens: Vec::new(),
        }
    }

    fn peek(&self) -> Option<char> {
        self.source[self.offset..].chars().next()
    }

    fn peek_at(&self, ahead: usize) -> Option<char> {
        self.source[self.offset..].chars().nth(ahead)
    }

    fn starts_with(&self, text: &str) -> bool {
        self.source[self.offset..].starts_with(text)
    }

    fn advance(&mut self) -> Option<char> {
        let ch = self.peek()?;
        self.offset += ch.len_utf8();
        if ch == '\n' {
            self.line += 1;
            self.column = 1;
        } else {
            self.column += 1;
        }
        Some(ch)
    }

    fn advance_by(&mut self, count: usize) {
        for _ in 0..count {
            if self.advance().is_none() {
                break;
            }
        }
    }

    fn span_from(&self, start: usize, line: u32, column: u32) -> Span {
        let end_line = self.line;
        Span {
            start: u32::try_from(start).unwrap_or(u32::MAX),
            end: u32::try_from(self.offset).unwrap_or(u32::MAX),
            line,
            column,
            end_line,
        }
    }

    fn push(&mut self, kind: TokenKind, start: usize, line: u32, column: u32) {
        let text = self.source[start..self.offset].to_string();
        let span = self.span_from(start, line, column);
        self.tokens.push(Token { kind, text, span });
    }

    fn skip_trivia(&mut self) {
        loop {
            match self.peek() {
                Some(ch) if ch.is_whitespace() => {
                    self.advance();
                }
                Some('/') if self.starts_with("//") => {
                    while let Some(ch) = self.peek() {
                        self.advance();
                        if ch == '\n' {
                            break;
                        }
                    }
                }
                Some('/') if self.starts_with("/*") => {
                    self.advance_by(2);
                    while self.offset < self.bytes.len() {
                        if self.starts_with("*/") {
                            self.advance_by(2);
                            break;
                        }
                        self.advance();
                    }
                }
                Some('\u{feff}') => {
                    self.advance();
                }
                _ => break,
            }
        }
    }

    fn previous_allows_regex(&self) -> bool {
        let Some(previous) = self.tokens.last() else {
            return true;
        };
        match previous.kind {
            TokenKind::Identifier
            | TokenKind::Number
            | TokenKind::String
            | TokenKind::Template
            | TokenKind::Regex
            | TokenKind::PrivateName => false,
            TokenKind::Keyword => matches!(
                previous.text.as_str(),
                "return"
                    | "typeof"
                    | "instanceof"
                    | "in"
                    | "of"
                    | "new"
                    | "delete"
                    | "void"
                    | "throw"
                    | "case"
                    | "do"
                    | "else"
                    | "yield"
                    | "await"
                    | "extends"
            ),
            TokenKind::Punct => !matches!(previous.text.as_str(), ")" | "]" | "}" | "++" | "--"),
        }
    }

    fn lex_string(&mut self, quote: char) {
        let start = self.offset;
        let line = self.line;
        let column = self.column;
        self.advance();
        while let Some(ch) = self.peek() {
            if ch == '\\' {
                self.advance();
                self.advance();
                continue;
            }
            self.advance();
            if ch == quote || ch == '\n' {
                break;
            }
        }
        self.push(TokenKind::String, start, line, column);
    }

    fn lex_template(&mut self) {
        let start = self.offset;
        let line = self.line;
        let column = self.column;
        self.advance();
        let mut depth = 0usize;
        while let Some(ch) = self.peek() {
            match ch {
                '\\' => {
                    self.advance();
                    self.advance();
                }
                '`' if depth == 0 => {
                    self.advance();
                    break;
                }
                '$' if self.peek_at(1) == Some('{') => {
                    self.advance_by(2);
                    depth += 1;
                }
                '}' if depth > 0 => {
                    self.advance();
                    depth -= 1;
                }
                _ => {
                    self.advance();
                }
            }
        }
        self.push(TokenKind::Template, start, line, column);
    }

    fn lex_regex(&mut self) {
        let start = self.offset;
        let line = self.line;
        let column = self.column;
        self.advance();
        let mut in_class = false;
        while let Some(ch) = self.peek() {
            match ch {
                '\\' => {
                    self.advance();
                    self.advance();
                }
                '[' => {
                    in_class = true;
                    self.advance();
                }
                ']' => {
                    in_class = false;
                    self.advance();
                }
                '/' if !in_class => {
                    self.advance();
                    // Flags.
                    while let Some(flag) = self.peek() {
                        if flag.is_ascii_alphabetic() {
                            self.advance();
                        } else {
                            break;
                        }
                    }
                    break;
                }
                '\n' => break,
                _ => {
                    self.advance();
                }
            }
        }
        self.push(TokenKind::Regex, start, line, column);
    }

    fn lex_number(&mut self) {
        let start = self.offset;
        let line = self.line;
        let column = self.column;
        let mut seen_dot = false;
        let mut seen_exponent = false;
        if self.starts_with("0x") || self.starts_with("0X") {
            self.advance_by(2);
            while let Some(ch) = self.peek() {
                if ch.is_ascii_hexdigit() || ch == '_' {
                    self.advance();
                } else {
                    break;
                }
            }
        } else if self.starts_with("0b") || self.starts_with("0B") {
            self.advance_by(2);
            while let Some(ch) = self.peek() {
                if matches!(ch, '0' | '1' | '_') {
                    self.advance();
                } else {
                    break;
                }
            }
        } else if self.starts_with("0o") || self.starts_with("0O") {
            self.advance_by(2);
            while let Some(ch) = self.peek() {
                if matches!(ch, '0'..='7' | '_') {
                    self.advance();
                } else {
                    break;
                }
            }
        } else {
            while let Some(ch) = self.peek() {
                if ch.is_ascii_digit() || ch == '_' {
                    self.advance();
                } else if ch == '.' && !seen_dot && !seen_exponent {
                    // A member access after an integer (`1.toString`) is not a
                    // decimal point. Require a digit or another dot after it.
                    let next = self.peek_at(1);
                    if next.is_some_and(|value| value.is_ascii_digit()) {
                        seen_dot = true;
                        self.advance();
                    } else {
                        break;
                    }
                } else if (ch == 'e' || ch == 'E') && !seen_exponent {
                    let next = self.peek_at(1);
                    let sign = self.peek_at(2);
                    if next.is_some_and(|value| value.is_ascii_digit())
                        || (matches!(next, Some('+' | '-'))
                            && sign.is_some_and(|value| value.is_ascii_digit()))
                    {
                        seen_exponent = true;
                        self.advance();
                        if matches!(self.peek(), Some('+' | '-')) {
                            self.advance();
                        }
                    } else {
                        break;
                    }
                } else if ch == 'n' {
                    self.advance();
                    break;
                } else {
                    break;
                }
            }
        }
        self.push(TokenKind::Number, start, line, column);
    }

    fn lex_identifier(&mut self) {
        let start = self.offset;
        let line = self.line;
        let column = self.column;
        let private = self.peek() == Some('#');
        if private {
            self.advance();
        }
        while let Some(ch) = self.peek() {
            if is_identifier_part(ch) {
                self.advance();
            } else {
                break;
            }
        }
        if private {
            self.push(TokenKind::PrivateName, start, line, column);
            return;
        }
        let text = &self.source[start..self.offset];
        let kind = if keyword(text) {
            TokenKind::Keyword
        } else {
            TokenKind::Identifier
        };
        self.push(kind, start, line, column);
    }

    fn lex_punct(&mut self) {
        const OPERATORS: &[&str] = &[
            ">>>=", "===", "!==", "**=", "<<=", ">>=", ">>>", "...", "&&=", "||=", "??=", "=>",
            "==", "!=", "<=", ">=", "++", "--", "&&", "||", "??", "?.", "**", "+=", "-=", "*=",
            "/=", "%=", "&=", "|=", "^=", "<<", ">>", "??", "::", "?.",
        ];
        let start = self.offset;
        let line = self.line;
        let column = self.column;
        let mut matched = false;
        for operator in OPERATORS {
            if self.starts_with(operator) {
                // `?.` followed by a digit is a conditional + decimal.
                if *operator == "?." && self.peek_at(2).is_some_and(|ch| ch.is_ascii_digit()) {
                    continue;
                }
                self.advance_by(operator.chars().count());
                matched = true;
                break;
            }
        }
        if !matched {
            self.advance();
        }
        self.push(TokenKind::Punct, start, line, column);
    }

    fn run(mut self) -> Vec<Token> {
        while self.offset < self.bytes.len() {
            self.skip_trivia();
            let Some(ch) = self.peek() else {
                break;
            };
            match ch {
                '\'' | '"' => self.lex_string(ch),
                '`' => self.lex_template(),
                '/' if self.starts_with("//") || self.starts_with("/*") => {
                    // Trivia was already skipped; a leftover comment means the
                    // skip loop ended at EOF.
                    self.advance();
                }
                '/' if self.previous_allows_regex() => self.lex_regex(),
                '0'..='9' => self.lex_number(),
                '.' if self.peek_at(1).is_some_and(|value| value.is_ascii_digit()) => {
                    self.lex_number();
                }
                '#' => self.lex_identifier(),
                _ if is_identifier_start(ch) => self.lex_identifier(),
                _ => self.lex_punct(),
            }
        }
        self.tokens
    }
}

/// Tokenize JavaScript or TypeScript source.
#[must_use]
pub fn lex(source: &str) -> Vec<Token> {
    Lexer::new(source).run()
}
