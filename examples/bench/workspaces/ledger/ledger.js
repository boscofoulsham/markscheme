import { deliveries } from "./deliveries.js";

export function balances() {
  const seen = new Set();
  const wallet = {};
  for (const d of deliveries) {
    if (seen.has(d.delivery)) continue;
    seen.add(d.delivery);
    const sign = d.type === "spend" ? -1 : 1;
    wallet[d.customer] = (wallet[d.customer] ?? 0) + sign * d.pence;
  }
  return wallet;
}
