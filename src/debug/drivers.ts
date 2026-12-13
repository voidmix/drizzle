export type Report = (sql: string, start: number, status: "ok" | "error", error?: unknown) => void;

// postgres.js queries are lazy. Keep raw() and values() chains intact and
// attach the timer only when the query is consumed for the first time.
function trackQuery(query: PromiseLike<unknown>, sql: string, report: Report) {
  let result: PromiseLike<unknown> | undefined;
  function then(...args: Parameters<typeof query.then>) {
    if (!result) {
      const start = performance.now();
      result = Promise.resolve(query).then(
        (value) => {
          report(sql, start, "ok");
          return value;
        },
        (error) => {
          report(sql, start, "error", error);
          throw error;
        },
      );
    }
    return result.then(...args);
  }
  return new Proxy(query, {
    get(target, key, receiver) {
      return key === "then" ? then : Reflect.get(target, key, receiver);
    },
  });
}

export function wrapPgDriver<T extends object>(client: T, report: Report): T {
  const unsafe: unknown = Reflect.get(client, "unsafe");
  if (typeof unsafe !== "function") throw new TypeError("Expected a postgres.js client");
  const execute = (sql: string, ...args: unknown[]) =>
    trackQuery(unsafe.call(client, sql, ...args), sql, report);
  return new Proxy(client, {
    get(target, key) {
      if (key === "unsafe") return execute;
      const method = Reflect.get(target, key);
      if ((key === "begin" || key === "savepoint") && typeof method === "function") {
        // Each transaction and nested savepoint gets a new, connection-bound client.
        return (...args: unknown[]) => {
          const callback = args.at(-1);
          if (typeof callback === "function") {
            args[args.length - 1] = (tx: object, ...rest: unknown[]) =>
              callback(wrapPgDriver(tx, report), ...rest);
          }
          return method.apply(target, args);
        };
      }
      return method;
    },
  });
}

function wrapStatement(statement: object, sql: string, report: Report) {
  function timed(method: (...args: unknown[]) => unknown) {
    return (...args: unknown[]) => {
      const start = performance.now();
      try {
        const result = method.apply(statement, args);
        report(sql, start, "ok");
        return result;
      } catch (error) {
        report(sql, start, "error", error);
        throw error;
      }
    };
  }

  // Reused statements need only a few fixed methods. Bind each on first use,
  // keeping the native receiver without allocating a lookup table per statement.
  let all: ReturnType<typeof timed> | undefined;
  let get: ReturnType<typeof timed> | undefined;
  let run: ReturnType<typeof timed> | undefined;
  let setReturnArrays: ((enabled: boolean) => void) | undefined;
  return new Proxy(statement, {
    get(stmt, prop) {
      if (prop === "all") return (all ??= timed(Reflect.get(stmt, prop)));
      if (prop === "get") return (get ??= timed(Reflect.get(stmt, prop)));
      if (prop === "run") return (run ??= timed(Reflect.get(stmt, prop)));
      if (prop === "setReturnArrays")
        return (setReturnArrays ??= Reflect.get(stmt, prop).bind(stmt));
      const method = Reflect.get(stmt, prop);
      return typeof method === "function" ? method.bind(stmt) : method;
    },
  });
}

export function wrapSqliteDriver<T extends { prepare(sql: string): object }>(
  client: T,
  report: Report,
): T {
  function prepare(sql: string) {
    const start = performance.now();
    try {
      return wrapStatement(client.prepare(sql), sql, report);
    } catch (error) {
      report(sql, start, "error", error);
      throw error;
    }
  }
  return new Proxy(client, {
    get(target, key) {
      if (key === "prepare") return prepare;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
