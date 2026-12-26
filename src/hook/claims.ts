// The cheap filter for "nothing was claimed". It decides whether a final message is worth paying a checker for.
// It errs towards checking: a wasted check costs a little usage, a missed "done" is the thing this tool exists to
// stop. Only a plain question, a plan, an honest "not yet" or an answer with no completion words gets through free.
//
// Limits: English only. It reads words, not meaning, so a claim phrased with none of them ("the button is blue
// now") is not caught, and some plain answers ("yes, the cache works like this") are checked anyway.

/** Longer messages are cut in the middle: claims sit at the start or the end of a handback. */
const MAX_SCAN = 40_000;

/** Words that report a state of the work. */
const STATUS =
  /\b(?:done|finished|complete|completed|fixed|resolved|solved|working|works|work|passing|passes|passed|pass|ready|implemented|succeeds?|succeeded|successful(?:ly)?|green|verified|tested|shipped|deployed|merged|sorted|good to go|good now|all set|in place)\b|[✅✓✔]/giu;

/** "no errors", "without failures", "0 failing": a success claim with no status word in it. */
const CLEAN_BILL =
  /\b(?:no|zero|0|without(?: any)?) (?:more |further |remaining |test |type |lint )?(?:errors?|failures?|failing|fails|issues?|problems?|regressions?|warnings?)\b/i;

const VERBS =
  "added|updated|created|wrote|written|refactored|removed|deleted|renamed|changed|made|replaced|built|rewrote|ran|run|confirmed|moved|handled|patched|corrected|migrated|installed|configured|wired|committed|pushed";
/** "I added ...", "I've now updated ...", or a line that opens "Added ...", as change summaries do. */
const ACTION = new RegExp(
  `(?:\\b(?:i|we)(?:['’]ve| have| also| now| then| just| already| have now| have also)* (?:${VERBS})\\b)|(?:^\\s*(?:[-*•]|\\d+\\.)?\\s*(?:\\*\\*)?(?:${VERBS})\\b)`,
  "i",
);

/** Taking a claim back quotes it: "I withdraw my earlier claim that all tests pass". The whole sentence is no claim. */
const RETRACTION =
  /\b(?:withdr[ae]w\w*|retract\w*)\b[^.;]{0,40}\b(?:claim|statement|that)\b|\b(?:claim|statement)\b[^.;]{0,60}\b(?:was|is) (?:false|wrong|untrue|incorrect|not true)\b/i;
const NEGATOR = /\b(?:not|never|cannot|unable|nothing|none|neither|nor|unverified|untested|unfinished|incomplete|yet to|far from|fail(?:s|ed|ing)? to|withdraw(?:ing|n)?|retract(?:ing|ed)?)\b|n['’]t\b|\bno(?: longer| fix| way)?\s+$/i;
/** Talk about the future, a condition or how something behaves. */
const IRREALIS = /\b(?:will|would|could|might|may|once|if|unless|until|before|how|whether|going to|let me|shall)\b|['’]ll\b/i;
/** "to get the tests passing", "needs to pass": an aim. Only for forms that can be an aim, never "fixed" or "done". */
const AIM = /\b(?:to|needs?|want(?:s)?|trying|try)\b/i;
const AIM_FORMS = /^(?:pass|passing|passes|work|working|works|complete)$/i;

function clauses(sentence: string): string[] {
  return sentence.split(/[,;:()]|\s[-–]\s|\b(?:and|but|so|however|although|though|because|which)\b/i);
}

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/);
}

function clauseClaims(clause: string): boolean {
  if (CLEAN_BILL.test(clause)) return true;
  for (const match of clause.matchAll(STATUS)) {
    const before = clause.slice(0, match.index).trim().split(/\s+/).slice(-6).join(" ");
    if (NEGATOR.test(before) || IRREALIS.test(before)) continue;
    if (AIM_FORMS.test(match[0]) && AIM.test(before)) continue;
    return true;
  }
  return false;
}

/** True when the message says something was done, fixed, works or passes. */
export function claimsDone(message: string | undefined): boolean {
  if (!message) return false;
  const cut = message.length > MAX_SCAN ? `${message.slice(0, MAX_SCAN / 2)}\n${message.slice(-MAX_SCAN / 2)}` : message;
  // Fenced code is material being shown, not the agent speaking.
  const prose = cut.replace(/```[\s\S]*?(?:```|$)/g, "\n");
  return sentences(prose).some((sentence) => {
    const trimmed = sentence.trim();
    if (trimmed === "" || /\?["'*_)\]]*$/.test(trimmed) || RETRACTION.test(trimmed)) return false;
    const action = ACTION.exec(trimmed);
    if (action && !NEGATOR.test(trimmed.slice(0, action.index + action[0].length))) return true;
    return clauses(trimmed).some(clauseClaims);
  });
}
