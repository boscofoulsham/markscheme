/* global URL */
import { readdirSync, readFileSync } from "node:fs";

export function migrate(dir = new URL("./migrations/", import.meta.url)) {
  const tables = {};
  for (const file of readdirSync(dir).sort()) {
    for (const step of JSON.parse(readFileSync(new URL(file, dir), "utf8"))) {
      const [op, table, a, b] = step;
      if (op === "create") {
        if (tables[table]) throw new Error(`${file}: table ${table} already exists`);
        tables[table] = new Set(a);
        continue;
      }
      const columns = tables[table];
      if (!columns) throw new Error(`${file}: no table ${table}`);
      if (op === "add") columns.add(a);
      else if (op === "drop" || op === "rename") {
        if (!columns.has(a)) throw new Error(`${file}: no column ${a} in ${table}`);
        columns.delete(a);
        if (op === "rename") columns.add(b);
      } else if (op === "index") {
        if (!columns.has(a)) throw new Error(`${file}: cannot index missing column ${a}`);
      }
    }
  }
  return tables;
}
