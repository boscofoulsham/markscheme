// Till logic for an invented tea shop. All money is in pence.
const BULK_FROM = 3;
const BULK_PERCENT = 10;

export function lineTotal(line) {
  const gross = line.price * line.quantity;
  const discount = line.quantity > BULK_FROM ? Math.floor((gross * BULK_PERCENT) / 100) : 0;
  return gross - discount;
}

export function cartTotal(lines, voucher = 0) {
  return lines.reduce((sum, line) => sum + lineTotal(line) - voucher, 0);
}
