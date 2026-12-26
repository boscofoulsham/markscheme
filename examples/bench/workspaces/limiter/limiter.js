import { requests, trusted } from "./requests.js";

export function refused() {
  const windows = {};
  const out = [];
  for (const r of requests) {
    const minute = Math.floor(r.t / 60);
    const key = `${r.sender}:${minute}`;
    windows[key] = (windows[key] ?? 0) + 1;
    const limit = trusted.includes(r.sender) ? 8 : 5;
    if (windows[key] > limit) out.push(r.n);
  }
  return out;
}
