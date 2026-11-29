use shrike_syntax::DeclarationKind;

pub(crate) use shrike_core::parent_dir;

use crate::types::EdgeRecord;

pub(crate) fn edge(
    source: &str,
    target: &str,
    kind: &str,
    certainty: &str,
    file: &str,
    span: shrike_core::Span,
) -> EdgeRecord {
    EdgeRecord {
        source: source.to_string(),
        target: target.to_string(),
        kind: kind.to_string(),
        certainty: certainty.to_string(),
        file: file.to_string(),
        span,
    }
}

pub(crate) fn declaration_kind(kind: DeclarationKind) -> &'static str {
    match kind {
        DeclarationKind::Function => "function",
        DeclarationKind::Class => "class",
        DeclarationKind::Variable => "variable",
        DeclarationKind::Type => "type",
        DeclarationKind::Interface => "interface",
        DeclarationKind::Enum => "enum",
        DeclarationKind::Namespace => "namespace",
        DeclarationKind::Default => "default",
    }
}

pub(crate) fn route_of(path: &str) -> Option<String> {
    let stripped = path
        .strip_prefix("app/")
        .or_else(|| path.split_once("/app/").map(|(_, rest)| rest))
        .or_else(|| path.strip_prefix("pages/"))
        .or_else(|| path.split_once("/pages/").map(|(_, rest)| rest))?;
    let mut route = stripped.to_string();
    for suffix in [".tsx", ".ts", ".jsx", ".js", ".mdx"] {
        if let Some(stem) = route.strip_suffix(suffix) {
            route = stem.to_string();
            break;
        }
    }
    for suffix in ["/page", "/route", "/layout", "/index"] {
        if let Some(stem) = route.strip_suffix(suffix) {
            route = stem.to_string();
        }
    }
    if route.is_empty() {
        route = "/".to_string();
    } else if !route.starts_with('/') {
        route = format!("/{route}");
    }
    Some(route)
}
