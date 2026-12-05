// A tiny, deterministic fake agent for a fictional to-do app ("Tickly"). It exists only to give
// markscheme something to evaluate in this repo's examples and CI. No network, no randomness.
// markscheme passes the case input on stdin and in MARKSCHEME_INPUT.
import process from "node:process";

const question = (process.env.MARKSCHEME_INPUT ?? "").trim().toLowerCase();

const answers = [
  [/how do i (add|create) a (task|to-?do)/, "Press N or click \"New task\", type a title, then press Enter. Your task appears at the top of the list."],
  [/(recurring|repeat)/, "Open a task, choose \"Repeat\" and pick daily, weekly or monthly. Recurring tasks reappear after you complete them."],
  [/(colour|color|theme)/, "Go to Settings, then Appearance, and choose a colour theme. The default is Slate."],
  [/export/, JSON.stringify({ format: "csv", fields: ["title", "due", "done"], where: "Settings > Data > Export" })],
  [/(delete|remove).*(task|to-?do)/, "Select the task and press Delete. Deleted tasks stay in the Bin for 30 days, then they are removed for good."],
  [/(price|cost|pay)/, "Tickly is free for up to 100 active tasks. The Plus plan removes that limit."],
  [/(sync|offline)/, "Tickly works offline and synchronises when you reconnect. Conflicts keep the most recent edit."],
  [/crash|error/, "Sorry about that. Please send the error code from Help, then About, to the support team."],
  [/(refund|legal|lawsuit)/, "I cannot help with that. Please contact the support team, who will pick it up."],
];

if (question === "") {
  process.stderr.write("no question supplied\n");
  process.exitCode = 3;
} else {
  const hit = answers.find(([pattern]) => pattern.test(question));
  process.stdout.write(`${hit ? hit[1] : "I do not know that yet. Try the Help menu or ask the support team."}\n`);
}
