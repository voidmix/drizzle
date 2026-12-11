import { defineConfig, type Config } from "drizzle-kit";

export interface VoidmixDrizzleKitOptions {
  dialect: "postgresql" | "sqlite";
  /** Path or array of paths to Drizzle schema file(s). Default: `./src/schema.ts`. */
  schema?: string | string[];
  /** Output directory for generated SQL migrations. Default: `./drizzle`. */
  out?: string;
  /** Database URL (PG connection string or SQLite file path). Falls back to `DATABASE_URL`. */
  url?: string;
  /** Emit `--> statement-breakpoint` markers in generated SQL (default: true). */
  breakpoints?: boolean;
  /** Verbose SQL output (default: true). */
  verbose?: boolean;
}

/**
 * Creates a standardized Drizzle Kit v1 configuration for PostgreSQL or SQLite projects.
 */
export function createDrizzleConfig(options: VoidmixDrizzleKitOptions): Config {
  const schema = options.schema ?? "./src/schema.ts";
  const out = options.out ?? "./drizzle";
  const breakpoints = options.breakpoints ?? true;
  const verbose = options.verbose ?? true;

  if (options.dialect === "postgresql") {
    return defineConfig({
      dialect: "postgresql",
      schema,
      out,
      dbCredentials: {
        url:
          options.url ??
          process.env.DATABASE_URL ??
          "postgres://postgres:postgres@127.0.0.1:5432/app",
      },
      breakpoints,
      verbose,
    });
  }

  return defineConfig({
    dialect: "sqlite",
    schema,
    out,
    dbCredentials: {
      url: options.url ?? process.env.DATABASE_URL ?? "./local.db",
    },
    breakpoints,
    verbose,
  });
}
