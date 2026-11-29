/** A partial Shrike config produced by migration. Only supported keys appear. */
export interface MigrationConfig {
  include?: string[];
  ignore?: string[];
  tsconfig?: string | null;
  ignoreDependencies?: string[];
  publicApi?: string[];
  entryAdapters?: string[];
  analysis?: {
    duplication?: {
      minLines?: number;
      minTokens?: number;
    };
  };
}

export interface MigrationSource {
  /** Stable source name: knip, fallow, jscpd, ts-prune, depcheck, unimported. */
  name: string;
  /** Repository-relative config path. */
  path: string;
  config: MigrationConfig;
  /** Settings that could not be mapped without changing behavior. */
  notes: string[];
}

export interface MigrationResult {
  sources: MigrationSource[];
  config: MigrationConfig;
  notes: string[];
}
