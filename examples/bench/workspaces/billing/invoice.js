// Monthly invoice for an invented API company. Money is in pence.
import { account, plans, usage } from "./data.js";

function overagePrice(calls) {
  const rate = calls > 50000 ? 0.1 : calls > 10000 ? 0.15 : 0.2;
  return calls * rate;
}

export function invoice() {
  const days = 30;
  let base = 0;
  let included = 0;
  account.periods.forEach((period) => {
    const next = account.periods.find((p) => p.fromDay > period.fromDay);
    const length = (next ? next.fromDay : days) - period.fromDay;
    base += Math.round((plans[period.plan].base * length) / days);
    included += plans[period.plan].included;
  });
  const calls = usage.reduce((sum, row) => sum + row.calls, 0);
  const total = (base + overagePrice(Math.max(0, calls - included))) * 1.2;
  return Math.round(total) - account.credit;
}
