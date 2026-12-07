#!/usr/bin/env node
/**
 * Differential parser oracle.
 *
 * TypeScript's compiler is the reference implementation for the syntax the
 * Shrike parser summarises. This script derives the expected declaration names,
 * imports, and export statements from the TypeScript AST, then writes or
 * checks `fixtures/parser-oracle/oracle.json`. The Rust integration test
 * `crates/shrike-syntax/tests/typescript_oracle.rs` parses the same sources and
 * compares its summary.
 *
 * Run with `--write` after adding a case or upgrading TypeScript.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import ts from "typescript";

const root = resolve(new URL("..", import.meta.url).pathname);
const oraclePath = join(root, "fixtures", "parser-oracle", "oracle.json");
const write = process.argv.includes("--write");

/**
 * Each case isolates one syntax family. A source must be valid TypeScript; the
 * generator refuses a case the reference parser rejects.
 */
const cases = [
  {
    id: "variable-declarations",
    file: "variables.ts",
    source: [
      "const a = 1, b = 2;",
      "let c;",
      "var d = 3;",
      "export const e = 4, f = 5;",
      "",
    ].join("\n"),
  },
  {
    id: "destructuring",
    file: "destructuring.ts",
    source: [
      "const { a, b: renamed, c = 1, ...rest } = source;",
      "const [first, , third = 2, ...tail] = list;",
      "export const { nested: { deep } } = value;",
      "",
    ].join("\n"),
  },
  {
    id: "declarations",
    file: "declarations.ts",
    source: [
      "function f() { return 1; }",
      "class C { method() { return 1; } }",
      "type T = string;",
      "interface I { value: number; }",
      "enum E { A, B = 2 }",
      "namespace N { export const x = 1; }",
      "",
    ].join("\n"),
  },
  {
    id: "exported-declarations",
    file: "exported.ts",
    source: [
      "export function f() { return 1; }",
      "export class C { method() { return 1; } }",
      "export type T = string;",
      "export interface I { value: number; }",
      "export enum E { A }",
      "export namespace N { export const x = 1; }",
      "export const a = 1, b = 2;",
      "",
    ].join("\n"),
  },
  {
    id: "default-declarations",
    file: "defaults.ts",
    source: [
      "export default function Page() { return null; }",
      "export default class App { render() { return null; } }",
      "",
    ].join("\n"),
  },
  {
    id: "static-imports",
    file: "imports.ts",
    source: [
      'import def, { a, b as c } from "./m";',
      'import * as ns from "./n";',
      'import "./side-effect";',
      'import type { U } from "./types";',
      'import { type V, w } from "./mixed";',
      "",
    ].join("\n"),
  },
  {
    id: "import-equals",
    file: "equals.ts",
    source: [
      'import settings = require("./settings");',
      'export import exportedSettings = require("./exported-settings");',
      "",
    ].join("\n"),
  },
  {
    id: "local-exports",
    file: "local-exports.ts",
    source: [
      "const a = 1, b = 2;",
      "export { a, b as c };",
      "export type { T as U };",
      "type T = string;",
      "",
    ].join("\n"),
  },
  {
    id: "re-exports",
    file: "re-exports.ts",
    source: [
      'export { a, b as c } from "./m";',
      'export type { T } from "./types";',
      "",
    ].join("\n"),
  },
  {
    id: "export-alls",
    file: "export-alls.ts",
    source: ['export * from "./m";', 'export * as ns from "./n";', ""].join("\n"),
  },
  {
    id: "string-export-names",
    file: "string-names.ts",
    source: [
      "const a = 1;",
      'export { a as "a-b" };',
      "",
    ].join("\n"),
  },
  {
    id: "string-import-names",
    file: "string-imports.ts",
    source: ['import { "a-b" as value } from "./m";', ""].join("\n"),
  },
  {
    id: "async-and-generators",
    file: "functions.ts",
    source: [
      "export async function load() { return 1; }",
      "export function* walk() { yield 1; }",
      "export async function* stream() { yield 1; }",
      "",
    ].join("\n"),
  },
  {
    id: "tsx-component",
    file: "component.tsx",
    source: [
      "export function Card() { return <div className=\"card\" />; }",
      "",
    ].join("\n"),
  },
  {
    id: "type-only-imports-and-exports",
    file: "type-only.ts",
    source: [
      "type Local = string;",
      'import type DefaultType, { Named } from "./types";',
      "export type { Local };",
      'export type { Remote } from "./remote";',
      "",
    ].join("\n"),
  },
  {
    id: "unicode-identifiers",
    file: "unicode.ts",
    source: [
      "const café = 1;",
      "function naïve() { return café; }",
      'export { café as "café-name" };',
      "",
    ].join("\n"),
  },
  {
    id: "generics",
    file: "generics.ts",
    source: [
      "function identity<T>(value: T): T { return value; }",
      "class Box<T> { value!: T; }",
      "type Mapper<T> = (value: T) => T;",
      "export interface Pair<A, B> { first: A; second: B; }",
      "",
    ].join("\n"),
  },
  {
    id: "function-overloads",
    file: "overloads.ts",
    source: [
      "export function parse(value: string): number;",
      "export function parse(value: number): number;",
      "export function parse(value: string | number): number { return Number(value); }",
      "",
    ].join("\n"),
  },
  {
    id: "ambient-modules",
    file: "ambient.ts",
    source: [
      'declare module "virtual" { export function load(): void; }',
      "declare global { interface Window { app: string; } }",
      "",
    ].join("\n"),
  },
  {
    id: "export-type-star",
    file: "export-type-star.ts",
    source: [
      'export type * from "./types";',
      'export type * as types from "./types";',
      "",
    ].join("\n"),
  },
  {
    id: "import-attributes",
    file: "attributes.ts",
    source: ['import data from "./data.json" with { type: "json" };', ""].join(
      "\n",
    ),
  },
  {
    id: "using-declarations",
    file: "using.ts",
    source: [
      "using resource = open();",
      "await using asyncResource = openAsync();",
      "",
    ].join("\n"),
  },
  {
    id: "class-members",
    file: "class-members.ts",
    source: [
      "export class Counter {",
      "  #value = 0;",
      "  static count = 0;",
      "  static { Counter.count += 1; }",
      "  get value() { return this.#value; }",
      "}",
      "",
    ].join("\n"),
  },
  {
    id: "decorators",
    file: "decorators.ts",
    source: ["@sealed", "class Sealed {", "  @logged method() {}", "}", ""].join(
      "\n",
    ),
  },
  {
    id: "jsx-fragment",
    file: "fragment.tsx",
    source: [
      "export function List() { return <><span>one</span><span>two</span></>; }",
      "",
    ].join("\n"),
  },
  {
    id: "satisfies-and-assertions",
    file: "satisfies.ts",
    source: [
      "const config = { port: 1 } satisfies Record<string, number>;",
      "const value = config.port as number;",
      "",
    ].join("\n"),
  },
  {
    id: "namespace-merge",
    file: "namespace-merge.ts",
    source: [
      "function build() { return 1; }",
      "namespace build { export const version = 1; }",
      "",
    ].join("\n"),
  },
  {
    id: "string-enum-members",
    file: "enum-members.ts",
    source: ['export enum Status { Ready = "ready", "not-ready" = "not-ready" }', ""].join(
      "\n",
    ),
  },
  {
    id: "default-expression",
    file: "default-expression.ts",
    source: ["const answer = 42;", "export default answer;", ""].join("\n"),
  },
  {
    id: "anonymous-default-function",
    file: "anonymous-function.ts",
    source: ["export default function () { return 1; }", ""].join("\n"),
  },
  {
    id: "anonymous-default-class",
    file: "anonymous-class.ts",
    source: ["export default class { render() { return null; } }", ""].join("\n"),
  },
  {
    id: "default-interface",
    file: "default-interface.ts",
    source: ["export default interface Props { value: string; }", ""].join("\n"),
  },
  {
    id: "export-as-namespace",
    file: "umd.ts",
    source: ["export as namespace MyLibrary;", ""].join("\n"),
  },
  {
    id: "empty-export",
    file: "empty-export.ts",
    source: ["export {};", ""].join("\n"),
  },
  {
    id: "default-aliases",
    file: "default-aliases.ts",
    source: [
      "const value = 1;",
      "export { value as default };",
      'export { default as other } from "./m";',
      "",
    ].join("\n"),
  },
  {
    id: "declaration-modifiers",
    file: "modifiers.ts",
    source: [
      "export declare const version: string;",
      "export declare function ping(): void;",
      "export abstract class Base { abstract run(): void; }",
      "export default abstract class Derived extends Base { run() {} }",
      "export const enum Mode { Read = 1, Write = 2 }",
      "",
    ].join("\n"),
  },
  {
    id: "default-namespace-import",
    file: "default-namespace.ts",
    source: ['import value, * as ns from "./m";', ""].join("\n"),
  },
  {
    id: "type-import-equals",
    file: "type-equals.ts",
    source: ['import type Settings = require("./settings");', ""].join("\n"),
  },
  {
    id: "decorated-export",
    file: "decorated-export.ts",
    source: ["@sealed", "export class Sealed {", "  @logged method() {}", "}", ""].join(
      "\n",
    ),
  },
  {
    id: "interface-merge",
    file: "interface-merge.ts",
    source: [
      "interface Settings { name: string; }",
      "interface Settings { value: number; }",
      "export { Settings };",
      "",
    ].join("\n"),
  },
  {
    id: "using-declarations",
    file: "using-declarations.ts",
    source: [
      "using handle = open();",
      "await using resource = acquire();",
      "",
    ].join("\n"),
  },
  {
    id: "import-attributes",
    file: "import-attributes.ts",
    source: [
      'import data from "./data.json" with { type: "json" };',
      'import type { Shape } from "./shape" with { "resolution-mode": "import" };',
      "export { data };",
      "",
    ].join("\n"),
  },
  {
    id: "dotted-namespace",
    file: "dotted-namespace.ts",
    source: ["namespace Outer.Inner { export const value = 1; }", ""].join("\n"),
  },
  {
    id: "global-augmentation",
    file: "global-augmentation.ts",
    source: [
      "declare global {",
      "  interface Window { shrike: string; }",
      "}",
      "const local = 1;",
      "",
    ].join("\n"),
  },
  {
    id: "export-equals",
    file: "export-equals.ts",
    source: ["const value = 1;", "export = value;", ""].join("\n"),
  },
];

function textOf(name) {
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return name.getText();
}

function bindingNames(name) {
  if (ts.isIdentifier(name)) return [name.text];
  if (ts.isObjectBindingPattern(name)) {
    return name.elements.flatMap((element) => bindingNames(element.name));
  }
  if (ts.isArrayBindingPattern(name)) {
    return name.elements.flatMap((element) =>
      ts.isOmittedExpression(element) ? [] : bindingNames(element.name),
    );
  }
  return [];
}

function declarationNames(statement) {
  if (
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEnumDeclaration(statement)
  ) {
    if (statement.name) return [textOf(statement.name)];
    const isDefault = statement.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword,
    );
    return isDefault ? ["default"] : [];
  }
  if (ts.isExportAssignment(statement)) {
    // `export default value` declares the module's default binding. A
    // CommonJS `export = value` assigns the module object itself; there is no
    // `default` binding, and Shrike models the assigned expression as a
    // reference from the module symbol instead.
    return statement.isExportEquals ? [] : ["default"];
  }
  if (ts.isModuleDeclaration(statement)) {
    return [textOf(statement.name)];
  }
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((declaration) =>
      bindingNames(declaration.name),
    );
  }
  if (ts.isImportEqualsDeclaration(statement)) {
    // A plain `import X = require("...")` is an import binding, not a source
    // declaration. Only the exported form contributes a module symbol.
    const exported = statement.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    );
    return exported ? [textOf(statement.name)] : [];
  }
  return [];
}

function expectedFor(entry) {
  const scriptKind = entry.file.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    entry.file,
    entry.source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const diagnostics = sourceFile.parseDiagnostics ?? [];
  if (diagnostics.length > 0) {
    const message = ts.flattenDiagnosticMessageText(
      diagnostics[0].messageText,
      " ",
    );
    throw new Error(`${entry.id}: TypeScript rejects the case: ${message}`);
  }

  const declarations = new Set();
  const imports = [];
  const localExports = [];
  const reExports = [];
  const exportAlls = [];

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const bindings = [];
      if (clause?.name) {
        bindings.push({
          imported: "default",
          local: textOf(clause.name),
          kind: "default",
        });
      }
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          bindings.push({
            imported: "*",
            local: textOf(clause.namedBindings.name),
            kind: "namespace",
          });
        } else {
          for (const element of clause.namedBindings.elements) {
            bindings.push({
              imported: textOf(element.propertyName ?? element.name),
              local: textOf(element.name),
              kind: "named",
            });
          }
        }
      }
      imports.push({
        source: statement.moduleSpecifier.text,
        bindings,
        typeOnly: clause?.isTypeOnly ?? false,
      });
      continue;
    }

    if (ts.isImportEqualsDeclaration(statement)) {
      for (const name of declarationNames(statement)) declarations.add(name);
      if (ts.isExternalModuleReference(statement.moduleReference)) {
        imports.push({
          source: statement.moduleReference.expression.text,
          bindings: [
            {
              imported: "*",
              local: textOf(statement.name),
              kind: "namespace",
            },
          ],
          typeOnly: statement.isTypeOnly,
        });
      }
      continue;
    }

    if (ts.isExportDeclaration(statement)) {
      if (statement.moduleSpecifier) {
        const source = statement.moduleSpecifier.text;
        if (
          statement.exportClause &&
          ts.isNamedExports(statement.exportClause)
        ) {
          for (const element of statement.exportClause.elements) {
            reExports.push({
              imported: textOf(element.propertyName ?? element.name),
              exported: textOf(element.name),
              source,
            });
          }
        } else if (
          statement.exportClause &&
          ts.isNamespaceExport(statement.exportClause)
        ) {
          exportAlls.push({
            source,
            exported: textOf(statement.exportClause.name),
          });
        } else {
          exportAlls.push({ source, exported: null });
        }
      } else if (
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause)
      ) {
        for (const element of statement.exportClause.elements) {
          localExports.push({
            local: textOf(element.propertyName ?? element.name),
            exported: textOf(element.name),
          });
        }
      }
      continue;
    }

    for (const name of declarationNames(statement)) declarations.add(name);
  }

  const sorted = (values) =>
    [...values].sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );

  return {
    id: entry.id,
    file: entry.file,
    source: entry.source,
    declarations: [...declarations].sort(),
    imports: sorted(imports),
    localExports: sorted(localExports),
    reExports: sorted(reExports),
    exportAlls: sorted(exportAlls),
  };
}

const oracle = {
  schemaVersion: "1.0",
  generator: "scripts/check-parser-oracle.mjs",
  typescript: ts.version,
  cases: cases.map(expectedFor),
};
const contents = `${JSON.stringify(oracle, null, 2)}\n`;

if (write) {
  writeFileSync(oraclePath, contents);
  console.log(`wrote ${oracle.cases.length} parser-oracle cases`);
} else if (!existsSync(oraclePath)) {
  console.error(`FAIL missing ${oraclePath}; run node scripts/check-parser-oracle.mjs --write`);
  process.exit(1);
} else if (readFileSync(oraclePath, "utf8") !== contents) {
  console.error("FAIL parser oracle is stale; run node scripts/check-parser-oracle.mjs --write");
  process.exit(1);
} else {
  console.log(`OK: ${oracle.cases.length} parser-oracle cases match TypeScript ${ts.version}`);
}
