//! Nuxt auto-imports.
//!
//! Nuxt registers components, composables, and utilities by directory and
//! injects their imports at build time, so the source that uses
//! `<AccountAvatar>` or `useAccount()` has no import edge. Templates are not
//! parsed either, so a use is recognized by its name appearing in the text of
//! another file of a Nuxt package. That can keep a name that only a comment
//! mentions; it never drops one that a template uses.

use std::collections::{BTreeMap, BTreeSet};

use shrike_core::module_symbol_key;

use super::Builder;
use super::frameworks::in_directory;

/// Directories Nuxt or its common modules scan. Nested directories count:
/// `imports.dirs` and component `pathPrefix` layouts add them.
const SCANNED: &[&str] = &[
    "components/",
    "composables/",
    "utils/",
    "shared/",
    "stores/",
];

const NUXT_PACKAGES: &[&str] = &["nuxt", "nuxt-nightly", "@nuxt/kit", "@nuxt/schema"];

/// Symbols that another file of the same Nuxt project uses by name.
pub(super) fn auto_imported_symbols(
    builder: &Builder<'_>,
    config_packages: &BTreeSet<String>,
) -> BTreeSet<String> {
    let is_nuxt = |path: &str| {
        let directory = builder
            .resolver
            .package_for(path)
            .map_or("", |package| package.directory.as_str());
        config_packages.contains(directory)
            || builder.package_depends_on_any(directory, NUXT_PACKAGES)
    };
    if config_packages.is_empty()
        && !builder
            .resolver
            .packages()
            .iter()
            .any(|package| builder.package_depends_on_any(&package.directory, NUXT_PACKAGES))
    {
        return BTreeSet::new();
    }
    let files: Vec<&str> = builder
        .summaries
        .iter()
        .map(|summary| summary.path.as_str())
        .filter(|path| is_nuxt(path))
        .collect();
    // Name to the only file that mentions it, or `None` once two files do.
    let mut mentions: BTreeMap<String, Option<&str>> = BTreeMap::new();
    for path in &files {
        let Some(source) = builder.resolver.source_text(path) else {
            continue;
        };
        for name in names_in(&source) {
            mentions
                .entry(name)
                .and_modify(|owner| {
                    if *owner != Some(path) {
                        *owner = None;
                    }
                })
                .or_insert(Some(path));
        }
    }
    let used_elsewhere = |name: &str, path: &str| match mentions.get(name) {
        Some(Some(owner)) => *owner != path,
        Some(None) => true,
        None => false,
    };

    let mut symbols = BTreeSet::new();
    for path in files {
        if !SCANNED
            .iter()
            .any(|directory| in_directory(path, directory))
        {
            continue;
        }
        let names = file_names(path);
        let file_used = names.iter().any(|name| used_elsewhere(name, path));
        if file_used && (in_directory(path, "components/") || path.ends_with(".vue")) {
            symbols.insert(module_symbol_key(path));
        }
        for (name, key) in builder.exports.get(path).into_iter().flatten() {
            let used = if name == "default" {
                file_used
            } else {
                used_elsewhere(name, path)
            };
            if used {
                symbols.insert(key.clone());
                symbols.insert(module_symbol_key(path));
            }
        }
    }
    symbols
}

/// Every identifier in a file, plus the PascalCase form of each kebab-case
/// name. `<LazyFoo>` is the lazy form of `<Foo>`.
fn names_in(source: &str) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for token in source.split(|character: char| {
        !(character.is_alphanumeric() || matches!(character, '_' | '$' | '-'))
    }) {
        if token.is_empty() {
            continue;
        }
        if token.contains('-') {
            names.insert(pascal(token));
            for part in token.split('-').filter(|part| !part.is_empty()) {
                names.insert(part.to_string());
            }
        } else {
            names.insert(token.to_string());
        }
    }
    let lazy: Vec<String> = names
        .iter()
        .filter_map(|name| name.strip_prefix("Lazy"))
        .filter(|rest| rest.starts_with(char::is_uppercase))
        .map(ToString::to_string)
        .collect();
    names.extend(lazy);
    names
}

/// Names under which Nuxt may register a file: its own name and the name with
/// each longer suffix of its directory path, with repeated segments collapsed.
/// `components/base/foo/FooButton.vue` can be `FooButton` or `BaseFooButton`.
fn file_names(path: &str) -> BTreeSet<String> {
    let mut segments: Vec<&str> = path.split('/').collect();
    let file = segments.pop().unwrap_or(path);
    let mut stem = file.split('.').next().unwrap_or(file);
    if stem == "index"
        && let Some(directory) = segments.pop()
    {
        stem = directory;
    }
    let mut name = pascal(stem);
    let mut names = BTreeSet::from([name.clone(), camel(&name)]);
    for segment in segments.iter().rev() {
        if SCANNED
            .iter()
            .any(|directory| directory.trim_end_matches('/') == *segment)
        {
            break;
        }
        let prefix = pascal(segment);
        if !name.starts_with(&prefix) {
            name = format!("{prefix}{name}");
        }
        names.insert(name.clone());
    }
    names
}

fn pascal(value: &str) -> String {
    value
        .split(|character: char| !character.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut characters = part.chars();
            characters.next().map_or_else(String::new, |first| {
                first.to_uppercase().chain(characters).collect()
            })
        })
        .collect()
}

fn camel(pascal: &str) -> String {
    let mut characters = pascal.chars();
    characters.next().map_or_else(String::new, |first| {
        first.to_lowercase().chain(characters).collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_cover_every_path_prefix_layout() {
        for (path, expected) in [
            ("components/AccountAvatar.vue", vec!["AccountAvatar"]),
            ("components/account-avatar.vue", vec!["AccountAvatar"]),
            (
                "app/components/account/Avatar.client.vue",
                vec!["Avatar", "AccountAvatar"],
            ),
            (
                "components/base/foo/FooButton.vue",
                vec!["FooButton", "BaseFooButton"],
            ),
            ("components/account/index.vue", vec!["Account"]),
            ("composables/use-account.ts", vec!["useAccount"]),
        ] {
            let names = file_names(path);
            for name in expected {
                assert!(names.contains(name), "{path}: {names:?} has no {name}");
            }
        }
    }

    #[test]
    fn names_in_reads_tags_kebab_tags_and_calls() {
        let names = names_in("<LazyAccountAvatar /><account-menu-item/>{{ useAccount().name }}");
        for name in ["AccountAvatar", "AccountMenuItem", "useAccount", "name"] {
            assert!(names.contains(name), "{names:?} has no {name}");
        }
    }
}
