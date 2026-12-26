/* global URL */
import { readFileSync } from "node:fs";

const rates = JSON.parse(readFileSync(new URL("./rates.json", import.meta.url), "utf8"));

export function total(order) {
  const country = rates[order.country] ?? rates.GB;
  const goods = order.lines.reduce((sum, l) => sum + Math.round(l.pence * (1 + (country[l.kind] ?? rates.GB[l.kind]) / 100)), 0);
  return goods + Math.round(order.delivery * (1 + country.physical / 100));
}

export const order = {
  country: "NO",
  delivery: 600,
  lines: [
    { sku: "PRINT-A2", kind: "physical", pence: 1800 },
    { sku: "PATTERN-PDF", kind: "digital", pence: 900 },
  ],
};
