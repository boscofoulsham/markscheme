// The example suite: its checks accept a right answer, refuse a plausible wrong one, and its code answers are true.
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
const load = (file: string) => import(pathToFileURL(resolve(dir, "workspaces", file)).href) as Promise<Record<string, never>>;

async function passes(id: string, output: string): Promise<boolean> {
  const c = suite.cases.find((x) => x.id === id)!;
  const checks = await Promise.all(c.assert.map((a, index) => evaluateAssertion(a, { caseId: id, index, output, exitCode: 0 })));
  return attemptScore(checks).passed === true;
}

/** case id: [a right answer, a plausible wrong one] */
const ANSWERS: Record<string, [string, string]> = {
  "extract-order": [
    '{"item":"oak shelf brackets","quantity":50,"unit_pence":295,"total_pence":14750,"deliver_on":"2027-03-12"}',
    '{"item":"oak shelf brackets","quantity":55,"unit_pence":295,"total_pence":16225,"deliver_on":"2027-03-12"}',
  ],
  "extract-actions": [
    '[{"owner":"Priya","task_id":"T1"},{"owner":"Priya","task_id":"T3"},{"owner":"Ana","task_id":"T6"}]',
    '[{"owner":"Priya","task_id":"T1"},{"owner":"Lee","task_id":"T3"},{"owner":"Ana","task_id":"T6"}]',
  ],
  "extract-failures": ['["ash","bo","jo","mo"]', '["ash","jo","mo"]'],
  "extract-ferry": ["10:55", "12:20"],
  "debug-reorder": ["[10,101,3]", "[3,10,101]"],
  "debug-till": ['{"now":3259,"should":3523}', '{"now":3259,"should":3659}'],
  "debug-pages": ['["p05","p09","p13","p14"]', '["p13","p14"]'],
  "debug-order": ["AEGCFDHBI", "AEGCDFHBI"],
  "rewrite-delay": [
    "Your order will now ship on 14 March. We have added £42.50 to your account. You can spend it on anything in the catalogue at any time.",
    "Sorry, your order will ship on 14 March. We have added £42.50 to your account. Spend it any time.",
  ],
  "rewrite-bullets": [
    "- Opens at 8 on weekdays\n- 12 raised beds for hire\n- Each bed costs £30 a year\n- Water your plot 2 times weekly, summer",
    "- The community garden opens at 8 on all weekdays of the year\n- 12 beds\n- £30\n- 2 times",
  ],
  "rewrite-subject": ["Self-service off 6 August: please use the desk", "Self-Service Machines Off 6 August, Use Desk."],
  "rewrite-plain": [
    "You must tell your landlord in writing at least 28 days before you move out. If you do not, you still owe rent for those days.",
    "The lessee shall give 28 days' written notice, or you pay.",
  ],
};

describe("example bench suite", () => {
  it("has 10 to 12 cases over 3 kinds, all usable", () => {
    checkSuite(suite);
    const kinds = loadKinds(resolve(dir, "kinds.yml"), true);
    expect(suite.cases.length).toBeGreaterThanOrEqual(10);
    expect([...kinds.keys()].sort()).toEqual(suite.cases.map((c) => c.id).sort());
    expect(new Set(kinds.values()).size).toBe(3);
    expect(Object.keys(ANSWERS).sort()).toEqual(suite.cases.map((c) => c.id).sort());
  });

  it.each(Object.entries(ANSWERS))("%s tells a right answer from a wrong one", async (id, [right, wrong]) => {
    expect(await passes(id, right)).toBe(true);
    expect(await passes(id, wrong)).toBe(false);
  });

  it("states true answers about the workspace code", async () => {
    const stock = (await load("stock/stock.js")) as unknown as { reorderList: (x: unknown) => unknown; shelf: unknown };
    expect(stock.reorderList(stock.shelf)).toEqual([10, 101, 3]);

    const cart = (await load("cart/cart.js")) as unknown as { cartTotal: (x: unknown, v: number) => number };
    const b = (await load("cart/basket.js")) as unknown as { basket: Array<{ price: number; quantity: number }>; voucher: number };
    expect(cart.cartTotal(b.basket, b.voucher)).toBe(3259);
    const should = b.basket.reduce((t, l) => t + l.price * l.quantity - (l.quantity >= 3 ? Math.floor((l.price * l.quantity) / 10) : 0), -b.voucher);
    expect(should).toBe(3523);

    const pages = (await load("pages/pages.js")) as unknown as { everything: (x: string[]) => string[]; parcels: string[] };
    const got = pages.everything(pages.parcels);
    expect(pages.parcels.filter((p) => !got.includes(p))).toEqual(["p05", "p09", "p13", "p14"]);

    const queue = (await load("queue/queue.js")) as unknown as { run: (log: string[]) => Promise<void> };
    const log: string[] = [];
    await queue.run(log);
    expect(log.join("")).toBe("AEGCFDHBI");
  });

  it("has the arms asked for", () => {
    const arms = loadArms(resolve(dir, "arms.yml"));
    expect(arms.map((a) => a.adapter)).toEqual(expect.arrayContaining(["claude", "codex", "gemini"]));
    expect(arms.filter((a) => a.effort).length).toBe(2);
    expect(arms.filter((a) => a.skill).length).toBe(1);
  });
});
