use std::borrow::Borrow;
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use shrike_core::{FastMap, SourceTree, fast_map};

use crate::resolver::OverlayFs;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageInfo {
    pub name: String,
    pub directory: String,
    pub entry: Option<String>,
    pub exports: BTreeMap<String, String>,
    pub public_api: bool,
    /// Source files that back public package entrypoints. Published packages
    /// export built files that are absent from the analysis set, so the
    /// resolver maps each export target back to its conventional source file.
    #[serde(default)]
    pub public_sources: BTreeSet<String>,
    /// Files invoked by `package.json` scripts or exposed as package `bin`
    /// commands. They execute without being imported, so they are entries.
    #[serde(default)]
    pub script_files: BTreeSet<String>,
    /// Whether Metro resolves this package's modules. Metro tries platform
    /// suffixes (`Button.ios.tsx`, `Button.native.tsx`, ...) for a neutral
    /// import before falling back to the base module.
    #[serde(default)]
    pub metro: bool,
}

impl PackageInfo {
    /// Whether the manifest declares no `name`. The recorded name is then the
    /// package directory, which no import can reference.
    #[must_use]
    pub fn is_unnamed(&self) -> bool {
        self.name.starts_with(crate::config::UNNAMED_PREFIX)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSpecifier {
    pub importer: String,
    pub specifier: String,
    /// The preferred target. When Metro platform variants exist this is the
    /// base module when present, otherwise the first platform variant.
    pub target: Option<String>,
    /// Additional Metro platform variants for the same neutral specifier.
    #[serde(default)]
    pub alternatives: Vec<String>,
    pub external: bool,
    pub reason: String,
}

impl ResolvedSpecifier {
    /// Every local module the specifier can load, preferred target first.
    pub fn targets(&self) -> impl Iterator<Item = &String> {
        self.target.iter().chain(self.alternatives.iter())
    }
}

pub(crate) trait PairKey {
    fn pair(&self) -> (&str, &str);
}

impl PartialEq for dyn PairKey + '_ {
    fn eq(&self, other: &Self) -> bool {
        self.pair() == other.pair()
    }
}

impl Eq for dyn PairKey + '_ {}

impl Hash for dyn PairKey + '_ {
    fn hash<H: Hasher>(&self, state: &mut H) {
        let (a, b) = self.pair();
        a.hash(state);
        b.hash(state);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OwnedPair(pub(crate) String, pub(crate) String);

impl PairKey for OwnedPair {
    #[inline]
    fn pair(&self) -> (&str, &str) {
        (&self.0, &self.1)
    }
}

impl Hash for OwnedPair {
    #[inline]
    fn hash<H: Hasher>(&self, state: &mut H) {
        (self as &dyn PairKey).hash(state);
    }
}

impl<'a> Borrow<dyn PairKey + 'a> for OwnedPair {
    fn borrow(&self) -> &(dyn PairKey + 'a) {
        self
    }
}

pub(crate) struct BorrowedPair<'a>(pub(crate) &'a str, pub(crate) &'a str);

impl PairKey for BorrowedPair<'_> {
    #[inline]
    fn pair(&self) -> (&str, &str) {
        (self.0, self.1)
    }
}

pub(crate) const CACHE_SHARDS: usize = 64;

type ResolutionShard = Mutex<FastMap<OwnedPair, Arc<ResolvedSpecifier>>>;

pub(crate) struct ResolutionCache {
    pub(crate) shards: Box<[ResolutionShard]>,
}

impl ResolutionCache {
    pub(crate) fn new() -> Self {
        let mut shards = Vec::with_capacity(CACHE_SHARDS);
        for _ in 0..CACHE_SHARDS {
            shards.push(Mutex::new(fast_map()));
        }
        Self {
            shards: shards.into_boxed_slice(),
        }
    }
}

impl std::fmt::Debug for ResolutionCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResolutionCache")
            .field("shards", &self.shards.len())
            .finish()
    }
}

#[derive(Debug)]
pub struct Resolver {
    pub(crate) root: PathBuf,
    pub(crate) files: BTreeSet<String>,
    pub(crate) packages: BTreeMap<String, PackageInfo>,
    pub(crate) packages_by_dir: FastMap<String, usize>,
    pub resolver_hash: String,
    pub packages_list: Vec<PackageInfo>,
    /// The commit tree this resolver describes, or `None` for the working
    /// tree. Configs, manifests, and resolved source read from it.
    pub(crate) tree: Option<Arc<SourceTree>>,
    pub(crate) oxc: oxc_resolver::ResolverGeneric<OverlayFs>,
    pub(crate) path_tsconfigs: Vec<(String, Arc<oxc_resolver::TsConfig>)>,
    /// `(tsconfig, specifier)` for each missing `extends` target or reference.
    pub(crate) missing_configs: Vec<(String, String)>,
    pub(crate) config_probes: Vec<String>,
    pub(crate) cache: ResolutionCache,
}
