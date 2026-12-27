// Splits a list into pages and fetches them all.
export const PAGE_SIZE = 4;

export function pageCount(total) {
  return Math.floor(total / PAGE_SIZE);
}

export function page(items, number) {
  const start = (number - 1) * PAGE_SIZE + (number > 1 ? 1 : 0);
  return items.slice(start, number * PAGE_SIZE);
}

export function everything(items) {
  const out = [];
  for (let n = 1; n <= pageCount(items.length); n++) out.push(...page(items, n));
  return out;
}

export const parcels = ["p01", "p02", "p03", "p04", "p05", "p06", "p07", "p08", "p09", "p10", "p11", "p12", "p13", "p14"];
