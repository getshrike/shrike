//! Fast, deterministic, zero-unsafe hash maps and sets for internal engine indexing.
//!
//! `FxHasher` is non-cryptographic (no SipHash DoS overhead) and produces identical
//! hashes on every run for the same target architecture. Never rely on map/set
//! iteration order in serialized output; sort keys explicitly before emitting.

use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, Hasher};

const FX_K: u64 = 0x517c_c1b7_2722_0a95;

/// Deterministic fast hasher modeled after rustc's FxHash (`#![forbid(unsafe_code)]`).
#[derive(Default)]
pub struct FxHasher(u64);

impl FxHasher {
    #[inline]
    fn add_word(&mut self, word: u64) {
        self.0 = (self.0.rotate_left(5) ^ word).wrapping_mul(FX_K);
    }
}

impl Hasher for FxHasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }

    #[inline]
    fn write(&mut self, mut bytes: &[u8]) {
        while bytes.len() >= 8 {
            let chunk: [u8; 8] = bytes[..8].try_into().unwrap_or([0; 8]);
            self.add_word(u64::from_le_bytes(chunk));
            bytes = &bytes[8..];
        }
        if bytes.len() >= 4 {
            let chunk: [u8; 4] = bytes[..4].try_into().unwrap_or([0; 4]);
            self.add_word(u64::from(u32::from_le_bytes(chunk)));
            bytes = &bytes[4..];
        }
        if bytes.len() >= 2 {
            let chunk: [u8; 2] = bytes[..2].try_into().unwrap_or([0; 2]);
            self.add_word(u64::from(u16::from_le_bytes(chunk)));
            bytes = &bytes[2..];
        }
        if let Some(&last) = bytes.first() {
            self.add_word(u64::from(last));
        }
    }

    #[inline]
    fn write_u8(&mut self, i: u8) {
        self.add_word(u64::from(i));
    }

    #[inline]
    fn write_u16(&mut self, i: u16) {
        self.add_word(u64::from(i));
    }

    #[inline]
    fn write_u32(&mut self, i: u32) {
        self.add_word(u64::from(i));
    }

    #[inline]
    fn write_u64(&mut self, i: u64) {
        self.add_word(i);
    }

    #[inline]
    fn write_usize(&mut self, i: usize) {
        self.add_word(i as u64);
    }
}

/// [`BuildHasher`] producing [`FxHasher`] instances.
#[derive(Clone, Copy, Debug, Default)]
pub struct FxBuildHasher;

impl BuildHasher for FxBuildHasher {
    type Hasher = FxHasher;

    #[inline]
    fn build_hasher(&self) -> Self::Hasher {
        FxHasher(0)
    }
}

/// Hash map backed by [`FxBuildHasher`].
pub type FastMap<K, V> = HashMap<K, V, FxBuildHasher>;

/// Hash set backed by [`FxBuildHasher`].
pub type FastSet<T> = HashSet<T, FxBuildHasher>;

#[must_use]
pub fn fast_map<K, V>() -> FastMap<K, V> {
    FastMap::with_hasher(FxBuildHasher)
}

#[must_use]
pub fn fast_map_with_capacity<K, V>(capacity: usize) -> FastMap<K, V> {
    FastMap::with_capacity_and_hasher(capacity, FxBuildHasher)
}

#[must_use]
pub fn fast_set<T>() -> FastSet<T> {
    FastSet::with_hasher(FxBuildHasher)
}

#[must_use]
pub fn fast_set_with_capacity<T>(capacity: usize) -> FastSet<T> {
    FastSet::with_capacity_and_hasher(capacity, FxBuildHasher)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fast_map_basic_roundtrip() {
        let mut map = fast_map();
        map.insert("alpha", 1);
        map.insert("beta", 2);
        assert_eq!(map.get("alpha"), Some(&1));
        assert_eq!(map.get("beta"), Some(&2));
        assert_eq!(map.get("gamma"), None);
    }
}
