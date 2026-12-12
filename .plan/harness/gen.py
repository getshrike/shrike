#!/usr/bin/env python3
"""Generate TS projects with planted dead code + ground-truth manifest."""
import json, random, shutil, subprocess, sys
from pathlib import Path

ROOT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/tmp/opencode/shrike-eval/projects")
TS_DIR = "/home/mark/code/projects/shrike/node_modules/typescript"

def fn_lines(name, ret="number", body_extra=""):
    return [
        f"export function {name}(value: number): {ret} {{",
        f"  const doubled = value * 2;",
        f"  const adjusted = doubled + {len(name) % 7};",
        body_extra,
        f"  return { 'adjusted' if ret=='number' else repr(name) };",
        "}",
    ]

def gen_project(dest: Path, size: str, n_live: int, n_dead_files: int, seed: int):
    rng = random.Random(seed)
    if dest.exists(): shutil.rmtree(dest)
    src = dest / "src"; live = src / "live"; dead = src / "dead"
    live.mkdir(parents=True); dead.mkdir(parents=True)
    manifest = {"size": size, "symbols": {}, "deadFiles": {}, "traps": []}
    # symbol entry: {file, status: live|dead, lines, category}
    def reg(file, name, status, lines, cat):
        manifest["symbols"][name] = {"file": file, "status": status, "lines": lines, "category": cat}

    barrel_mods = set(rng.sample(range(n_live), max(2, n_live//6)))
    lazy_mods = set(rng.sample(range(n_live), max(1, n_live//12)))
    test_mods = set(rng.sample(range(n_live), max(1, n_live//10)))
    alias_mod = rng.randrange(n_live)
    index_exports = []

    for i in range(n_live):
        rel = f"src/live/mod{i:03d}.ts"
        deps = []
        if i > 0:
            deps = rng.sample(range(i), min(i, rng.choice([0,1,1,2,3])))
        lines = []
        for j in deps:
            lines.append(f"import {{ mod{j:03d}Compute, mod{j:03d}Config }} from './mod{j:03d}.js';")
        if lines: lines.append("")
        lines.append(f"export interface Mod{i:03d}Input {{ value: number; label: string; }}")
        reg(rel, f"Mod{i:03d}Input", "live", 1, "type-used-in-live-signature")
        lines.append(f"export const mod{i:03d}Config = {{ factor: {i+2}, prefix: 'mod{i:03d}' }};")
        reg(rel, f"mod{i:03d}Config", "live", 1, "const-used-by-dependents")
        dep_call = "".join(f" + mod{j:03d}Compute({{ value: input.value - {k+1}, label: 'nested' }})" for k, j in enumerate(deps))
        lines.append(f"export function mod{i:03d}Compute(input: Mod{i:03d}Input): number {{")
        lines.append(f"  const base = input.value * mod{i:03d}Config.factor{dep_call};")
        lines.append(f"  return base + input.label.length;")
        lines.append("}")
        reg(rel, f"mod{i:03d}Compute", "live", 4, "core-export")
        # Runner class: live (instantiated internally by a live fn)
        lines.append(f"export class Mod{i:03d}Runner {{")
        lines.append(f"  run(value: number): number {{ return mod{i:03d}Compute({{ value, label: 'runner' }}); }}")
        lines.append("}")
        reg(rel, f"Mod{i:03d}Runner", "live", 3, "class-used-internally")
        lines.append(f"export function mod{i:03d}MakeRunner(): Mod{i:03d}Runner {{ return new Mod{i:03d}Runner(); }}")
        reg(rel, f"mod{i:03d}MakeRunner", "live", 1, "factory")
        # Actually MakeRunner is only live if used/re-exported; re-export it for all (public API) -> live.
        index_exports += [f"mod{i:03d}Compute", f"Mod{i:03d}Runner", f"mod{i:03d}MakeRunner", f"Mod{i:03d}Input", f"mod{i:03d}Config"]
        # barrel-only trap: exported + re-exported by index, never called internally
        if i in barrel_mods:
            nm = f"mod{i:03d}BarrelOnly"
            lines += [f"export function {nm}(value: number): number {{ return value + 1000; }}"]
            reg(rel, nm, "live", 1, "trap-barrel-reexport")
            manifest["traps"].append({"symbol": nm, "file": rel, "kind": "barrel-reexport"})
            index_exports.append(nm)
        # lazy dynamic-import trap
        if i in lazy_mods:
            nm = f"mod{i:03d}LoadLazy"
            lines.append(f"export async function {nm}(): Promise<number> {{")
            lines.append(f"  const m = await import('./lazy{i:03d}.js');")
            lines.append(f"  return m.lazy{i:03d}Value(21);")
            lines.append("}")
            reg(rel, nm, "live", 4, "dynamic-importer")
            index_exports.append(nm)
            lrel = f"src/live/lazy{i:03d}.ts"
            llines = [f"export function lazy{i:03d}Value(v: number): number {{ return v * 3; }}",
                      f"export const lazy{i:03d}Name = 'lazy{i:03d}';"]
            (live / f"lazy{i:03d}.ts").write_text("\n".join(llines) + "\n")
            reg(lrel, f"lazy{i:03d}Value", "live", 1, "trap-dynamic-import")
            reg(lrel, f"lazy{i:03d}Name", "live", 1, "trap-dynamic-import")
            manifest["traps"].append({"symbol": f"lazy{i:03d}Value", "file": lrel, "kind": "dynamic-import"})
        # test-only trap
        if i in test_mods:
            nm = f"mod{i:03d}FormatForTest"
            lines.append(f"export function {nm}(s: string): string {{ return s.trim().toLowerCase(); }}")
            reg(rel, nm, "live", 1, "trap-test-only-use")
            manifest["traps"].append({"symbol": nm, "file": rel, "kind": "test-only-use"})
            (live / f"mod{i:03d}.test.ts").write_text(
                "import { test } from 'node:test';\n"
                "import assert from 'node:assert/strict';\n"
                f"import {{ {nm} }} from './mod{i:03d}.js';\n"
                f"test('mod{i:03d} trap', () => {{ assert.equal({nm}('  ABC '), 'abc'); }});\n")
        # dead alias two-sided case in one module
        if i == alias_mod:
            lines.append(f"function mod{i:03d}InternalHelper(v: number): number {{ return v + 5; }}")
            lines.append(f"export {{ mod{i:03d}InternalHelper as mod{i:03d}InternalAliasLive }};")
            lines.append(f"export const mod{i:03d}UsesHelper = (): number => mod{i:03d}InternalHelper(1);")
            reg(rel, f"mod{i:03d}InternalAliasLive", "live", 1, "live-alias-reexported")
            index_exports.append(f"mod{i:03d}InternalAliasLive")
            reg(rel, f"mod{i:03d}UsesHelper", "live", 1, "alias-consumer")
            index_exports.append(f"mod{i:03d}UsesHelper")
            lines.append(f"export const mod{i:03d}DeadAlias = mod{i:03d}InternalHelper(9);")
            # dead alias-ish const: exported, never used (not re-exported)
            reg(rel, f"mod{i:03d}DeadAlias", "dead", 1, "dead-export-in-live-file")
        # planted dead exports inside live files (~55% of modules, 1-2 each)
        if rng.random() < 0.55:
            for k in range(rng.choice([1,1,2])):
                nm = f"mod{i:03d}LegacyUnused{k}"
                body = fn_lines(nm)
                body = [l for l in body if l]
                lines += body
                reg(rel, nm, "dead", len(body), "dead-export-in-live-file")
                # cascade: helper only called by the dead export
                hn = f"mod{i:03d}LegacyHelper{k}"
                lines += [f"export function {hn}(v: number): number {{ return v - 1; }}"]
                lines.insert(len(lines)-1, f"  const h = {hn}(adjusted); void h;") if False else None
                reg(rel, hn, "dead", 1, "dead-cascade-same-file")
                # comment/string trap for first dead of some modules
                if k == 0 and rng.random() < 0.3:
                    lines.append(f"// NOTE: {nm} was mentioned in the old migration guide.")
                    lines.append(f"const mod{i:03d}MentionNote = '{nm}'; void mod{i:03d}MentionNote;")
                    manifest["traps"].append({"symbol": nm, "file": rel, "kind": "comment-string-mention-DEAD"})
        (live / f"mod{i:03d}.ts").write_text("\n".join(lines) + "\n")

    # index.ts barrel (entry public API)
    ilines = []
    by_mod = {}
    for e in index_exports:
        m = None
        for tok in e.replace("Mod","mod").split("mod"):
            pass
        # derive module number from name patterns
        import re
        mm = re.search(r"mod(\d{3})", e, re.I)
        by_mod.setdefault(int(mm.group(1)), []).append(e)
    for i in sorted(by_mod):
        ilines.append(f"export {{ {', '.join(by_mod[i])} }} from './live/mod{i:03d}.js';")
    (src / "index.ts").write_text("\n".join(ilines) + "\n")

    (src / "main.ts").write_text(
        "import { mod000Compute } from './index.js';\n"
        "export function mainEntry(): number { return mod000Compute({ value: 1, label: 'main' }); }\n")
    reg("src/main.ts", "mainEntry", "live", 1, "trap-entry-via-package-main")
    manifest["traps"].append({"symbol": "mainEntry", "file": "src/main.ts", "kind": "package-main-entry"})

    # dead files: orphans, some import each other (cascade), some import live dead exports
    dead_syms = [n for n, v in manifest["symbols"].items() if v["status"] == "dead"]
    for d in range(n_dead_files):
        rel = f"src/dead/dead{d:03d}.ts"
        dlines = []
        if d > 0 and rng.random() < 0.5:
            dlines.append(f"import {{ dead{d-1:03d}Compute }} from './dead{d-1:03d}.js';")
            dlines.append(f"const prev = dead{d-1:03d}Compute(0); void prev;")
        live_dead = [s for s in dead_syms if not s.startswith("dead")]
        if live_dead and rng.random() < 0.4:
            pick = rng.choice(live_dead)
            srcmod = manifest["symbols"][pick]["file"].split("/")[-1].replace(".ts", ".js")
            dlines.append(f"import {{ {pick} }} from '../live/{srcmod}';")
            dlines.append(f"const legacy = {pick}(1); void legacy;")
        for k in range(rng.choice([2,3,3,4])):
            nm = f"dead{d:03d}Fn{k}"
            body = fn_lines(nm)
            dlines += [l for l in body if l]
            reg(rel, nm, "dead", len(body), "dead-whole-file")
        nm = f"dead{d:03d}Compute"
        dlines += [f"export function {nm}(v: number): number {{", "  return v * 10;", "}"]
        reg(rel, nm, "dead", 3, "dead-whole-file")
        (dead / f"dead{d:03d}.ts").write_text("\n".join(dlines) + "\n")
        manifest["deadFiles"][rel] = sum(1 for _ in dlines)

    (dest / "package.json").write_text(json.dumps({
        "name": f"shrike-eval-{size}", "version": "0.1.0", "private": True, "type": "module",
        "main": "src/index.ts",
        "exports": {".": "./src/index.ts", "./cli": "./src/main.ts"},
        "scripts": {"typecheck": "tsc --noEmit"},
        "devDependencies": {"typescript": "^5.9.3", "@types/node": "^24.0.0"}}, indent=2) + "\n")
    (dest / "tsconfig.json").write_text(json.dumps({
        "compilerOptions": {"target": "ES2022", "module": "NodeNext", "moduleResolution": "NodeNext",
                            "strict": True, "skipLibCheck": True, "noUnusedLocals": False,
                            "noUnusedParameters": False, "forceConsistentCasingInFileNames": True},
        "include": ["src"]}, indent=2) + "\n")
    (dest / "README.md").write_text(f"# shrike-eval-{size} (generated fixture)\n\nLive entry: `src/index.ts`, `src/main.ts`. Check: `npm run typecheck`.\n")
    nm = dest / "node_modules"
    (nm / ".bin").mkdir(parents=True)
    (nm / "typescript").symlink_to(TS_DIR, target_is_directory=True)
    (nm / ".bin" / "tsc").symlink_to(TS_DIR + "/bin/tsc")
    (dest / ".gitignore").write_text("node_modules/\n.shrike/\ndist/\n")
    (src / "node-shims.d.ts").write_text(
        "declare module 'node:test' { export function test(name: string, fn: () => void): void; }\n"
        "declare module 'node:assert/strict' { const assert: { equal(a: unknown, b: unknown): void }; export default assert; }\n")
    (dest / "ground-truth.json").write_text(json.dumps(manifest, indent=2) + "\n")
    nlines = sum(1 for p in dest.rglob("*.ts") for _ in p.open())
    ndead = sum(v["lines"] for v in manifest["symbols"].values() if v["status"] == "dead")
    print(f"{size}: files={sum(1 for _ in dest.rglob('*.ts'))} loc={nlines} deadSymbols={sum(1 for v in manifest['symbols'].values() if v['status']=='dead')} deadLines~{ndead} traps={len(manifest['traps'])} dest={dest}")
    return manifest

if __name__ == "__main__":
    ROOT.mkdir(parents=True, exist_ok=True)
    gen_project(ROOT / "small-src", "small", 24, 6, 11)
    gen_project(ROOT / "medium-src", "medium", 120, 24, 22)
    gen_project(ROOT / "large-src", "large", 380, 60, 33)
