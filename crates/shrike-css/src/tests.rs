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
        source("src/a.tsx", "const color = 'var(--brand)';\n"),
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
    let report = report(&[CssInput::new("src/a.module.css", css, "module", "ok")]);
    assert_eq!(report.summary.unused_tokens, 0);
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
