#![forbid(unsafe_code)]
//! Syntax and per-file semantic summaries.
//!
//! Parsing is done with `oxc_parser`. The AST is dropped immediately after the
//! summary is built: only names, spans, directives, imports, exports, and
//! reference facts survive. No source text is retained beyond names and spans.

mod parse;
mod path_refs;
mod summary;

pub use parse::{parse_source, with_semantic};
pub use path_refs::{
    VarKey, binding_key, member_path, path_segments, reference_key, static_string,
};
pub use summary::{
    BindingKind, ClassBindingRecord, ClassMemberKind, ClassMemberRecord, ClassRecord,
    ComponentContractProp, ComponentContractRecord, ComponentPropRecord, DeadBranchRecord,
    DeclarationKind, DeclarationRecord, DeclaratorRecord, DynamicKind, DynamicRecord,
    DynamicSpecifier, EnumMemberRecord, EnumRecord, ExportAllRecord, ExportedConstValue,
    ExportedConstValueRecord, FileSummary, ImportBinding, ImportKind, ImportRecord,
    InvalidServerExportRecord, JsxNamespaceUseRecord, JsxUseRecord, LocalExportRecord,
    MemberAccess, MisplacedDirectiveRecord, ModuleRefs, NamespaceMemberRecord,
    NamespaceMemberUseRecord, NamespaceRecord, NextSegmentExportRecord, PageDataKeyRecord,
    PagesRouterInfo, ParseStatus, ReExportRecord, TypeImportRecord, UnknownRecord, UnknownScope,
};
