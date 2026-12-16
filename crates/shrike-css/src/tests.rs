use crate::{CssInput, StyleOptions, analyze};

fn source(path: &str, source: &str) -> CssInput {
    CssInput::new(path, source, "tsx", "ok")
}

fn report(inputs: &[CssInput]) -> crate::StyleReport {
    analyze(inputs, &StyleOptions::default(), "blake3:00")
}

#[test]
fn module_class_usage_is_detected() {
    let report = report(&[
        CssInput::new(
            "src/a.module.css",
            ".used { color: red; }\n.unused { color: blue; }\n",
            "module",
            "ok",
        ),
        source(
            "src/a.tsx",
            "import styles from './a.module.css';\nexport const A = () => <div className={styles.used} />;\n",
        ),
    ]);
    assert_eq!(report.summary.classes, 2);
    assert_eq!(report.summary.unused, 1);
    assert_eq!(report.unused_classes[0].name, "unused");
    assert!(report.unused_classes[0].deletable);
}

#[test]
fn dynamic_class_blocks_candidates() {
    let report = report(&[
        CssInput::new(
            "src/a.module.css",
            ".used { color: red; }\n.unused { color: blue; }\n",
            "module",
            "ok",
        ),
        source(
            "src/a.tsx",
            "const styles = {} as Record<string, string>;\nconst name = 'used';\nconst value = styles[name];\n",
        ),
    ]);
    assert!(report.unused_classes.iter().all(|class| !class.deletable));
}

#[test]
fn global_css_is_advisory() {
    let report = report(&[CssInput::new(
        "src/global.css",
        ".unused { color: blue; }\n",
        "css",
        "ok",
    )]);
    assert_eq!(report.summary.unused, 1);
    assert!(!report.unused_classes[0].deletable);
    assert_eq!(report.unused_classes[0].reason, "global-css");
}

#[test]
fn duplicate_blocks_are_merge_candidates() {
    let report = report(&[CssInput::new(
        "src/a.module.css",
        ".a { color: red; padding: 1px; }\n.b { color: red; padding: 1px; }\n",
        "module",
        "ok",
    )]);
    assert_eq!(report.summary.duplicates, 1);
    assert_eq!(report.duplicate_blocks[0].selectors, vec![".a", ".b"]);
}

#[test]
fn broken_keyframe_reference_is_a_diagnostic() {
    let report = report(&[CssInput::new(
        "src/a.module.css",
        ".a { animation: missing 1s; }\n",
        "module",
        "ok",
    )]);
    assert_eq!(report.summary.broken_references, 1);
    assert_eq!(report.broken_references[0].kind, "keyframes");
}

#[test]
fn unparsed_component_blocks_classes() {
    let report = report(&[
        CssInput::new(
            "src/a.module.css",
            ".unused { color: blue; }\n",
            "module",
            "ok",
        ),
        CssInput::new("src/App.vue", "<template><div /></template>\n", "vue", "ok"),
    ]);
    assert!(report.unused_classes.iter().all(|class| !class.deletable));
    assert!(
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "styling_unparsed_component")
    );
}

#[test]
fn removal_span_covers_the_whole_unused_rule() {
    let css = ".used { color: red; }\n.unused:hover { color: blue; }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "import styles from './a.module.css';\nconst A = () => <div className={styles.used} />;\n",
        ),
    ]);
    let class = &report.unused_classes[0];
    let span = class
        .removal_span
        .expect("safe rule should carry a removal span");
    assert_eq!(
        &css[span.start as usize..span.end as usize],
        ".unused:hover { color: blue; }"
    );
}

#[test]
fn shared_selector_blocks_removal_when_any_class_is_used() {
    let report = report(&[
        CssInput::new(
            "src/a.module.css",
            ".used, .unused { color: red; }\n",
            "module",
            "ok",
        ),
        source(
            "src/a.tsx",
            "import styles from './a.module.css';\nconst A = () => <div className={styles.used} />;\n",
        ),
    ]);
    assert_eq!(report.unused_classes[0].name, "unused");
    assert!(report.unused_classes[0].removal_span.is_none());
}

#[test]
fn complex_or_nested_selectors_stay_advisory() {
    let report = report(&[
        CssInput::new(
            "src/a.module.css",
            "div.unused { color: red; }\n@media (min-width: 1px) { .nested { color: blue; } }\n",
            "module",
            "ok",
        ),
        source("src/a.tsx", "const A = () => <div />;\n"),
    ]);
    assert_eq!(report.unused_classes.len(), 2);
    assert!(
        report
            .unused_classes
            .iter()
            .all(|class| class.removal_span.is_none())
    );
}

#[test]
fn removal_span_is_correct_after_comments() {
    let css = ".used { color: red; }\n/* a comment with { braces } */\n.unused { color: blue; }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "import styles from './a.module.css';\nconst A = () => <div className={styles.used} />;\n",
        ),
    ]);
    let span = report.unused_classes[0]
        .removal_span
        .expect("comment should not shift the span");
    assert_eq!(
        &css[span.start as usize..span.end as usize],
        ".unused { color: blue; }"
    );
}

#[test]
fn output_is_deterministic() {
    let inputs = [
        CssInput::new(
            "src/a.module.css",
            ".a { color: red; }\n.b { color: blue; }\n",
            "module",
            "ok",
        ),
        source("src/a.tsx", "const value = <div className=\"a\" />;\n"),
    ];
    let first = serde_json::to_vec(&report(&inputs)).unwrap();
    let second = serde_json::to_vec(&report(&inputs)).unwrap();
    assert_eq!(first, second);
}

#[test]
fn unused_keyframes_carry_a_whole_rule_span() {
    let css = ".used { animation: spin 1s; }\n@keyframes spin { from { opacity: 0; } }\n@keyframes fade { from { opacity: 0; } }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "import styles from './a.module.css';\nconst A = () => <div className={styles.used} />;\n",
        ),
    ]);
    assert_eq!(report.summary.unused_keyframes, 1);
    let item = &report.unused_keyframes[0];
    assert_eq!(item.name, "fade");
    assert!(item.deletable);
    assert_eq!(item.reason, "unreferenced-keyframes");
    let span = item
        .removal_span
        .expect("a top-level keyframes rule should carry a removal span");
    assert_eq!(
        &css[span.start as usize..span.end as usize],
        "@keyframes fade { from { opacity: 0; } }"
    );
}

#[test]
fn animation_shorthand_and_name_mark_keyframes_used() {
    let css = "@keyframes spin { from { opacity: 0; } }\n@keyframes fade { from { opacity: 0; } }\n.a { animation: spin 1s; }\n.b { animation-name: fade; }\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.unused_keyframes, 0);
    assert_eq!(report.summary.broken_references, 0);
}

#[test]
fn dynamic_animation_blocks_keyframes() {
    let css = "@keyframes fade { from { opacity: 0; } }\n.a { animation: var(--anim) 1s; }\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.unused_keyframes.len(), 1);
    assert!(!report.unused_keyframes[0].deletable);
    assert_eq!(report.unused_keyframes[0].reason, "dynamic-usage");
    assert!(report.unused_keyframes[0].removal_span.is_none());
}

#[test]
fn keyframe_used_from_script_is_not_unused() {
    let report = report(&[
        CssInput::new(
            "src/a.module.css",
            "@keyframes fade { from { opacity: 0; } }\n",
            "module",
            "ok",
        ),
        source("src/a.tsx", "const animation = 'fade';\n"),
    ]);
    assert_eq!(report.summary.unused_keyframes, 0);
}

#[test]
fn unused_font_face_carries_a_whole_rule_span() {
    let css = "@font-face {\n  font-family: \"Inter\";\n  src: url(inter.woff2);\n}\n@font-face {\n  font-family: \"Unused\";\n  src: url(unused.woff2);\n}\n.used { font-family: Inter, sans-serif; }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "import styles from './a.module.css';\nconst A = () => <div className={styles.used} />;\n",
        ),
    ]);
    assert_eq!(report.summary.unused_font_faces, 1);
    let item = &report.unused_font_faces[0];
    assert_eq!(item.name, "Unused");
    assert!(item.deletable);
    assert_eq!(item.reason, "unreferenced-font-face");
    let span = item
        .removal_span
        .expect("a top-level font-face should carry a removal span");
    assert_eq!(
        &css[span.start as usize..span.end as usize],
        "@font-face {\n  font-family: \"Unused\";\n  src: url(unused.woff2);\n}"
    );
}

#[test]
fn font_shorthand_marks_a_font_face_used() {
    let css = "@font-face { font-family: \"Inter\"; src: url(inter.woff2); }\n.a { font: italic 400 16px/1.5 Inter, sans-serif; }\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.unused_font_faces, 0);
}

#[test]
fn dynamic_font_shorthand_blocks_font_faces() {
    let css = "@font-face { font-family: \"Inter\"; src: url(inter.woff2); }\n.a { font: var(--body-font); }\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.unused_font_faces.len(), 1);
    assert!(!report.unused_font_faces[0].deletable);
    assert_eq!(report.unused_font_faces[0].reason, "dynamic-usage");
}

#[test]
fn font_face_without_a_static_family_is_a_diagnostic() {
    let report = report(&[CssInput::new(
        "src/a.module.css",
        "@font-face { src: url(x.woff2); }\n@font-face { font-family: var(--brand); src: url(y.woff2); }\n",
        "module",
        "ok",
    )]);
    assert_eq!(report.summary.unused_font_faces, 0);
    assert_eq!(
        report
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code == "styling_font_face_unparsed")
            .count(),
        2
    );
}

#[test]
fn unused_custom_property_carries_its_declaration_line() {
    let css = ".used {\n  color: var(--brand);\n  --brand: red;\n  --unused-token: 1px;\n}\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "import styles from './a.module.css';\nconst A = () => <div className={styles.used} />;\n",
        ),
    ]);
    assert_eq!(report.summary.unused_tokens, 1);
    let item = &report.unused_tokens[0];
    assert_eq!(item.name, "--unused-token");
    assert!(item.deletable);
    assert_eq!(item.reason, "unreferenced-custom-property");
    let span = item
        .removal_span
        .expect("a declaration that owns its line should carry a removal span");
    assert_eq!(
        &css[span.start as usize..span.end as usize],
        "  --unused-token: 1px;\n"
    );
}

#[test]
fn shared_line_custom_property_stays_advisory() {
    let css = ".used { color: red; --token: 1px; }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "import styles from './a.module.css';\nconst A = () => <div className={styles.used} />;\n",
        ),
    ]);
    assert_eq!(report.unused_tokens.len(), 1);
    assert!(report.unused_tokens[0].deletable);
    assert!(report.unused_tokens[0].removal_span.is_none());
}

#[test]
fn token_used_from_script_or_font_face_is_not_unused() {
    let report = report(&[
        CssInput::new(
            "src/a.module.css",
            ":root { --brand: red; --font-src: url(x.woff2); }\n@font-face { font-family: X; src: var(--font-src); }\n",
            "module",
            "ok",
        ),
        source(
            "src/a.tsx",
            "const color = getComputedStyle(document.documentElement).getPropertyValue('--brand');\n",
        ),
    ]);
    assert_eq!(report.summary.unused_tokens, 0);
}

#[test]
fn property_rule_tokens_are_candidates() {
    let css = "@property --brand {\n  syntax: \"<color>\";\n  inherits: false;\n  initial-value: red;\n}\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.unused_tokens, 1);
    let item = &report.unused_tokens[0];
    assert_eq!(item.name, "--brand");
    let span = item
        .removal_span
        .expect("a top-level @property rule is removable");
    assert_eq!(
        &css[span.start as usize..span.end as usize],
        "@property --brand {\n  syntax: \"<color>\";\n  inherits: false;\n  initial-value: red;\n}"
    );
}

#[test]
fn global_css_items_are_advisory() {
    let report = report(&[CssInput::new(
        "src/global.css",
        "@keyframes fade { from { opacity: 0; } }\n.a { --token: 1px; }\n",
        "css",
        "ok",
    )]);
    assert_eq!(report.summary.unused_keyframes, 1);
    assert_eq!(report.summary.unused_tokens, 1);
    for item in report
        .unused_keyframes
        .iter()
        .chain(report.unused_tokens.iter())
    {
        assert!(!item.deletable);
        assert_eq!(item.reason, "global-css");
        assert!(item.removal_span.is_none());
    }
}

#[test]
fn unparsed_component_blocks_css_items() {
    let report = report(&[
        CssInput::new(
            "src/a.module.css",
            "@keyframes fade { from { opacity: 0; } }\n.a { --token: 1px; }\n",
            "module",
            "ok",
        ),
        CssInput::new("src/App.vue", "<template><div /></template>\n", "vue", "ok"),
    ]);
    for item in report
        .unused_keyframes
        .iter()
        .chain(report.unused_tokens.iter())
    {
        assert!(!item.deletable);
        assert_eq!(item.reason, "dynamic-usage");
        assert!(item.removal_span.is_none());
    }
}

#[test]
fn nested_keyframes_stay_advisory() {
    let css = "@media (min-width: 1px) { @keyframes fade { from { opacity: 0; } } }\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.unused_keyframes.len(), 1);
    assert!(report.unused_keyframes[0].deletable);
    assert!(report.unused_keyframes[0].removal_span.is_none());
}

#[test]
fn unknown_at_rules_keep_referenced_definitions() {
    let css = "@font-face { font-family: \"Print\"; src: url(p.woff2); }\n@keyframes print-fade { from { opacity: 0; } }\n@page { font-family: \"Print\"; animation: print-fade 1s; }\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.unused_font_faces, 0);
    assert_eq!(report.summary.unused_keyframes, 0);
}

#[test]
fn unknown_at_rule_var_reference_keeps_token() {
    let css = ":root { --print-color: black; }\n@page { color: var(--print-color); }\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.unused_tokens, 0);
}

#[test]
fn nested_var_fallback_keeps_both_tokens() {
    let css = ":root {\n  --outer: 1px;\n  --inner: 2px;\n}\n.a { border-color: var(--outer, var(--inner)); }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "export const A = () => <div className=\"a\" />;\n",
        ),
    ]);
    assert_eq!(report.summary.unused_tokens, 0);
}

#[test]
fn token_referenced_only_from_dead_rule_is_unused() {
    let css = ":root {\n  --dead: 1px;\n}\n.dead { color: var(--dead); }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "export const A = () => <div className=\"live\" />;\n",
        ),
    ]);
    assert_eq!(report.summary.unused_tokens, 1);
    assert_eq!(report.unused_tokens[0].name, "--dead");
    assert!(report.unused_tokens[0].deletable);
}

#[test]
fn next_font_variable_defines_custom_property() {
    let css = ":root { --font-inter: sans-serif; }\n.title { font-family: var(--font-inter); }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/layout.tsx",
            "import { Inter } from 'next/font/google';\nconst inter = Inter({ variable: '--font-inter', subsets: ['latin'] });\nexport const Root = () => <div className={inter.variable} />;\n",
        ),
    ]);
    assert_eq!(report.summary.broken_references, 0);
    assert_eq!(
        report
            .unused_classes
            .iter()
            .filter(|c| c.name == "title")
            .count(),
        1
    );
}

#[test]
fn next_font_google_and_local_variables_define_custom_properties_without_css_definitions() {
    let css = ".title { font-family: var(--font-inter); }
.subtitle { font-family: var(--font-local); }
";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/Google.tsx",
            "import { Inter as SiteFont } from 'next/font/google';\nconst inter = SiteFont({ variable: '--font-inter', subsets: ['latin'] });\nexport const Root = () => <div className={inter.variable} />;\n",
        ),
        source(
            "src/Local.tsx",
            "import localFont from 'next/font/local';\nconst local = localFont({ src: './site.woff2', variable: '--font-local' });\nexport const Local = () => <div className={local.variable} />;\n",
        ),
    ]);
    assert_eq!(
        report.summary.broken_references, 0,
        "{:?}",
        report.broken_references
    );
}

#[test]
fn unrelated_variable_options_do_not_define_custom_properties() {
    let css = ".title { color: var(--not-a-font); }
";
    let first = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "import { Inter } from 'next/font/google';\nconst inter = Inter({ variable: '--font-inter' });\nconst options = { variable: '--not-a-font' };\nexport const A = () => <div className={inter.variable} />;\n",
        ),
    ]);
    assert_eq!(first.summary.broken_references, 1);
    assert_eq!(first.broken_references[0].kind, "custom-property");
    assert_eq!(first.broken_references[0].name, "--not-a-font");

    let unrelated_import = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "import { helper } from './font';\nconst options = helper({ variable: '--not-a-font' });\n",
        ),
    ]);
    assert_eq!(unrelated_import.summary.broken_references, 1);
    assert_eq!(unrelated_import.broken_references[0].name, "--not-a-font");
}

#[test]
fn undefined_var_reference_is_reported_while_local_font_definitions_are_known() {
    let css = ".used { color: var(--missing); background: var(--font-inter); }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/layout.tsx",
            "import { Inter } from 'next/font/google';\nconst inter = Inter({ variable: '--font-inter' });\nexport const Layout = () => <div className=\"used\" />;\n",
        ),
    ]);
    assert_eq!(report.broken_references.len(), 1);
    assert_eq!(report.broken_references[0].kind, "custom-property");
    assert_eq!(report.broken_references[0].name, "--missing");
}

#[test]
fn js_comments_and_strings_do_not_mark_classes_or_tokens_used() {
    let css = ":root { --ghost-token: red; }\n.theme-reveal { color: var(--ghost-token); }\n.ghost-class { color: blue; }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "// document.documentElement.classList.add('theme-reveal');\nconst text = \"document.body.style.setProperty('--ghost-token', 'red')\";\nconst mention = 'ghost-class';\nvoid text; void mention;\n",
        ),
    ]);
    assert_eq!(report.unused_classes.len(), 2);
    assert!(report.unused_classes.iter().all(|class| class.deletable));
    assert_eq!(report.unused_tokens.len(), 1);
    assert_eq!(report.unused_tokens[0].name, "--ghost-token");
    assert!(report.unused_tokens[0].deletable);
}

#[test]
fn dynamic_computed_style_keys_and_property_reads_fail_closed() {
    let css = ":root { --token: red; }\n.used { color: red; }\n";
    let computed = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "export const A = ({ prop, value }: { prop: string; value: string }) => <div className=\"used\" style={{ [prop]: value }} />;\n",
        ),
    ]);
    assert_eq!(computed.unused_tokens.len(), 1);
    assert!(!computed.unused_tokens[0].deletable);
    assert_eq!(computed.unused_tokens[0].reason, "dynamic-usage");

    let read = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "export function read(name: string) { return getComputedStyle(document.body).getPropertyValue(name); }\n",
        ),
    ]);
    assert_eq!(read.broken_references.len(), 0);
    assert_eq!(read.unused_tokens.len(), 1);
    assert!(!read.unused_tokens[0].deletable);
    assert_eq!(read.unused_tokens[0].reason, "dynamic-usage");
}

#[test]
fn class_list_toggle_force_argument_is_not_dynamic() {
    let css = ".theme-reveal { color: red; }\n.unused { color: blue; }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "document.documentElement.classList.toggle('theme-reveal', enabled);\n",
        ),
    ]);
    assert!(
        report
            .unused_classes
            .iter()
            .all(|class| class.name != "theme-reveal")
    );
    assert!(
        report
            .unused_classes
            .iter()
            .any(|class| class.name == "unused" && class.deletable)
    );
}

#[test]
fn class_list_literal_marks_class_used_and_dynamic_blocks() {
    let css = ".theme-reveal { color: red; }\n.unused { color: blue; }\n";
    let static_report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "document.documentElement.classList.add('theme-reveal');\n",
        ),
    ]);
    assert!(
        static_report
            .unused_classes
            .iter()
            .all(|class| class.name != "theme-reveal")
    );
    assert!(
        static_report
            .unused_classes
            .iter()
            .any(|class| class.name == "unused" && class.deletable)
    );

    let dynamic = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "const name = 'theme-reveal'; document.documentElement.classList.add(name);\n",
        ),
    ]);
    assert!(dynamic.unused_classes.iter().all(|class| !class.deletable));
    assert_eq!(dynamic.unused_classes.len(), 2);
}

#[test]
fn style_custom_property_writes_and_reads() {
    let css = ":root { --reveal-x: red; --reveal-y: blue; --unused: green; }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "export const A = () => <div style={{ '--reveal-x': value }} />;\ndocument.body.style.setProperty('--reveal-y', 'blue');\nconst x = getComputedStyle(document.body).getPropertyValue('--missing');\n",
        ),
    ]);
    assert_eq!(report.broken_references.len(), 1);
    assert_eq!(report.broken_references[0].kind, "custom-property");
    assert_eq!(report.broken_references[0].name, "--missing");
    assert_eq!(report.broken_references[0].file, "src/a.tsx");
    assert_eq!(report.summary.unused_tokens, 1);
    assert_eq!(report.unused_tokens[0].name, "--unused");
}

#[test]
fn dynamic_style_property_write_fails_closed() {
    let css = ":root { --token: red; }\n.a { color: var(--token); }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "element.style.setProperty(prop, value);\nconst x = getComputedStyle(el).getPropertyValue(dynamicName);\n",
        ),
    ]);
    assert_eq!(report.broken_references.len(), 0);
    assert!(report.unused_tokens.iter().all(|item| !item.deletable));
    assert!(
        report
            .unused_tokens
            .iter()
            .all(|item| item.reason == "dynamic-usage")
    );
}

#[test]
fn theme_and_layer_tokens_follow_generated_utilities() {
    let css = "@theme inline {\n  --color-sidebar-primary: #111;\n  --font-heading: sans-serif;\n  --color-dead: #999;\n}\n@layer components {\n  .card { color: var(--color-sidebar-primary); }\n}\n";
    let report = report(&[
        CssInput::new("src/app.css", css, "global", "ok"),
        source(
            "src/a.tsx",
            "export const A = () => <div className=\"bg-sidebar-primary font-heading\" />;\n",
        ),
    ]);
    let names: Vec<&str> = report
        .unused_tokens
        .iter()
        .map(|item| item.name.as_str())
        .collect();
    assert!(!names.contains(&"--color-sidebar-primary"), "{names:?}");
    assert!(!names.contains(&"--font-heading"), "{names:?}");
    assert_eq!(
        report
            .unused_tokens
            .iter()
            .filter(|item| item.name == "--color-dead")
            .count(),
        1
    );
    // Global CSS stays advisory even when the token is unreferenced.
    assert!(report.unused_tokens.iter().all(|item| !item.deletable));
}

#[test]
fn token_text_in_comment_or_string_does_not_keep_it_live() {
    let css = "/* --ghost */\n:root { --ghost: red; --real: blue; }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "const fake = '--ghost';\nconst real = getComputedStyle(document.body).getPropertyValue('--real');\n",
        ),
    ]);
    let names: Vec<&str> = report
        .unused_tokens
        .iter()
        .map(|item| item.name.as_str())
        .collect();
    assert!(names.contains(&"--ghost"));
    assert!(!names.contains(&"--real"));
}

#[test]
fn quoted_family_with_a_comma_is_one_name() {
    let css = "@font-face {\n  font-family: \"Foo, Bar\";\n  src: url(foo.woff2);\n}\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.unused_font_faces, 1);
    assert_eq!(report.unused_font_faces[0].name, "Foo, Bar");
}

#[test]
fn font_stretch_percentage_is_not_the_family() {
    let css = "@font-face {\n  font-family: \"Stretch Face\";\n  src: url(s.woff2);\n}\n.a { font: 75% 16px \"Stretch Face\", sans-serif; }\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.unused_font_faces, 0);
}

#[test]
fn at_value_statement_does_not_swallow_the_next_rule() {
    let css = "@value primary: red;\n.unused { color: red; }\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.classes, 1);
    let class = &report.unused_classes[0];
    assert_eq!(class.name, "unused");
    let span = class
        .removal_span
        .expect("the rule after @value is still removable");
    assert_eq!(
        &css[span.start as usize..span.end as usize],
        ".unused { color: red; }"
    );
}

#[test]
fn import_statement_does_not_swallow_the_next_rule() {
    let css = "@import url(\"theme.css\");\n.unused { color: red; }\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.classes, 1);
    assert_eq!(report.unused_classes[0].name, "unused");
}

#[test]
fn global_scope_class_is_not_a_module_candidate() {
    let css = ":global(.shared) { color: red; }\n.local { color: blue; }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "import styles from './a.module.css';\nconst A = () => <div className={styles.local} />;\n",
        ),
    ]);
    assert_eq!(report.summary.classes, 2);
    assert_eq!(report.summary.unused, 1);
    let class = &report.unused_classes[0];
    assert_eq!(class.name, "shared");
    assert!(!class.deletable);
    assert_eq!(class.reason, "global-css");
    assert!(class.removal_span.is_none());
}

#[test]
fn composes_marks_the_referenced_class_used() {
    let css = ".base { color: red; }\n.composed { composes: base; color: blue; }\n";
    let report = report(&[
        CssInput::new("src/a.module.css", css, "module", "ok"),
        source(
            "src/a.tsx",
            "import styles from './a.module.css';\nconst A = () => <div className={styles.composed} />;\n",
        ),
    ]);
    assert_eq!(report.summary.classes, 2);
    assert_eq!(report.summary.unused, 0);
}

#[test]
fn composes_from_another_module_marks_the_referenced_class_used() {
    let report = report(&[
        CssInput::new(
            "src/a.module.css",
            ".base { color: red; }\n",
            "module",
            "ok",
        ),
        CssInput::new(
            "src/b.module.css",
            ".composed { composes: base from \"./a.module.css\"; color: blue; }\n",
            "module",
            "ok",
        ),
        source(
            "src/b.tsx",
            "import styles from './b.module.css';\nconst A = () => <div className={styles.composed} />;\n",
        ),
    ]);
    assert_eq!(report.summary.unused, 0);
}

#[test]
fn semicolon_inside_a_font_family_name_is_not_a_boundary() {
    let css = "@font-face {\n  font-family: \"Foo;Bar\";\n  src: url(\"data:font/woff2;base64,AAAA\");\n}\n";
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.unused_font_faces, 1);
    assert_eq!(report.unused_font_faces[0].name, "Foo;Bar");
    assert!(report.unused_font_faces[0].removal_span.is_some());
}

#[test]
fn every_statement_at_rule_ends_before_the_next_rule() {
    let at_rules = [
        "@value primary: red;",
        "@import url(\"theme.css\");",
        "@charset \"utf-8\";",
        "@namespace svg url(http://www.w3.org/2000/svg);",
        "@custom-media --narrow (max-width: 30em);",
        "@layer base, components;",
    ];
    for at_rule in at_rules {
        let css = format!("{at_rule}\n.unused {{ color: red; }}\n");
        let report = report(&[CssInput::new("src/a.module.css", &css, "module", "ok")]);
        assert_eq!(report.summary.classes, 1, "{at_rule}: one class");
        let class = &report.unused_classes[0];
        assert_eq!(class.name, "unused", "{at_rule}: the tail rule is parsed");
        let span = class
            .removal_span
            .unwrap_or_else(|| panic!("{at_rule}: the tail rule is removable"));
        assert_eq!(
            &css[span.start as usize..span.end as usize],
            ".unused { color: red; }",
            "{at_rule}: the at-rule is not part of the removal span"
        );
    }
}

#[test]
fn semicolons_inside_values_never_split_a_declaration() {
    let declarations = [
        "content: \"a;b\";",
        "background: url(\"data:text/plain;a,b\");",
        "background: url(data:text/plain;a,b);",
        "/* ; */ color: red;",
        "font-family: \"Foo;Bar\";",
    ];
    for declaration in declarations {
        let css = format!(".unused {{ {declaration} color: blue; }}\n");
        let report = report(&[CssInput::new("src/a.module.css", &css, "module", "ok")]);
        assert_eq!(report.summary.classes, 1, "{declaration}: one class");
        let class = &report.unused_classes[0];
        assert_eq!(class.name, "unused", "{declaration}: class name");
        let span = class
            .removal_span
            .unwrap_or_else(|| panic!("{declaration}: whole rule is removable"));
        assert_eq!(
            css[span.start as usize..span.end as usize].trim_end(),
            css.trim_end(),
            "{declaration}: removal span covers the whole rule"
        );
    }
}

/// Deterministic generator for the styling property harness.
struct Rng(u64);

impl Rng {
    fn below(&mut self, limit: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((self.0 >> 33) as usize) % limit
    }
}

const CLASS_POOL: [&str; 6] = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];

#[derive(Clone, Copy, PartialEq, Eq)]
enum StyleMode {
    Module,
    GlobalAdvisory,
    GlobalAllowed,
    ModuleDynamic,
}

impl StyleMode {
    fn scope(self) -> &'static str {
        match self {
            Self::Module | Self::ModuleDynamic => "module",
            Self::GlobalAdvisory | Self::GlobalAllowed => "global",
        }
    }

    fn allow_unused(self) -> bool {
        matches!(self, Self::GlobalAllowed)
    }

    fn deletable(self) -> bool {
        matches!(self, Self::Module | Self::GlobalAllowed)
    }

    fn reason(self) -> &'static str {
        match self {
            Self::Module | Self::GlobalAllowed => "unreferenced-class",
            Self::GlobalAdvisory => "global-css-advisory",
            Self::ModuleDynamic => "dynamic-class-name",
        }
    }
}

fn generated_styles(rng: &mut Rng) -> (String, Vec<String>, Vec<String>, StyleMode) {
    let defined_count = 1 + rng.below(CLASS_POOL.len());
    let mut defined = Vec::with_capacity(defined_count);
    let mut remaining: Vec<&str> = CLASS_POOL.to_vec();
    for _ in 0..defined_count {
        let index = rng.below(remaining.len());
        defined.push(remaining.remove(index).to_string());
    }
    let mut used = Vec::new();
    for name in &defined {
        if rng.below(3) == 0 {
            used.push(name.clone());
        }
    }
    let mode = match rng.below(4) {
        0 => StyleMode::Module,
        1 => StyleMode::GlobalAdvisory,
        2 => StyleMode::GlobalAllowed,
        _ => StyleMode::ModuleDynamic,
    };
    let mut css = String::new();
    for (index, name) in defined.iter().enumerate() {
        css.push_str(&format!(".{name} {{ color: rgb({index}, 0, 0); }}\n"));
    }
    (css, defined, used, mode)
}

fn assert_style_invariants(
    report: &crate::StyleReport,
    defined: &[String],
    used: &[String],
    css: &str,
    mode: StyleMode,
) {
    let expected: Vec<&String> = defined.iter().filter(|name| !used.contains(name)).collect();
    assert_eq!(report.summary.classes as usize, defined.len());
    assert_eq!(report.summary.unused as usize, expected.len());
    assert_eq!(report.unused_classes.len(), expected.len());
    assert_eq!(report.summary.duplicates, 0);
    assert_eq!(report.summary.broken_references, 0);

    for (unused, name) in report.unused_classes.iter().zip(expected) {
        assert_eq!(&unused.name, name);
        assert_eq!(unused.deletable, mode.deletable(), "{}", unused.name);
        assert_eq!(unused.reason, mode.reason(), "{}", unused.name);
        if mode.deletable() {
            let span = unused
                .removal_span
                .unwrap_or_else(|| panic!("{}: missing removal span", unused.name));
            assert!(
                css[span.start as usize..span.end as usize]
                    .starts_with(&format!(".{} ", unused.name)),
                "{}: removal span does not cover the rule",
                unused.name
            );
        } else {
            assert!(unused.removal_span.is_none(), "{}", unused.name);
        }
    }
    for name in used {
        assert!(
            !report
                .unused_classes
                .iter()
                .any(|unused| &unused.name == name),
            "statically used class {name} was reported unused"
        );
    }
    for pair in report.unused_classes.windows(2) {
        assert!(
            pair[0].span.start < pair[1].span.start,
            "unused classes are not in source order"
        );
    }
}

/// S1: unused styling is exactly the defined class set minus static references,
/// and deletability is gated by scope, dynamic usage, and safe rule removal.
///
/// Generated stylesheets vary the defined class set, the statically referenced
/// subset, and four scope/usage modes. The expected unused set and every
/// deletability reason are computed independently from the generator.
#[test]
fn unused_classes_are_exactly_the_unreferenced_defined_set() {
    let mut rng = Rng(0x5701_e2026);
    let mut rounds_with_unused = 0;
    let mut rounds_without_unused = 0;

    for round in 0..48 {
        let (css, defined, used, mode) = generated_styles(&mut rng);
        let global = !matches!(mode, StyleMode::Module | StyleMode::ModuleDynamic);
        let extension = if global { "css" } else { "module.css" };
        let css_path = format!("src/a.{extension}");
        let kinds = if global { "css" } else { "module" };
        let mut source = String::from("import styles from './a.module.css';\n");
        for (index, name) in used.iter().enumerate() {
            source.push_str(&format!(
                "export const V{index} = () => <div className={{styles.{name}}} />;\n"
            ));
        }
        if mode == StyleMode::ModuleDynamic {
            source.push_str("const key = 'alpha';\nconst value = styles[key];\n");
        }
        let options = StyleOptions {
            scope: mode.scope().to_string(),
            allow_unused: mode.allow_unused(),
        };
        let report = analyze(
            &[
                CssInput::new(css_path, css.clone(), kinds, "ok"),
                CssInput::new(format!("src/round{round}.tsx"), source, "tsx", "ok"),
            ],
            &options,
            "blake3:00",
        );
        assert_style_invariants(&report, &defined, &used, &css, mode);
        if report.unused_classes.is_empty() {
            rounds_without_unused += 1;
        } else {
            rounds_with_unused += 1;
        }
    }

    assert!(
        rounds_with_unused >= 24,
        "too few rounds with unused classes"
    );
    assert!(
        rounds_without_unused >= 2,
        "no round exercised full class usage"
    );
}
