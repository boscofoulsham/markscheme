// Stock levels for an invented bicycle shop.
export function reorderList(items) {
  return items
    .filter((item) => item.onHand + item.onOrder < item.minimum)
    .map((item) => item.minimum - item.onHand)
    .sort();
}

export const shelf = [
  { sku: "BRAKE-PAD", onHand: 2, onOrder: 0, minimum: 12 },
  { sku: "CHAIN", onHand: 1, onOrder: 8, minimum: 9 },
  { sku: "INNER-TUBE", onHand: 4, onOrder: 3, minimum: 105 },
  { sku: "BELL", onHand: 0, onOrder: 1, minimum: 3 },
  { sku: "SADDLE", onHand: 5, onOrder: 0, minimum: 4 },
];
