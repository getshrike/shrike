//! Framework single-file component script extraction.
//!
//! Vue, Svelte, and Astro keep their JavaScript or TypeScript in `<script>`
//! blocks; Astro also keeps component code in a leading `---` frontmatter
//! block. The template is not JavaScript, so every byte outside those blocks
//! is blanked in place. Parsing the masked file keeps each AST span at its
//! real byte offset in the component, so graph symbols and diagnostics point
//! at the source the user wrote.

use oxc_span::SourceType;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Language {
    JavaScript,
    Jsx,
    TypeScript,
    Tsx,
}

impl Language {
    fn parse(self) -> SourceType {
        match self {
            Self::JavaScript => SourceType::mjs(),
            Self::Jsx => SourceType::mjs().with_jsx(true),
            Self::TypeScript => SourceType::ts(),
            Self::Tsx => SourceType::tsx(),
        }
    }

    fn from_attribute(value: &str) -> Option<Self> {
        match value.to_ascii_lowercase().as_str() {
            "js" | "javascript" | "mjs" | "cjs" => Some(Self::JavaScript),
            "jsx" => Some(Self::Jsx),
            "ts" | "typescript" | "mts" | "cts" => Some(Self::TypeScript),
            "tsx" => Some(Self::Tsx),
            _ => None,
        }
    }

    /// Blocks share one parse tree, so the language must accept every block.
    /// TypeScript parses JavaScript, and TSX parses TSX and TS both.
    fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Self::Tsx, _) | (_, Self::Tsx) => Self::Tsx,
            (Self::TypeScript, Self::Jsx) | (Self::Jsx, Self::TypeScript) => Self::Tsx,
            (Self::TypeScript, _) | (_, Self::TypeScript) => Self::TypeScript,
            (Self::Jsx, _) | (_, Self::Jsx) => Self::Jsx,
            (Self::JavaScript, Self::JavaScript) => Self::JavaScript,
        }
    }
}

pub(super) struct Extracted {
    pub(super) source: String,
    pub(super) source_type: SourceType,
}

/// Blank every byte outside the component's script blocks.
///
/// `astro` enables the leading `---` frontmatter block, which is the Astro
/// component script. Returns `None` when the component has no script block
/// this parser can handle, which keeps a template-only component on the
/// skipped path.
pub(super) fn extract(source: &str, astro: bool) -> Option<Extracted> {
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    let mut language: Option<Language> = None;
    let frontmatter = astro.then(|| frontmatter_range(source)).flatten();
    if let Some((start, end)) = frontmatter {
        ranges.push((start, end));
        language = Some(Language::TypeScript);
    }

    let mut cursor = frontmatter.map_or(0, |(_, end)| end);
    while let Some(open) = find_ignore_ascii_case(source, "<script", cursor) {
        let name_end = open + "<script".len();
        if source
            .as_bytes()
            .get(name_end)
            .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'-' || *byte == b':')
        {
            cursor = name_end;
            continue;
        }
        let Some(tag_end) = tag_end(source, name_end) else {
            break;
        };
        let attributes = &source[name_end..tag_end];
        let block_language = match attribute(attributes, "lang") {
            None => Some(Language::JavaScript),
            Some(value) => Language::from_attribute(value),
        };
        let Some(close) = find_ignore_ascii_case(source, "</script", tag_end) else {
            break;
        };
        let after_name = close + "</script".len();
        let terminated = source
            .as_bytes()
            .get(after_name)
            .is_some_and(|byte| *byte == b'>' || byte.is_ascii_whitespace());
        if !terminated {
            cursor = after_name;
            continue;
        }
        let Some(close_end) = source[after_name..]
            .find('>')
            .map(|index| after_name + index + 1)
        else {
            break;
        };
        if let Some(block_language) = block_language {
            ranges.push((tag_end + 1, close));
            language = Some(match language {
                Some(current) => current.merge(block_language),
                None => block_language,
            });
        }
        cursor = close_end;
    }

    let language = language?;
    Some(Extracted {
        source: mask(source, &ranges),
        source_type: language.parse(),
    })
}

/// Content range between the leading `---` fences. The fence lines themselves
/// are not part of the script.
fn frontmatter_range(source: &str) -> Option<(usize, usize)> {
    let bom = source
        .strip_prefix('\u{feff}')
        .map_or(0, |rest| source.len() - rest.len());
    let body = &source[bom..];
    let mut lines = body.split_inclusive('\n');
    let first = lines.next()?;
    if first.trim_end_matches(['\r', '\n']).trim_end() != "---" {
        return None;
    }
    let start = bom + first.len();
    let mut cursor = start;
    for line in lines {
        if line.trim_end_matches(['\r', '\n']).trim_end() == "---" {
            return Some((start, cursor));
        }
        cursor += line.len();
    }
    None
}

/// Keep the script bytes and replace every other byte with a space, except
/// line terminators. Byte offsets, line numbers, and UTF-8 stay valid.
fn mask(source: &str, ranges: &[(usize, usize)]) -> String {
    let mut bytes = source.as_bytes().to_vec();
    let mut cursor = 0;
    let mut separators = Vec::new();
    for &(start, end) in ranges {
        let start = start.min(bytes.len());
        let end = end.min(bytes.len()).max(start);
        blank(&mut bytes[cursor..start]);
        separators.push(end);
        cursor = end;
    }
    blank(&mut bytes[cursor..]);
    // Start each block on a fresh line without moving later bytes. A component
    // can put two `<script>` blocks on one line, and a line comment at the end
    // of the first block must not swallow the second.
    for index in separators {
        if let Some(byte) = bytes.get_mut(index) {
            if *byte != b'\r' && *byte != b'\n' {
                *byte = b'\n';
            }
        }
    }
    String::from_utf8(bytes).expect("blanking bytes preserves UTF-8")
}

fn blank(bytes: &mut [u8]) {
    for byte in bytes {
        if *byte != b'\r' && *byte != b'\n' {
            *byte = b' ';
        }
    }
}

fn find_ignore_ascii_case(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    let haystack = haystack.as_bytes();
    let needle = needle.as_bytes();
    if needle.is_empty() {
        return Some(from.min(haystack.len()));
    }
    let mut index = from;
    while index + needle.len() <= haystack.len() {
        if haystack[index..index + needle.len()].eq_ignore_ascii_case(needle) {
            return Some(index);
        }
        index += 1;
    }
    None
}

/// Byte offset of the `>` that ends a tag, ignoring `>` inside attribute
/// values.
fn tag_end(source: &str, from: usize) -> Option<usize> {
    let bytes = source.as_bytes();
    let mut quote = None;
    let mut index = from;
    while index < bytes.len() {
        let byte = bytes[index];
        match quote {
            Some(active) if byte == active => quote = None,
            Some(_) => {}
            None => match byte {
                b'\'' | b'"' => quote = Some(byte),
                b'>' => return Some(index),
                _ => {}
            },
        }
        index += 1;
    }
    None
}

/// Value of a boolean or `name="value"` attribute. The tag name has already
/// been removed from `attributes`.
fn attribute<'a>(attributes: &'a str, name: &str) -> Option<&'a str> {
    let bytes = attributes.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        while index < bytes.len() && (bytes[index].is_ascii_whitespace() || bytes[index] == b'/') {
            index += 1;
        }
        if index >= bytes.len() {
            break;
        }
        let name_start = index;
        while index < bytes.len()
            && !bytes[index].is_ascii_whitespace()
            && !matches!(bytes[index], b'=' | b'>' | b'/')
        {
            index += 1;
        }
        let attribute_name = &attributes[name_start..index];
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        let mut value = None;
        if index < bytes.len() && bytes[index] == b'=' {
            index += 1;
            while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                index += 1;
            }
            if index < bytes.len() && matches!(bytes[index], b'"' | b'\'') {
                let quote = bytes[index];
                index += 1;
                let value_start = index;
                while index < bytes.len() && bytes[index] != quote {
                    index += 1;
                }
                value = Some(&attributes[value_start..index]);
                if index < bytes.len() {
                    index += 1;
                }
            } else {
                let value_start = index;
                while index < bytes.len()
                    && !bytes[index].is_ascii_whitespace()
                    && !matches!(bytes[index], b'>' | b'/')
                {
                    index += 1;
                }
                value = Some(&attributes[value_start..index]);
            }
        }
        if attribute_name.eq_ignore_ascii_case(name) {
            return value.or(Some(""));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_vue_script_setup_and_keeps_offsets() {
        let source = "<template><div /></template>\n<script setup lang=\"ts\">\nconst answer: number = 42;\n</script>\n";
        let extracted = extract(source, false).expect("script block");
        assert_eq!(extracted.source.len(), source.len());
        assert!(
            extracted.source[.."<script".len()].trim().is_empty(),
            "the template must be blanked"
        );
        let start = source.find("const answer").expect("script body");
        assert_eq!(
            &extracted.source[start..start + "const answer".len()],
            "const answer"
        );
        assert!(extracted.source_type.is_typescript());
    }

    #[test]
    fn astro_frontmatter_is_the_component_script() {
        let source = "---\nimport { Card } from './Card.astro';\n---\n<Card />\n";
        let extracted = extract(source, true).expect("frontmatter");
        let start = source.find("import").expect("import");
        assert_eq!(&extracted.source[start..start + "import".len()], "import");
        assert!(extracted.source_type.is_typescript());
        assert!(!extracted.source.contains("<Card"), "template is blanked");
    }

    #[test]
    fn unhandled_language_and_template_only_components_are_skipped() {
        assert!(extract("<template><div /></template>", false).is_none());
        assert!(extract("<script lang=\"coffee\">x = 1</script>", false).is_none());
    }

    #[test]
    fn two_blocks_on_one_line_stay_separate_statements() {
        let source = "<script>const a = 1</script><script>const b = 2</script>";
        let extracted = extract(source, false).expect("two scripts");
        let start = source.find("const a").expect("first");
        let second = source.find("const b").expect("second");
        assert_eq!(&extracted.source[start..start + 7], "const a");
        assert_eq!(&extracted.source[second..second + 7], "const b");
        assert_eq!(
            extracted.source.as_bytes()[source.find("</script>").expect("close")],
            b'\n'
        );
    }
}
