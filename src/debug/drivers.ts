import type { createDbMonitor } from "../core/monitor.js";

type Measure = ReturnType<typeof createDbMonitor>["measure"];

// postgres.js queries are lazy. Drizzle may call raw() or values() before consuming
// the promise. Keep that chain intact and observe each execution only once.
function trackQuery(query: PromiseLike<unknown>, sql: string, measure: Measure) {
  let result: Promise<unknown> | undefined;
  return new Proxy(query, {
    get(target, key, receiver) {
      if (key === "then") {
        return (...args: Parameters<typeof target.then>) => {
          result ??= measure(sql, () => target);
          return result.then(...args);
        };
      }
      return Reflect.get(target, key, receiver);
    },
  });
}

export function wrapPgDriver<T extends object>(client: T, measure: Measure): T {
  return new Proxy(client, {
    get(target, key) {
      const method = Reflect.get(target, key);
      if (key === "unsafe" && typeof method === "function") {
        return (sql: string, ...args: unknown[]) =>
          trackQuery(method.call(target, sql, ...args), sql, measure);
      }
      if ((key === "begin" || key === "savepoint") && typeof method === "function") {
        // Each transaction and nested savepoint gets a new, connection-bound client.
        return (...args: unknown[]) => {
          const callback = args.at(-1);
          if (typeof callback === "function") {
            args[args.length - 1] = (tx: object, ...rest: unknown[]) =>
              callback(wrapPgDriver(tx, measure), ...rest);
          }
          return method.apply(target, args);
        };
      }
      return method;
    },
  });
}

export function wrapSqliteDriver<T extends { prepare(sql: string): object }>(
  client: T,
  measure: Measure,
  prepare: Measure,
): T {
  return new Proxy(client, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          const statement = prepare(sql, () => target.prepare(sql));
          return new Proxy(statement, {
            get(stmt, prop) {
              const method = Reflect.get(stmt, prop);
              if (prop === "all" || prop === "get" || prop === "run") {
                return (...args: unknown[]) => measure(sql, () => method.apply(stmt, args));
              }
              // Native node:sqlite methods require the original receiver.
              return typeof method === "function" ? method.bind(stmt) : method;
            },
          });
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
