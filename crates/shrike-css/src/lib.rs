#![forbid(unsafe_code)]
//! CSS and styling reference analysis.
//!
//! Only CSS Modules and scoped styles are deletion candidates. Global CSS and
//! `public/` assets are advisory because external HTML, a CMS, or runtime code
//! can use them. Dynamic class names and unparsed component bodies block a
//! candidate.

mod scan;
mod types;

pub use scan::analyze;
pub use types::{
    BrokenReference, CssInput, DuplicateBlock, StyleDiagnostic, StyleOptions, StyleReport,
    StyleSummary, UnusedClass, UnusedCssItem,
};

/// Bumped when CSS parsing or reference matching changes.
pub const CSS_ANALYSIS_VERSION: &str = "2";

#[cfg(test)]
mod tests;
