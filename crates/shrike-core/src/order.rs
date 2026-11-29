//! Shared ordering rules for deterministic output.

use std::cmp::Ordering;

/// Longest string first, then byte order to break ties.
///
/// Used where a longer prefix or extension must win over a shorter one (tsconfig
/// path aliases, build-path candidates, Next.js page extensions). Sorting stays
/// stable, so the result is deterministic.
#[must_use]
pub fn cmp_longest_first(a: &str, b: &str) -> Ordering {
    b.len().cmp(&a.len()).then_with(|| a.cmp(b))
}

#[cfg(test)]
mod tests {
    use super::cmp_longest_first;

    #[test]
    fn longest_first_then_byte_order() {
        let mut values = ["b", "aa", "aaa", "a"];
        values.sort_by(|left, right| cmp_longest_first(left, right));
        assert_eq!(values, ["aaa", "aa", "a", "b"]);
    }
}
