import { createRequire } from "node:module";
import { resolve } from "node:path";

/**
 * The TypeScript compiler module used by opt-in analyses.
 *
 * The published CLI has no runtime dependencies and its single-file bundle
 * cannot carry the ~10 MB compiler. Analyzers therefore load the compiler from
 * the analyzed project, where `typescript` is already installed for
 * typechecking. The project's own version is also the correct oracle: a
 * different compiler could resolve symbols differently from `tsc`.
 */
export type TypeScriptModule = typeof import("typescript");

const modules = new Map<string, TypeScriptModule>();

export class TypeScriptUnavailableError extends Error {
  readonly code = "typescript_unavailable";

  constructor(root: string, options?: ErrorOptions) {
    super(
      `this analysis needs TypeScript, but it is not installed in ${root}; ` +
        "add typescript to the project's devDependencies",
      options,
    );
    this.name = "TypeScriptUnavailableError";
  }
}

function loadFrom(anchor: string): TypeScriptModule {
  return createRequire(anchor)("typescript") as TypeScriptModule;
}

/**
 * Resolve `typescript` from the analyzed project, not from Shrike's bundle.
 *
 * The loader's own location is a fallback for callers that analyze a directory
 * without an installed compiler tree (tests and fixtures). The published CLI
 * bundles no compiler, so that fallback cannot mask a missing project install.
 */
export function typeScriptFrom(root: string): TypeScriptModule {
  const key = resolve(root);
  const cached = modules.get(key);
  if (cached) return cached;
  const project = createRequire(resolve(key, "package.json"));
  let module: TypeScriptModule;
  try {
    module = project("typescript") as TypeScriptModule;
  } catch (error) {
    try {
      module = loadFrom(import.meta.url);
    } catch {
      throw new TypeScriptUnavailableError(key, { cause: error });
    }
  }
  modules.set(key, module);
  return module;
}

/**
 * A lazy, typed view of the compiler.
 *
 * Module evaluation must not load TypeScript: basic commands run in projects
 * where the optional analyzers are never used. The first property access loads
 * the compiler for the root returned by `root` at that moment.
 */
export function lazyTypeScript(root: () => string): TypeScriptModule {
  let loaded: TypeScriptModule | null = null;
  return new Proxy({} as TypeScriptModule, {
    get(_target, property) {
      loaded ??= typeScriptFrom(root());
      return Reflect.get(loaded, property);
    },
  });
}
