import { defineConfig, type Config } from "drizzle-kit";

export interface VoidmixDrizzleKitOptions {
  dialect: "postgresql" | "sqlite";
  /** Path or array of paths to Drizzle schema file(s). Default: `./src/schema.ts`. */
  schema?: string | string[] | undefined;
  /** Output directory for generated SQL migrations. Default: `./drizzle`. */
  out?: string | undefined;
  /** Database URL (PG connection string or SQLite file path). Falls back to `DATABASE_URL`. */
  url?: string | undefined;
  /** Emit `--> statement-breakpoint` markers in generated SQL (default: true). */
  breakpoints?: boolean | undefined;
  /** Verbose SQL output (default: true). */
  verbose?: boolean | undefined;
}

/**
 * Creates a standardized Drizzle Kit v1 configuration for PostgreSQL or SQLite projects.
 */
export function createDrizzleConfig(options: VoidmixDrizzleKitOptions): Config {
  const defaultUrl =
    options.dialect === "postgresql"
      ? "postgres://postgres:postgres@127.0.0.1:5432/app"
      : "./local.db";
  const base = {
    schema: options.schema ?? "./src/schema.ts",
    out: options.out ?? "./drizzle",
    dbCredentials: {
      url: options.url ?? process.env.DATABASE_URL ?? defaultUrl,
    },
    breakpoints: options.breakpoints ?? true,
    verbose: options.verbose ?? true,
  };
  return options.dialect === "postgresql"
    ? defineConfig({ dialect: "postgresql", ...base })
    : defineConfig({ dialect: "sqlite", ...base });
}
