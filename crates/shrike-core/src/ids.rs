//! Stable string identifiers.
//!
//! Identifiers are never serialized as numbers; the wire format uses stable
//! string keys (for example `src/lib/format.ts#formatInvoice`).

/// Stable key for a symbol: `relative/path.ts#name`.
#[must_use]
pub fn symbol_key(file: &str, name: &str) -> String {
    format!("{file}#{name}")
}

/// Stable key for a module node: `relative/path.ts#__module__`.
pub const MODULE_SYMBOL_NAME: &str = "__module__";

#[must_use]
pub fn module_symbol_key(file: &str) -> String {
    symbol_key(file, MODULE_SYMBOL_NAME)
}

/// File portion of a symbol key. Keys without `#` are already file paths.
#[must_use]
pub fn file_of_symbol_key(key: &str) -> &str {
    key.split_once('#').map_or(key, |(file, _)| file)
}

/// Whether a path is a TypeScript declaration file (`.d.ts`, `.d.mts`,
/// `.d.cts`).
#[must_use]
pub fn is_declaration_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".d.ts") || lower.ends_with(".d.mts") || lower.ends_with(".d.cts")
}

/// Whether a path is a framework single-file component (`.vue`, `.svelte`,
/// `.astro`).
#[must_use]
pub fn is_component_file(path: &str) -> bool {
    let Some((_, extension)) = path.rsplit_once('.') else {
        return false;
    };
    matches!(
        extension.to_ascii_lowercase().as_str(),
        "vue" | "svelte" | "astro"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symbol_and_module_keys_are_stable() {
        assert_eq!(symbol_key("src/a.ts", "foo"), "src/a.ts#foo");
        assert_eq!(module_symbol_key("src/a.ts"), "src/a.ts#__module__");
    }

    #[test]
    fn symbol_keys_recover_the_file_when_components_avoid_the_separator() {
        let files = [
            "src/a.ts",
            "src/A.ts",
            "src/café.ts",
            "src/with space.ts",
            ".hidden/x.ts",
            "src/a.b.c",
            "src/emoji-🙂.ts",
        ];
        let names = ["foo", "$value", "_private", "café", "default", "__module__"];
        let mut checked = 0;
        for file in files {
            for name in names {
                assert!(!file.contains('#') && !name.contains('#'));
                let key = symbol_key(file, name);
                assert_eq!(file_of_symbol_key(&key), file, "{key}");
                assert_eq!(key.matches('#').count(), 1, "{key}");
                checked += 1;
            }
        }
        assert_eq!(checked, files.len() * names.len());
    }

    #[test]
    fn declaration_and_component_paths_cover_modern_spellings() {
        assert!(is_declaration_file("src/types.d.ts"));
        assert!(is_declaration_file("src/types.d.mts"));
        assert!(is_declaration_file("src/types.d.cts"));
        assert!(!is_declaration_file("src/types.ts"));
        assert!(is_component_file("src/App.vue"));
        assert!(is_component_file("src/Page.Svelte"));
        assert!(is_component_file("src/Card.astro"));
        assert!(!is_component_file("src/Card.tsx"));
    }
}
