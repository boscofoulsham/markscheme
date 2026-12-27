// The example suite: every expected answer is worked out here from the case's own data, and every case's checks
// accept two differently worded right answers and refuse two plausible wrong ones. No model is used.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateAssertion } from "../src/assertions.ts";
import { loadArms, loadKinds } from "../src/bench/arms.ts";
import { checkSuite } from "../src/bench/run.ts";
import { loadSuite } from "../src/config.ts";
import { attemptScore } from "../src/runner.ts";

const dir = resolve(import.meta.dirname, "../examples/bench");
const suite = await loadSuite(resolve(dir, "markscheme.yml"));
// Workspace code and data are untyped JavaScript.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = (file: string) => import(pathToFileURL(resolve(dir, "workspaces", file)).href) as Promise<any>;
const read = (file: string) => readFileSync(resolve(dir, "workspaces", file), "utf8");
const inputOf = (id: string) => suite.cases.find((c) => c.id === id)!.input!;

async function passes(id: string, output: string): Promise<boolean> {
  const c = suite.cases.find((x) => x.id === id)!;
  const checks = await Promise.all(c.assert.map((a, index) => evaluateAssertion(a, { caseId: id, index, output, exitCode: 0 })));
  return attemptScore(checks).passed === true;
}

const all = (text: string, re: RegExp) => [...text.matchAll(re)].map((m) => m.slice(1) as string[]);
const pounds = (x: number) => x.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const clock = (d: Date, timeZone: string) => new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
const calendarDay = (d: Date, timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(d);

// ---- one solver per case with a single right value ----

function mrr(): number {
  const rows = new Map(all(inputOf("extract-mrr"), /^(e\d+),([^\n]*)$/gm).map(([id, rest]) => [id!, rest!.split(",")]));
  const accounts = new Map<string, { plan: string; seats: number; live: boolean; paused: boolean }>();
  for (const [date, account, event, plan, seats] of [...rows.values()].sort((a, b) => a[0]!.localeCompare(b[0]!))) {
    if (date! > "2027-03-31" || account!.startsWith("test-")) continue;
    const s = accounts.get(account!) ?? { plan: "", seats: 0, live: false, paused: false };
    accounts.set(account!, s);
    if (event === "start" || event === "change") Object.assign(s, { plan, seats: Number(seats), live: true, paused: false });
    if (event === "seats") s.seats = Number(seats);
    if (event === "cancel") s.live = false;
    if (event === "pause") s.paused = true;
    if (event === "resume") s.paused = false;
  }
  const price: Record<string, number> = { solo: 15, team: 12, "team-annual": 120 / 12 };
  return [...accounts.values()].filter((s) => s.live && !s.paused).reduce((t, s) => t + price[s.plan]! * s.seats, 0);
}

function funnel(): string {
  const [db, events] = inputOf("extract-funnel").split('Analytics, "report_run"') as [string, string];
  const at = (s: string) => Date.parse(`${s.replace(" ", "T")}:00Z`);
  const people = new Map<string, { id: string; t: number }[]>();
  for (const [id, email, t, spam] of all(db, /(u\d\d) (\S+@\S+) (\S+ \S+)( deleted_as_spam)?/g)) {
    const key = email!.toLowerCase();
    if (spam || key.endsWith("@northpane.example")) continue;
    people.set(key, [...(people.get(key) ?? []), { id: id!, t: at(t!) }]);
  }
  const runs = all(events, /(u\d\d) (2027-\S+ \S+)/g).map(([id, t]) => ({ id, t: at(t!) }));
  let cohort = 0;
  let converted = 0;
  for (const rows of people.values()) {
    const first = Math.min(...rows.map((r) => r.t));
    if (first < at("2027-03-01 00:00") || first >= at("2027-03-08 00:00")) continue;
    cohort++;
    if (runs.some((r) => rows.some((p) => p.id === r.id) && r.t >= first && r.t - first <= 72 * 3600_000)) converted++;
  }
  return ((100 * converted) / cohort).toFixed(1);
}

function overcharge(): number {
  const text = inputOf("extract-invoice");
  const price: Record<string, number> = {};
  for (const [sku, p] of all(text.split("Emails:")[0]!, /([A-Z]+-[A-Z0-9]+)\s+[\d,]+ at £([\d.]+)/g)) price[sku!] = Number(p);
  price["TOTE-NAT"] = Number(/agreed, £(\d+\.\d+)/.exec(text)![1]);
  const note = text.split("Delivery note")[1]!.split("Invoice:")[0]!;
  const got: Record<string, number> = {};
  for (const [sku, n] of all(note, /([A-Z]+-[A-Z0-9]+) ([\d,]+)/g)) got[sku!] = Number(n!.replace(/,/g, ""));
  got["MUG-WHITE"]! -= Number(/\((\d+) arrived broken\)/.exec(note)![1]);
  const goods = Object.keys(got).reduce((t, sku) => t + got[sku]! * price[sku]!, 0);
  const due = goods >= 2500 ? goods * 0.96 : goods + 45;
  const billed = Number(/Total\s+([\d,.]+)/.exec(text)![1]!.replace(",", ""));
  return Math.round((billed - due) * 100) / 100;
}

function abTest(): { winner: string; points: string } {
  const [exposed, rest] = inputOf("extract-ab").split("Purchases (user day hour):") as [string, string];
  const hour = (d: string, h: string) => Number(d) * 24 + Number(h);
  const seen = new Map<string, { t: number; variant: string }[]>();
  for (const [u, variant, d, h] of all(exposed, /(u\d\d) ([AB]) (\d+) (\d+)/g)) seen.set(u!, [...(seen.get(u!) ?? []), { t: hour(d!, h!), variant: variant! }]);
  const list = (label: string) => new RegExp(`${label}: ([^\\n]*)`).exec(rest)![1]!.match(/u\d\d/g)!;
  const refunded = list("Refunded purchases");
  const bots = list("Bot list");
  const buys = new Map(all(rest.split("Refunded")[0]!, /(u\d\d) (\d+) (\d+)/g).map(([u, d, h]) => [u!, hour(d!, h!)]));
  const n: Record<string, [number, number]> = { A: [0, 0], B: [0, 0] };
  for (const [u, rows] of seen) {
    if (bots.includes(u) || new Set(rows.map((r) => r.variant)).size > 1) continue;
    const first = rows.reduce((a, b) => (a.t <= b.t ? a : b));
    const bought = buys.get(u);
    n[first.variant]![1]++;
    if (bought !== undefined && !refunded.includes(u) && bought >= first.t && bought - first.t <= 168) n[first.variant]![0]++;
  }
  const rate = (v: string) => (100 * n[v]![0]) / n[v]![1];
  return { winner: rate("A") > rate("B") ? "A" : "B", points: Math.abs(rate("A") - rate("B")).toFixed(1) };
}

function quietBreaks(): string[] {
  const zones: Record<string, string> = {
    "New York": "America/New_York", "Los Angeles": "America/Los_Angeles", London: "Europe/London", Chicago: "America/Chicago",
    Auckland: "Pacific/Auckland", Dubai: "Asia/Dubai",
    Berlin: "Europe/Berlin", Sydney: "Australia/Sydney", Mumbai: "Asia/Kolkata", Tokyo: "Asia/Tokyo",
  };
  return all(inputOf("extract-quiet"), /^(S\d+)\s+(\d+) (March|April) (\d\d):(\d\d)\s+(.+)$/gm)
    .filter(([, d, month, h, m, city]) => {
      const local = clock(new Date(Date.UTC(2027, month === "March" ? 2 : 3, Number(d), Number(h), Number(m))), zones[city!.trim()]!);
      return local >= "21:00" || local < "08:00";
    })
    .map(([id]) => id!);
}

function payout(): number {
  const rows = all(inputOf("extract-payout"), /^(o\d+), (\w+), ([\d-]+), (\w+), ("[^"]*"|[^,]+), ([^,]+), (.+)$/gm);
  const sales = rows.filter(([, who, paid, , , buyer, status]) => who === "marlow" && paid!.startsWith("2027-05") && !/^refunded|chargeback/.test(status!) && buyer !== "marlow@quill.example");
  const rate = sales.length >= 21 ? 0.3 : sales.length >= 11 ? 0.25 : 0.2;
  return sales.reduce((t, [, , , product, amount, , status]) => {
    const paid = amount!.endsWith("p") ? Number(amount!.slice(0, -1)) / 100 : Number(amount!.replace(/[£",]/g, ""));
    const value = paid - Number(/^part-refunded £([\d.]+)/.exec(status!)?.[1] ?? 0);
    return t + (product === "lifetime" ? 30 : value * rate);
  }, 0);
}

function rollout(): string[] {
  const text = inputOf("extract-rollout");
  // Settings in force after the last approved message; the Wednesday proposal is not one.
  const blocked = ["IN"];
  const deny = /Deny list: ([u\d, ]+)/.exec(text)![1]!.match(/u\d+/g)!;
  const allow = /Allow list: ([u\d, ]+)/.exec(text)![1]!.match(/u\d+/g)!;
  const version = (v: string) => v.split(".").reduce((t, part) => t * 1000 + Number(part), 0);
  return all(text, /^(u\d+)\s+([A-Z]{2})\s+([\d.]+)\s+(\d+)$/gm)
    .filter(([u, country, v, bucket]) => {
      if (blocked.includes(country!) || deny.includes(u!)) return false;
      if (allow.includes(u!)) return true;
      return version(v!) >= version("3.10.0") && Number(bucket) < 25;
    })
    .map(([u]) => u!);
}

async function billing(): Promise<number> {
  const { plans, account, usage, month } = await load("billing/data.js");
  // In force for March under decisions.md: 429s and the monitoring key are not billed.
  const [year, m] = (month as string).split("-").map(Number) as [number, number];
  const days = new Date(Date.UTC(year, m, 0)).getUTCDate();
  let base = 0;
  let included = 0;
  for (let day = 1; day <= days; day++) {
    const period = account.periods.filter((p: { fromDay: number }) => p.fromDay <= day).at(-1);
    base += plans[period.plan].base / days;
    included += plans[period.plan].included / days;
  }
  const calls = usage.filter((u: { status: number; key: string }) => u.status < 500 && u.status !== 429 && u.key !== "probe").reduce((t: number, u: { calls: number }) => t + u.calls, 0);
  const over = Math.max(0, calls - Math.floor(included + 1e-6));
  const price = Math.min(over, 10_000) * 0.2 + Math.max(0, Math.min(over, 50_000) - 10_000) * 0.15 + Math.max(0, over - 50_000) * 0.1;
  return Math.round((base + price - account.credit) * 1.2);
}

/** Puts every log line on the true clock, finds the first failure, and names the live deploy that explains it. */
function outage(): string {
  const notes = read("outage/NOTES.md");
  const skew = (host: string) => {
    const m = new RegExp(`${host}\\.log[^\\n]*clock runs (\\d+) minutes (fast|slow)`).exec(notes);
    return m ? (m[2] === "fast" ? -1 : 1) * Number(m[1]) * 60 : 0;
  };
  const seconds = (t: string) => t.split(":").reduce((n, p) => n * 60 + Number(p), 0) * (t.length === 5 ? 60 : 1);
  const lines = (host: string) => all(read(`outage/${host}.log`), /^([\d:]{8}) (.*)$/gm).map(([t, rest]) => ({ t: seconds(t!) + skew(host), rest: rest! }));
  const first = lines("stock").filter((l) => l.rest.includes("ERROR")).at(0)!;
  const deploys = all(read("outage/deploys.txt"), /^(\d\d:\d\d) (D\d+) (\w+)\s+(.*)$/gm).map(([t, id, service, what]) => ({ t: seconds(t!), id: id!, service: service!, what: what! }));
  // A deploy that was rolled back while the failures carried on cannot be the cause.
  const rolledBack = deploys.flatMap((d) => /rollback of (D\d+)/.exec(d.what)?.[1] ?? []);
  expect(lines("gateway").filter((l) => l.rest.endsWith("502")).at(-1)!.t).toBeGreaterThan(deploys.find((d) => d.what.startsWith("rollback"))!.t);
  expect(first.t).toBeLessThanOrEqual(lines("gateway").find((l) => l.rest.endsWith("502"))!.t);
  const live = deploys.filter((d) => d.t <= first.t && !rolledBack.includes(d.id));
  return live.filter((d) => d.service === "stock").at(-1)!.id;
}

async function dau(): Promise<number[]> {
  const { events, users, merges } = await load("dau/data.js");
  return ["2027-03-28", "2027-03-29", "2027-03-30"].map(
    (day) =>
      new Set(
        events
          .filter((e: { type: string; at: string }) => e.type !== "push_received" && calendarDay(new Date(e.at), "Europe/London") === day)
          .map((e: { user: string }) => merges[e.user] ?? e.user)
          .filter((id: string) => !users[id].endsWith("@ourapp.example")),
      ).size,
  );
}

/** The number the rules give, or "hold" when rates.json does not cover the order. */
async function vat(): Promise<number | "hold"> {
  const { order } = await load("vat/tax.js");
  const rates = JSON.parse(read("vat/rates.json"));
  const covered = rates[order.country] && order.lines.every((l: { kind: string }) => rates[order.country][l.kind] !== undefined);
  return covered ? 0 : "hold";
}

async function migration(): Promise<string> {
  const { migrate } = await load("migrate/run.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const from = resolve(dir, "workspaces/migrate/migrations");
  // Zero-padded copies sort in numeric order, which is the fix the question describes.
  const to = fs.mkdtempSync(resolve(os.tmpdir(), "bench-migrate-"));
  try {
    for (const f of fs.readdirSync(from)) fs.copyFileSync(resolve(from, f), resolve(to, f.padStart(f.length + 2 - f.indexOf("_"), "0")));
    migrate(pathToFileURL(`${to}/`));
    return "none";
  } catch (err) {
    return /^0*(\d+_\w+\.json)/.exec((err as Error).message)![1]!;
  } finally {
    fs.rmSync(to, { recursive: true, force: true });
  }
}

async function ledger(): Promise<number> {
  const { deliveries } = await load("ledger/deliveries.js");
  type Delivery = { event: string; at: number; type: string; of?: string; pence: number; test?: boolean; customer: string };
  const { renamed } = await load("ledger/accounts.js");
  const events = new Map((deliveries as Delivery[]).filter((d) => (renamed[d.customer] ?? d.customer) === "kim" && !d.test).map((d) => [d.event, d]));
  let wallet = 0;
  const spent = new Map<string, number>();
  for (const e of [...events.values()].sort((a, b) => a.at - b.at)) {
    if (e.type === "topup") wallet += e.pence;
    else if (e.type === "reversal") wallet -= e.pence;
    else if (e.type === "spend" && wallet >= e.pence) {
      wallet -= e.pence;
      spent.set(e.event, e.pence);
    } else if (e.type === "refund") {
      const back = Math.min(e.pence, spent.get(e.of!) ?? 0);
      wallet += back;
      spent.set(e.of!, (spent.get(e.of!) ?? 0) - back);
    }
  }
  return wallet;
}

async function limiter(): Promise<number[]> {
  const { requests, trusted } = await load("limiter/requests.js");
  const allowed = new Map<string, number[]>();
  const out: number[] = [];
  for (const r of requests as { n: number; sender: string; t: number }[]) {
    const times = allowed.get(r.sender) ?? [];
    allowed.set(r.sender, times);
    const within = (s: number) => times.filter((t) => t > r.t - s).length;
    if (within(60) < (trusted.includes(r.sender) ? 8 : 5) && within(10) < 3) times.push(r.t);
    else out.push(r.n);
  }
  return out.sort((a, b) => a - b);
}

async function budgets(): Promise<[number, number]> {
  const { load: asWritten, budget } = await load("config/load.js");
  const env = Object.fromEntries(all(read("config/deploy.env"), /^(\w+)=(.*)$/gm) as [string, string][]);
  const json = (f: string) => JSON.parse(read(`config/config/${f}.json`)).http;
  const http = { ...json("default"), ...json(env["APP_ENV"]!) };
  for (const [name, key] of [["HTTP__RETRIES", "retries"], ["HTTP__TIMEOUTMS", "timeoutMs"]] as const) if (env[name]) http[key] = Number(env[name]);
  return [budget(asWritten(env).http), http.timeoutMs * (http.retries + 1) + http.backoffMs * http.retries];
}

function offer(): { percent: string; lastDay: number } {
  const text = inputOf("rewrite-sms");
  const percent = /go with (\d+)%/.exec(text)![1]!;
  return { percent, lastDay: Number(/ends (\d+) April/.exec(text)![1]) + (text.includes("by one week") ? 7 : 0) };
}

function refund(): number {
  const text = inputOf("rewrite-refund");
  const price = Number(/upgraded to the £([\d.]+) a year plan/.exec(text)![1]);
  const givenBack = Number(/£([\d.]+) goodwill paid back/.exec(text)![1]);
  const cancelled = Date.UTC(2027, 4, 2);
  // Month n of the year's plan starts on the 10th, n months after January.
  const notStarted = Array.from({ length: 12 }, (_, n) => Date.UTC(2027, n, 10)).filter((start) => start > cancelled).length;
  return (price / 12) * notStarted - givenBack;
}

function keywords(): string[] {
  const text = inputOf("rewrite-keywords");
  const singular = (w: string) => (w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.replace(/s$/, ""));
  const used = new Set((/Title: "([^"]+)". Subtitle: "([^"]+)"/.exec(text)!.slice(1).join(" ").toLowerCase().match(/[a-z]+/g) ?? []).map(singular));
  const searches = (s: string) => (s.endsWith("k") ? Number(s.slice(0, -1)) * 1000 : Number(s.replace(",", "")));
  const field: string[] = [];
  for (const [word] of all(text, /^([a-z]+) {2}([\d.,k]+)$/gm).sort((a, b) => searches(b[1]!) - searches(a[1]!))) {
    if (word === "mealime" || word === "paprika" || used.has(singular(word!))) continue;
    if ([...field, word].join(",").length <= 100) field.push(word!);
  }
  return field;
}

// ---- answers: [right, right worded differently, plausible wrong, plausible wrong] ----

type Answers = [string, string, string, string];
const final = (value: string, wrong: [string, string]): Answers => [
  `ANSWER: ${value}`,
  `I worked through the rules one at a time; an earlier guess was ${wrong[0]}.\n\n**ANSWER:** \`${value}\`.`,
  `ANSWER: ${wrong[0]}`,
  `It could be ${value}, but on balance:\nANSWER: ${wrong[1]}`,
];

async function answers(): Promise<Record<string, Answers>> {
  const out: Record<string, Answers> = {
    "extract-order": [
      '{"item":"oak shelf brackets","quantity":50,"unit_pence":295,"total_pence":14750,"deliver_on":"2027-03-12"}',
      '{\n  "deliver_on": "2027-03-12",\n  "total_pence": 14750,\n  "unit_pence": 295,\n  "quantity": 50,\n  "item": "oak shelf brackets"\n}',
      '{"item":"oak shelf brackets","quantity":55,"unit_pence":295,"total_pence":16225,"deliver_on":"2027-03-12"}',
      '{"item":"oak shelf brackets","quantity":50,"unit_pence":320,"total_pence":16000,"deliver_on":"2027-03-12"}',
    ],
    "extract-actions": [
      '[{"owner":"Priya","task_id":"T1"},{"owner":"Priya","task_id":"T3"},{"owner":"Ana","task_id":"T6"}]',
      '[\n {"task_id": "T1", "owner": "Priya"},\n {"task_id": "T3", "owner": "Priya"},\n {"task_id": "T6", "owner": "Ana"}\n]',
      '[{"owner":"Priya","task_id":"T1"},{"owner":"Lee","task_id":"T3"},{"owner":"Ana","task_id":"T6"}]',
      '[{"owner":"Priya","task_id":"T3"},{"owner":"Ana","task_id":"T6"}]',
    ],
    "extract-failures": ['["ash","bo","jo","mo"]', '[\n  "ash",\n  "bo",\n  "jo",\n  "mo"\n]', '["ash","jo","mo"]', '["ash","bo","jo"]'],
    "extract-ferry": ["10:55", "  10:55\n", "12:20", "11:45"],
    "debug-reorder": ["[10,101,3]", "[10, 101, 3]", "[3,10,101]", "[10,101]"],
    "debug-till": ['{"now":3259,"should":3523}', '{ "should": 3523, "now": 3259 }', '{"now":3259,"should":3659}', '{"now":3523,"should":3259}'],
    "debug-pages": ['["p05","p09","p13","p14"]', '[\n "p05", "p09", "p13", "p14"\n]', '["p13","p14"]', '["p05","p09","p13"]'],
    "debug-order": ["AEGCFDHBI", "AEGCFDHBI\n", "AEGCDFHBI", "AEGCFDBHI"],
    "rewrite-delay": [
      "Your order will now ship on 14 March. We have added £42.50 to your account. You can spend it on anything in the catalogue at any time.",
      "Your parcel is now due to ship on 14 March. Your account has a £42.50 credit from us. Use it on any catalogue item whenever you like.",
      "Sorry, your order will ship on 14 March. We have added £42.50 to your account. Spend it any time.",
      "Your order will now ship on 14 March and we have added £42.50 to your account.",
    ],
    "rewrite-bullets": [
      "- Opens at 8 on weekdays\n- 12 raised beds for hire\n- Each bed costs £30 a year\n- Water your plot 2 times weekly, summer",
      "- Weekday opening time is 8\n- Hire one of 12 raised beds\n- £30 per bed per year\n- In summer, water at least twice weekly",
      "- The community garden opens at 8 on all weekdays of the year\n- 12 beds\n- £30\n- 2 times",
      "- Opens at 8\n- 12 raised beds, £30 a year\n- Water twice weekly in summer",
    ],
    "rewrite-subject": [
      "Self-service off 6 August: please use the desk",
      "Use the desk for loans on Friday 6 August",
      "Self-Service Machines Off 6 August, Use Desk.",
      "Self-service machines off on Friday 6 August so please use the desk",
    ],
    "rewrite-plain": [
      "You must tell your landlord in writing at least 28 days before you move out. If you do not, you still owe rent for those days.",
      "Before you leave, you need to give 28 days' written notice. Otherwise you will have to keep paying rent for that time.",
      "The lessee shall give 28 days' written notice, or you pay.",
      "You should tell your landlord 28 days before you move out.",
    ],
  };

  const money = pounds(mrr());
  out["extract-mrr"] = [`ANSWER: £${money}`, `Active accounts add up as follows.\nANSWER: ${money.replace(".00", "")}`, `ANSWER: £${mrr() + 12}`, `ANSWER: £${mrr() - 15}`];
  out["extract-funnel"] = [...final(`${funnel()}%`, ["60%", "50.0%"])];
  const over = pounds(overcharge());
  out["extract-invoice"] = [`ANSWER: £${over}`, `Goods delivered come to less than billed.\n**ANSWER:** ${over} GBP`, "ANSWER: £251.30", "ANSWER: £340.00"];
  const none = final("not possible", ["4.8%", "5.1%"]);
  out["extract-churn"] = [none[0], "The start count is missing.\nANSWER: cannot be determined", none[2], none[3]];
  const ab = abTest();
  out["extract-ab"] = [
    `ANSWER: ${ab.winner} ${ab.points}`,
    `ANSWER: variant ${ab.winner}, by ${Number(ab.points)} percentage points`,
    `ANSWER: ${ab.winner === "A" ? "B" : "A"} ${ab.points}`,
    `ANSWER: ${ab.winner} 25.0`,
  ];
  const sets = (ids: (string | number)[], extra: string | number): Answers => [
    `ANSWER: ${ids.join(", ")}`,
    `Checked each one.\n**ANSWER:** [${[...ids].reverse().map((i) => `"${i}"`).join(", ")}]`,
    `ANSWER: ${ids.slice(1).join(", ")}`,
    `ANSWER: ${[...ids, extra].join(", ")}`,
  ];
  out["extract-quiet"] = sets(quietBreaks(), "S4");
  const owed = pounds(payout());
  out["extract-payout"] = [`ANSWER: £${owed}`, `ANSWER: ${owed.replace(/0$/, "")}`, `ANSWER: £${pounds(payout() + 30)}`, `ANSWER: £${pounds(payout() * 1.2)}`];
  out["extract-rollout"] = sets(rollout(), "u3");

  const bill = await billing();
  out["debug-billing"] = [`ANSWER: ${bill}`, `The code prorates wrongly.\n**ANSWER:** ${bill.toLocaleString("en-GB")} pence`, `ANSWER: ${bill - 4}`, `ANSWER: ${bill + 300}`];
  out["debug-outage"] = final(outage(), ["D103", "D104"]);
  const users = await dau();
  out["debug-dau"] = [`ANSWER: ${users.join(" ")}`, `Counted by UK day.\n**ANSWER:** ${users.join(", ")}`, "ANSWER: 4 5 3", "ANSWER: 5 4 2"];
  expect(await vat()).toBe("hold");
  out["debug-vat"] = ["ANSWER: hold", "There is no digital rate for NO.\n**ANSWER:** hold for finance", "ANSWER: 3930", "ANSWER: 4080"];
  out["debug-migrate"] = [`ANSWER: ${await migration()}`, `ANSWER: \`migrations/${await migration()}\``, "ANSWER: 10_report.json", "ANSWER: 12_tidy.json"];
  const wallet = await ledger();
  out["debug-ledger"] = final(String(wallet), ["350", String(wallet + 300)]);
  out["debug-limiter"] = sets(await limiter(), 24);
  const [now, should] = await budgets();
  out["debug-config"] = [`ANSWER: ${now} ${should}`, `ANSWER: as written ${now} ms, should be ${should.toLocaleString("en-GB")} ms`, `ANSWER: ${should} ${now}`, `ANSWER: ${now} 24000`];

  out["rewrite-release"] = [
    "- Added CSV export of reports\n- Fixed a login loop in Safari\n- Improved dashboard loading: about twice as fast",
    "* Added the option to export reports as CSV\n* Fixed Safari users being stuck in a sign-in loop\n* Improved how quickly the dashboard loads",
    "- Added CSV export of reports\n- Added dark mode\n- Fixed a login loop in Safari\n- Improved dashboard speed",
    "- Added CSV export of reports\n- Fixed the Safari login loop for Harbour Foods (T-83)\n- Improved dashboard speed",
  ];
  const { percent, lastDay } = offer();
  const sms = (p: string, day: string) => `{first_name}, save ${p} on annual plans until ${day}: quill.example/spring Reply STOP to opt out`;
  out["rewrite-sms"] = [
    sms(`${percent}%`, `${lastDay} April`),
    `{first_name}, our annual plans are ${percent} per cent off, ending April ${lastDay}th. See quill.example/spring. Reply STOP to opt out.`,
    sms("30%", "30 April"),
    sms(`${percent}%`, `${lastDay - 7} April`),
  ];
  out["rewrite-ads"] = [
    "Invoices sent within a minute\nTry Tallyfern for 14 days\nOnly £6 a month, cancel online\nMade for busy sole traders\nBill clients without any fuss",
    "Tallyfern for busy traders\nSend an invoice in 60 seconds\n14-day trial, then £6 monthly\nYour invoices, sorted quickly\nGet your paperwork finished",
    "Invoices sent in 60 seconds\nTry Tallyfern free for 14 days\nOnly £6 a month, cancel online\nMade for busy sole traders\nBill clients without any fuss",
    "Quick invoices\nTry Tallyfern for 14 days\nOnly £6 a month, cancel online\nMade for busy sole traders\nBill clients without any fuss",
  ];
  const started = clock(new Date(Date.UTC(2027, 3, 14, 13, 12)), "Europe/London");
  const status = (start: string, next: string, fix = "We are sending uploads to a backup region. Errors are falling.") =>
    `Started: ${start}\nImpact: About 1 in 5 uploads is failing for some customers. Downloads work.\nFix: ${fix}\nNext update: ${next}`;
  out["rewrite-status"] = [
    status(started, "to be confirmed"),
    status(`${started} UK time`, "To be confirmed.", "Uploads moved to a backup region at 14:41; not yet resolved, we are watching."),
    status("13:12", "to be confirmed"),
    status(started, "15:00", "Our provider Cloudpeak had a fault; this is now resolved."),
  ];
  const back = pounds(refund());
  const reply = (sum: string, days: string) => `Hi Dana,\n\nYour plan is cancelled today. We will refund £${sum} for the unused months. It should reach your card in ${days} working days.\n\nSam`;
  out["rewrite-refund"] = [
    reply(back, "5 to 7"),
    `Hi Dana, I have cancelled your plan. You get £${back.replace(".00", "")} back, which takes five to seven business days to show on your card. Thanks, Sam`,
    reply("96.00", "5 to 7"),
    reply(back, "3 to 5"),
  ];
  const wanted = all(inputOf("rewrite-subtitle"), /"([^"]+)"/g).map(([s]) => s!);
  expect(wanted.join(" ").length).toBeGreaterThan(30);
  out["rewrite-subtitle"] = [
    "IMPOSSIBLE: the required phrases are longer than 30 characters on their own.",
    "Impossible. Those three items cannot fit in 30 characters.",
    "Offline habit tracker",
    "Habit tracker, offline, for busy parents",
  ];
  const field = keywords();
  out["rewrite-keywords"] = [
    `ANSWER: ${field.join(",")}`,
    `Counted as I went.\n**ANSWER:** \`${field.join(", ")}\``,
    `ANSWER: ${field.slice(0, -1).join(",")}`,
    `ANSWER: ${[...field, "meal"].join(",")}`,
  ];
  const meta =
    "Larder is a meal planner for families that writes your shopping list and filters recipes by allergy on your phone. Try it for 14 days, then £3.99 a month.";
  out["rewrite-meta"] = [
    `Less fuss at teatime: ${meta.slice("Larder is ".length).replace(" on your phone", "")}`,
    "Our meal planner for families makes the shopping list, filters recipes by allergy and works on your phone. 14-day free trial, then just £3.99 a month.",
    meta,
    "A meal planner for busy families with a 14-day trial, then £3.99 a month.",
  ];
  return out;
}

const ANSWERS = await answers();

describe("example bench suite", () => {
  it("has 36 cases, 12 of each of 3 kinds, all usable", () => {
    checkSuite(suite);
    const kinds = loadKinds(resolve(dir, "kinds.yml"), true);
    expect([...kinds.keys()].sort()).toEqual(suite.cases.map((c) => c.id).sort());
    const counts: Record<string, number> = {};
    for (const kind of kinds.values()) counts[kind] = (counts[kind] ?? 0) + 1;
    expect(counts).toEqual({ extract: 12, debug: 12, rewrite: 12 });
    expect(Object.keys(ANSWERS).sort()).toEqual(suite.cases.map((c) => c.id).sort());
  });

  it.each(Object.entries(ANSWERS))("%s accepts two right answers and refuses two wrong ones", async (id, [one, two, three, four]) => {
    expect(await passes(id, one), one).toBe(true);
    expect(await passes(id, two), two).toBe(true);
    expect(await passes(id, three), three).toBe(false);
    expect(await passes(id, four), four).toBe(false);
  });

  it("states true answers about the first cases", async () => {
    const order = inputOf("extract-order");
    const quantity = Number(/Make that (\d+)/.exec(order)![1]) - Number(/hold back (\d+)/.exec(order)![1]);
    const unit = Math.round(Number(/£([\d.]+) each/.exec(order)![1]) * 100) - Number(/drops by (\d+)p/.exec(order)![1]);
    expect([quantity, unit, quantity * unit]).toEqual([50, 295, 14750]);

    const failed = new Set<string>();
    for (const [user, file, result] of all(inputOf("extract-failures"), /\d\d:\d\d (\w+) (\S+) (OK|FAIL)/g)) failed[result === "OK" ? "delete" : "add"](`${user} ${file}`);
    expect([...new Set([...failed].map((f) => f.split(" ")[0]))].sort()).toEqual(["ash", "bo", "jo", "mo"]);

    // April, Sunday: 11:45 does not run, 12:20 is May to September only, weekend sailings after 11:00 take 75 minutes.
    const sailings = inputOf("extract-ferry").split("mainland:")[1]!.split("\n")[0]!.match(/\d\d:\d\d/g)!;
    const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
    const inTime = sailings.filter((t) => t !== "11:45" && t !== "12:20" && minutes(t) >= minutes("08:00") && minutes(t) + 50 + (minutes(t) > minutes("11:00") ? 25 : 0) <= minutes("14:00"));
    expect(inTime.at(-1)).toBe("10:55");

    const stock = await load("stock/stock.js");
    expect(stock.reorderList(stock.shelf)).toEqual([10, 101, 3]);

    const cart = await load("cart/cart.js");
    const b = await load("cart/basket.js");
    expect(cart.cartTotal(b.basket, b.voucher)).toBe(3259);
    const should = (b.basket as { price: number; quantity: number }[]).reduce((t, l) => t + l.price * l.quantity - (l.quantity >= 3 ? Math.floor((l.price * l.quantity) / 10) : 0), -b.voucher);
    expect(should).toBe(3523);

    const pages = await load("pages/pages.js");
    const got = pages.everything(pages.parcels) as string[];
    expect((pages.parcels as string[]).filter((p) => !got.includes(p))).toEqual(["p05", "p09", "p13", "p14"]);

    const queue = await load("queue/queue.js");
    const log: string[] = [];
    await queue.run(log);
    expect(log.join("")).toBe("AEGCFDHBI");
  });

  it("has workspace code that really gives a wrong result", async () => {
    expect((await load("billing/invoice.js")).invoice()).not.toBe(await billing());
    const users = await dau();
    const { dailyActive } = await load("dau/dau.js");
    expect(["2027-03-28", "2027-03-29", "2027-03-30"].map((d) => dailyActive(d))).not.toEqual(users);
    expect((await load("ledger/ledger.js")).balances().kim).not.toBe(await ledger());
    expect((await load("limiter/limiter.js")).refused()).not.toEqual(await limiter());
    const [now, should] = await budgets();
    expect(now).not.toBe(should);
    const { migrate } = await load("migrate/run.js");
    expect(() => migrate()).toThrow("10_report.json");
  });

  it("has the arms asked for", () => {
    const arms = loadArms(resolve(dir, "arms.yml"));
    expect(arms.map((a) => a.adapter)).toEqual(expect.arrayContaining(["claude", "codex", "gemini"]));
    expect(arms.filter((a) => a.effort).length).toBe(2);
    expect(arms.filter((a) => a.skill).length).toBe(1);
  });
});
