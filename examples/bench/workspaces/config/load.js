/* global URL */
import { readFileSync } from "node:fs";

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

export function load(env) {
  const config = { ...json("./config/default.json"), ...json(`./config/${env.APP_ENV}.json`) };
  for (const [name, value] of Object.entries(env)) {
    if (!name.includes("__")) continue;
    const [section, key] = name.toLowerCase().split("__");
    const actual = Object.keys(config[section] ?? {}).find((k) => k.toLowerCase() === key) ?? key;
    config[section] = { ...config[section], [actual]: Number(value) };
  }
  return config;
}

export function budget(http) {
  return http.timeoutMs * (http.retries + 1) + (http.backoffMs ?? 100) * http.retries;
}
