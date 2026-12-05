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

#[inline]
fn is_identifier_start(ch: char) -> bool {
    ch == '_' || ch == '$' || ch.is_alphabetic() || (!ch.is_ascii() && !ch.is_whitespace())
}

#[inline]
fn is_identifier_part(ch: char) -> bool {
    is_identifier_start(ch) || ch.is_ascii_digit() || ch == '\u{200c}' || ch == '\u{200d}'
}

#[inline]
fn is_ascii_ident_part(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$'
}

#[inline]
fn count_utf8_chars(bytes: &[u8]) -> u32 {
    bytes.iter().filter(|&&b| (b & 0xc0) != 0x80).count() as u32
}

#[inline]
fn keyword(text: &str) -> bool {
    matches!(
        text,
        "as" | "async"
            | "await"
            | "break"
            | "case"
            | "catch"
            | "class"
            | "const"
            | "continue"
            | "debugger"
            | "default"
            | "delete"
            | "do"
            | "else"
            | "enum"
            | "export"
            | "extends"
            | "false"
            | "finally"
            | "for"
            | "from"
            | "function"
            | "get"
            | "if"
            | "implements"
            | "import"
            | "in"
            | "instanceof"
            | "interface"
            | "let"
            | "new"
            | "null"
            | "of"
            | "package"
            | "private"
            | "protected"
            | "public"
            | "return"
            | "set"
            | "static"
            | "super"
            | "switch"
            | "this"
            | "throw"
            | "true"
            | "try"
            | "type"
            | "typeof"
            | "undefined"
            | "var"
            | "void"
            | "while"
            | "with"
            | "yield"
            | "satisfies"
            | "keyof"
            | "infer"
            | "readonly"
            | "declare"
            | "namespace"
            | "module"
            | "abstract"
            | "override"
            | "accessor"
            | "using"
    )
}

pub(crate) trait TokenSink<'a> {
    fn push(&mut self, source: &'a str, kind: TokenKind, start: usize, end: usize, span: Span);
    fn last_kind_and_text<'b>(&'b self, source: &'b str) -> Option<(TokenKind, &'b str)>;
}

impl<'a> TokenSink<'a> for Vec<Token> {
    #[inline]
    fn push(&mut self, source: &'a str, kind: TokenKind, start: usize, end: usize, span: Span) {
        self.push(Token {
            kind,
            text: source[start..end].to_string(),
            span,
        });
    }

    #[inline]
    fn last_kind_and_text<'b>(&'b self, _source: &'b str) -> Option<(TokenKind, &'b str)> {
        self.last().map(|tok| (tok.kind, tok.text.as_str()))
    }
}

pub(crate) struct CompactSink<'a> {
    pub spans: Vec<Span>,
    pub slices: Vec<&'a str>,
    strict: bool,
    last: Option<(TokenKind, usize, usize)>,
}

impl<'a> CompactSink<'a> {
    pub(crate) fn new(source_len: usize, strict: bool) -> Self {
        let cap = (source_len / 4).max(16);
        Self {
            spans: Vec::with_capacity(cap),
            slices: Vec::with_capacity(cap),
            strict,
            last: None,
        }
    }
}

impl<'a> TokenSink<'a> for CompactSink<'a> {
    #[inline]
    fn push(&mut self, source: &'a str, kind: TokenKind, start: usize, end: usize, span: Span) {
        self.last = Some((kind, start, end));
        self.spans.push(span);
        let slice = if self.strict {
            &source[start..end]
        } else {
            match kind {
                TokenKind::Identifier | TokenKind::PrivateName => "$ID",
                TokenKind::Number => "$NUM",
                TokenKind::String => "$STR",
                TokenKind::Template => "$TMPL",
                TokenKind::Regex => "$REGEX",
                TokenKind::Keyword | TokenKind::Punct => &source[start..end],
            }
        };
        self.slices.push(slice);
    }

    #[inline]
    fn last_kind_and_text<'b>(&'b self, source: &'b str) -> Option<(TokenKind, &'b str)> {
        self.last
            .map(|(kind, start, end)| (kind, &source[start..end]))
    }
}

struct Lexer<'a, S: TokenSink<'a>> {
    source: &'a str,
    bytes: &'a [u8],
    offset: usize,
    line: u32,
    column: u32,
    sink: S,
}

impl<'a, S: TokenSink<'a>> Lexer<'a, S> {
    fn new(source: &'a str, sink: S) -> Self {
        Self {
            source,
            bytes: source.as_bytes(),
            offset: 0,
            line: 1,
            column: 1,
            sink,
        }
    }

    #[inline]
    fn peek_byte(&self) -> Option<u8> {
        self.bytes.get(self.offset).copied()
    }

    #[inline]
    fn peek_byte_at(&self, ahead: usize) -> Option<u8> {
        self.bytes.get(self.offset + ahead).copied()
    }

    #[inline]
    fn peek_char(&self) -> Option<char> {
        let byte = self.peek_byte()?;
        if byte < 0x80 {
            Some(byte as char)
        } else {
            self.source[self.offset..].chars().next()
        }
    }

    #[inline]
    fn starts_with_bytes(&self, prefix: &[u8]) -> bool {
        self.bytes[self.offset..].starts_with(prefix)
    }

    #[inline]
    fn advance(&mut self) -> Option<char> {
        let byte = self.peek_byte()?;
        if byte < 0x80 {
            self.offset += 1;
            if byte == b'\n' {
                self.line += 1;
                self.column = 1;
            } else {
                self.column += 1;
            }
            Some(byte as char)
        } else {
            let ch = self.source[self.offset..].chars().next()?;
            self.offset += ch.len_utf8();
            if ch == '\n' {
                self.line += 1;
                self.column = 1;
            } else {
                self.column += 1;
            }
            Some(ch)
        }
    }

    #[inline]
    fn advance_ascii_bytes(&mut self, count: usize) {
        self.offset += count;
        self.column += count as u32;
    }

    #[inline]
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

    #[inline]
    fn push(&mut self, kind: TokenKind, start: usize, line: u32, column: u32) {
        let span = self.span_from(start, line, column);
        self.sink.push(self.source, kind, start, self.offset, span);
    }

    fn skip_trivia(&mut self) {
        while self.offset < self.bytes.len() {
            let byte = self.bytes[self.offset];
            if byte < 0x80 {
                if byte == b' ' || byte == b'\t' || byte == b'\r' || byte == 0x0b || byte == 0x0c {
                    self.offset += 1;
                    self.column += 1;
                } else if byte == b'\n' {
                    self.offset += 1;
                    self.line += 1;
                    self.column = 1;
                } else if byte == b'/' {
                    match self.peek_byte_at(1) {
                        Some(b'/') => {
                            let rest = &self.bytes[self.offset + 2..];
                            if let Some(pos) = rest.iter().position(|&b| b == b'\n') {
                                self.offset += 2 + pos + 1;
                                self.line += 1;
                                self.column = 1;
                            } else {
                                self.column += count_utf8_chars(&self.bytes[self.offset..]);
                                self.offset = self.bytes.len();
                            }
                        }
                        Some(b'*') => {
                            let content_start = self.offset;
                            self.offset += 2;
                            let mut last_nl: Option<usize> = None;
                            while self.offset < self.bytes.len() {
                                let cur = self.bytes[self.offset];
                                if cur == b'*' && self.peek_byte_at(1) == Some(b'/') {
                                    self.offset += 2;
                                    break;
                                }
                                if cur == b'\n' {
                                    self.line += 1;
                                    last_nl = Some(self.offset);
                                }
                                self.offset += 1;
                            }
                            if let Some(nl) = last_nl {
                                self.column =
                                    1 + count_utf8_chars(&self.bytes[nl + 1..self.offset]);
                            } else {
                                self.column +=
                                    count_utf8_chars(&self.bytes[content_start..self.offset]);
                            }
                        }
                        _ => break,
                    }
                } else {
                    break;
                }
            } else {
                let Some(ch) = self.source[self.offset..].chars().next() else {
                    break;
                };
                if ch.is_whitespace() || ch == '\u{feff}' {
                    self.offset += ch.len_utf8();
                    if ch == '\n' {
                        self.line += 1;
                        self.column = 1;
                    } else {
                        self.column += 1;
                    }
                } else {
                    break;
                }
            }
        }
    }

    fn previous_allows_regex(&self) -> bool {
        let Some((kind, text)) = self.sink.last_kind_and_text(self.source) else {
            return true;
        };
        match kind {
            TokenKind::Identifier
            | TokenKind::Number
            | TokenKind::String
            | TokenKind::Template
            | TokenKind::Regex
            | TokenKind::PrivateName => false,
            TokenKind::Keyword => matches!(
                text,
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
            TokenKind::Punct => !matches!(text, ")" | "]" | "}" | "++" | "--"),
        }
    }

    fn lex_string(&mut self, quote: u8) {
        let start = self.offset;
        let line = self.line;
        let column = self.column;
        self.advance_ascii_bytes(1);
        while let Some(byte) = self.peek_byte() {
            if byte < 0x80 {
                self.offset += 1;
                if byte == b'\n' {
                    self.line += 1;
                    self.column = 1;
                    break;
                }
                self.column += 1;
                if byte == quote {
                    break;
                }
                if byte == b'\\' {
                    self.advance();
                }
            } else {
                let _ = self.advance();
            }
        }
        self.push(TokenKind::String, start, line, column);
    }

    fn lex_template(&mut self) {
        let start = self.offset;
        let line = self.line;
        let column = self.column;
        self.advance_ascii_bytes(1);
        let mut depth = 0usize;
        while let Some(byte) = self.peek_byte() {
            if byte < 0x80 {
                match byte {
                    b'\\' => {
                        self.advance_ascii_bytes(1);
                        self.advance();
                    }
                    b'`' if depth == 0 => {
                        self.advance_ascii_bytes(1);
                        break;
                    }
                    b'$' if self.peek_byte_at(1) == Some(b'{') => {
                        self.advance_ascii_bytes(2);
                        depth += 1;
                    }
                    b'}' if depth > 0 => {
                        self.advance_ascii_bytes(1);
                        depth -= 1;
                    }
                    b'\n' => {
                        self.offset += 1;
                        self.line += 1;
                        self.column = 1;
                    }
                    _ => {
                        self.advance_ascii_bytes(1);
                    }
                }
            } else {
                let _ = self.advance();
            }
        }
        self.push(TokenKind::Template, start, line, column);
    }

    fn lex_regex(&mut self) {
        let start = self.offset;
        let line = self.line;
        let column = self.column;
        self.advance_ascii_bytes(1);
        let mut in_class = false;
        while let Some(byte) = self.peek_byte() {
            if byte < 0x80 {
                match byte {
                    b'\\' => {
                        self.advance_ascii_bytes(1);
                        self.advance();
                    }
                    b'[' => {
                        in_class = true;
                        self.advance_ascii_bytes(1);
                    }
                    b']' => {
                        in_class = false;
                        self.advance_ascii_bytes(1);
                    }
                    b'/' if !in_class => {
                        self.advance_ascii_bytes(1);
                        while let Some(flag) = self.peek_byte() {
                            if flag.is_ascii_alphabetic() {
                                self.advance_ascii_bytes(1);
                            } else {
                                break;
                            }
                        }
                        break;
                    }
                    b'\n' => break,
                    _ => {
                        self.advance_ascii_bytes(1);
                    }
                }
            } else {
                let _ = self.advance();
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
        if self.starts_with_bytes(b"0x") || self.starts_with_bytes(b"0X") {
            self.advance_ascii_bytes(2);
            while let Some(byte) = self.peek_byte() {
                if byte.is_ascii_hexdigit() || byte == b'_' {
                    self.advance_ascii_bytes(1);
                } else {
                    break;
                }
            }
        } else if self.starts_with_bytes(b"0b") || self.starts_with_bytes(b"0B") {
            self.advance_ascii_bytes(2);
            while let Some(byte) = self.peek_byte() {
                if matches!(byte, b'0' | b'1' | b'_') {
                    self.advance_ascii_bytes(1);
                } else {
                    break;
                }
            }
        } else if self.starts_with_bytes(b"0o") || self.starts_with_bytes(b"0O") {
            self.advance_ascii_bytes(2);
            while let Some(byte) = self.peek_byte() {
                if matches!(byte, b'0'..=b'7' | b'_') {
                    self.advance_ascii_bytes(1);
                } else {
                    break;
                }
            }
        } else {
            while let Some(byte) = self.peek_byte() {
                if byte.is_ascii_digit() || byte == b'_' {
                    self.advance_ascii_bytes(1);
                } else if byte == b'.' && !seen_dot && !seen_exponent {
                    // A member access after an integer (`1.toString`) is not a
                    // decimal point. Require a digit after it.
                    if self.peek_byte_at(1).is_some_and(|v| v.is_ascii_digit()) {
                        seen_dot = true;
                        self.advance_ascii_bytes(1);
                    } else {
                        break;
                    }
                } else if (byte == b'e' || byte == b'E') && !seen_exponent {
                    let next = self.peek_byte_at(1);
                    let sign = self.peek_byte_at(2);
                    if next.is_some_and(|v| v.is_ascii_digit())
                        || (matches!(next, Some(b'+' | b'-'))
                            && sign.is_some_and(|v| v.is_ascii_digit()))
                    {
                        seen_exponent = true;
                        self.advance_ascii_bytes(1);
                        if matches!(self.peek_byte(), Some(b'+' | b'-')) {
                            self.advance_ascii_bytes(1);
                        }
                    } else {
                        break;
                    }
                } else if byte == b'n' {
                    self.advance_ascii_bytes(1);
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
        let private = self.peek_byte() == Some(b'#');
        if private {
            self.advance_ascii_bytes(1);
        }
        while let Some(byte) = self.peek_byte() {
            if byte < 0x80 {
                if is_ascii_ident_part(byte) {
                    self.offset += 1;
                    self.column += 1;
                } else {
                    break;
                }
            } else {
                let Some(ch) = self.source[self.offset..].chars().next() else {
                    break;
                };
                if is_identifier_part(ch) {
                    self.offset += ch.len_utf8();
                    self.column += 1;
                } else {
                    break;
                }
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
        let start = self.offset;
        let line = self.line;
        let column = self.column;
        let rest = &self.bytes[self.offset..];
        let matched_len = match rest[0] {
            b'>' => {
                if rest.starts_with(b">>>=") {
                    4
                } else if rest.starts_with(b">>>") || rest.starts_with(b">>=") {
                    3
                } else if rest.starts_with(b">=") || rest.starts_with(b">>") {
                    2
                } else {
                    0
                }
            }
            b'=' => {
                if rest.starts_with(b"===") {
                    3
                } else if rest.starts_with(b"=>") || rest.starts_with(b"==") {
                    2
                } else {
                    0
                }
            }
            b'!' => {
                if rest.starts_with(b"!==") {
                    3
                } else if rest.starts_with(b"!=") {
                    2
                } else {
                    0
                }
            }
            b'*' => {
                if rest.starts_with(b"**=") {
                    3
                } else if rest.starts_with(b"**") || rest.starts_with(b"*=") {
                    2
                } else {
                    0
                }
            }
            b'<' => {
                if rest.starts_with(b"<<=") {
                    3
                } else if rest.starts_with(b"<=") || rest.starts_with(b"<<") {
                    2
                } else {
                    0
                }
            }
            b'.' => {
                if rest.starts_with(b"...") {
                    3
                } else {
                    0
                }
            }
            b'&' => {
                if rest.starts_with(b"&&=") {
                    3
                } else if rest.starts_with(b"&&") || rest.starts_with(b"&=") {
                    2
                } else {
                    0
                }
            }
            b'|' => {
                if rest.starts_with(b"||=") {
                    3
                } else if rest.starts_with(b"||") || rest.starts_with(b"|=") {
                    2
                } else {
                    0
                }
            }
            b'?' => {
                if rest.starts_with(b"??=") {
                    3
                } else if rest.starts_with(b"??")
                    || (rest.starts_with(b"?.")
                        && !self.peek_byte_at(2).is_some_and(|v| v.is_ascii_digit()))
                {
                    2
                } else {
                    0
                }
            }
            b'+' => {
                if rest.starts_with(b"++") || rest.starts_with(b"+=") {
                    2
                } else {
                    0
                }
            }
            b'-' => {
                if rest.starts_with(b"--") || rest.starts_with(b"-=") {
                    2
                } else {
                    0
                }
            }
            b'/' if rest.starts_with(b"/=") => 2,
            b'%' if rest.starts_with(b"%=") => 2,
            b'^' if rest.starts_with(b"^=") => 2,
            b':' if rest.starts_with(b"::") => 2,
            _ => 0,
        };
        if matched_len > 0 {
            self.advance_ascii_bytes(matched_len);
        } else {
            self.advance();
        }
        self.push(TokenKind::Punct, start, line, column);
    }

    fn run(mut self) -> S {
        while self.offset < self.bytes.len() {
            self.skip_trivia();
            let Some(byte) = self.peek_byte() else {
                break;
            };
            if byte < 0x80 {
                match byte {
                    b'\'' | b'"' => self.lex_string(byte),
                    b'`' => self.lex_template(),
                    b'/' if self.starts_with_bytes(b"//") || self.starts_with_bytes(b"/*") => {
                        // Trivia was already skipped; a leftover comment means the
                        // skip loop ended at EOF.
                        self.advance_ascii_bytes(1);
                    }
                    b'/' if self.previous_allows_regex() => self.lex_regex(),
                    b'0'..=b'9' => self.lex_number(),
                    b'.' if self.peek_byte_at(1).is_some_and(|v| v.is_ascii_digit()) => {
                        self.lex_number();
                    }
                    b'#' | b'a'..=b'z' | b'A'..=b'Z' | b'_' | b'$' => self.lex_identifier(),
                    _ => self.lex_punct(),
                }
            } else {
                let Some(ch) = self.peek_char() else {
                    break;
                };
                if is_identifier_start(ch) {
                    self.lex_identifier();
                } else {
                    self.lex_punct();
                }
            }
        }
        self.sink
    }
}

/// Tokenize JavaScript or TypeScript source.
#[must_use]
pub fn lex(source: &str) -> Vec<Token> {
    Lexer::new(source, Vec::new()).run()
}

pub(crate) fn lex_compact(source: &str, strict: bool) -> (Vec<Span>, Vec<&str>) {
    let sink = Lexer::new(source, CompactSink::new(source.len(), strict)).run();
    (sink.spans, sink.slices)
}
