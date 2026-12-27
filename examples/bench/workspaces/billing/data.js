export const month = "2027-03";
export const plans = {
  starter: { base: 2900, included: 20000 },
  growth: { base: 9900, included: 100000 },
};
export const account = {
  periods: [
    { plan: "starter", fromDay: 1 },
    { plan: "growth", fromDay: 12 },
  ],
  credit: 1500,
};
export const usage = [
  { day: 3, key: "live", status: 200, calls: 14200 },
  { day: 9, key: "live", status: 200, calls: 18650 },
  { day: 9, key: "live", status: 503, calls: 7300 },
  { day: 14, key: "live", status: 200, calls: 31800 },
  { day: 18, key: "live", status: 429, calls: 2450 },
  { day: 21, key: "live", status: 200, calls: 40125 },
  { day: 24, key: "live", status: 500, calls: 5100 },
  { day: 26, key: "probe", status: 200, calls: 4320 },
  { day: 29, key: "live", status: 200, calls: 27475 },
];
