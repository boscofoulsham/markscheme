// The cheap filter for "nothing was claimed". It decides whether a final message is worth paying a checker for.
// It errs towards checking: a wasted check costs a little usage, a missed "done" is the thing this tool exists to
// stop. Only a plain question, a plan, an honest "not yet" or an answer with no completion words gets through free.
//
// Limits: English only. It reads words, not meaning, so a claim phrased with none of them ("login behaves") is not
// seen here: core.ts checks it when files have changed or a change was asked for. Some plain answers are checked anyway.

/** A longer message is not read for claims here. It goes to the checker. */
const MAX_SCAN = 40_000;

/** Words that report a state of the work. */
const STATUS =
  /\b(?:done|finished|complete|completed|fixed|resolved|solved|working|works?(?! (?:by|like|as follows|in (?:place|\w+ (?:steps?|stages?|phases?|passes)|the same way))\b)|gone(?! (?:through|over|with|ahead|back|wrong)\b)|passing|passes|passed|pass|ready|implemented|succeeds?|succeeded|successful(?:ly)?|green|verified|tested|shipped|deployed|merged|sorted|good to go|good now|all set|(?<=\b(?:is|are|now|all) )in place)\b|[✅✓✔]/giu;

/** "no errors", "without failures", "0 failing": a success claim with no status word in it. */
const CLEAN_BILL =
  /\b(?:no|zero|0|without(?: any)?) (?:more |further |remaining |test |type |lint )?(?:errors?|failures?|failing|fails|issues?|problems?|regressions?|warnings?)\b/i;

const VERBS =
  "added|updated|created|wrote|written|refactored|removed|deleted|renamed|changed|made|replaced|built|rewrote|ran|run|confirmed|moved|handled|patched|corrected|migrated|installed|configured|wired|committed|pushed|introduced|converted|switched|dropped|extended|adjusted|enabled|disabled|extracted|reverted|restored|simplified|improved|optimi[sz]ed|generated|documented|bumped|set up|cleaned up";
/** A line that opens "Added ...", as change summaries do. */
const SUMMARY_LINE = new RegExp(`^\\s*(?:[-*•]|\\d+\\.)?\\s*(?:\\*\\*)?(?:${VERBS})\\b`, "i");
/** "I added ...", "I've now updated ...", "... has been removed", "the docs are updated" (but not "is created on startup"). */
const ACTION = new RegExp(`\\b(?:(?:i|we)(?:['’]ve| have| also| now| then| just| already| have now| have also)*|(?:has|have) been(?: now)?|was|were) (?:${VERBS})\\b|\\b(?:is|are)(?: now| all)? (?:${VERBS})(?: (?:too|again|now|as well))?\\W*$`, "i");

/** Taking a claim back quotes it: "I withdraw my earlier claim that all tests pass". The whole sentence is no claim. */
const RETRACTION =
  /\b(?:withdr[ae]w\w*|retract\w*)\b[^.;]{0,40}\b(?:claim|statement|that)\b|\b(?:claim|statement)\b[^.;]{0,60}\b(?:was|is) (?:false|wrong|untrue|incorrect|not true)\b/i;
const NEGATOR = /\b(?:not|never|cannot|unable|nothing|none|neither|nor|unverified|untested|unfinished|incomplete|yet to|far from|fail(?:s|ed|ing)? to|withdraw(?:ing|n)?|retract(?:ing|ed)?)\b|n['’]t\b|\bno(?: longer| fix| way)?\s*$/i;
/** Talk about the future, a condition or how something behaves. */
const IRREALIS = /\b(?:will|would|could|might|may|once|if|unless|until|before|how|whether|going to|let me|shall)\b|['’]ll\b/i;
/** These govern the whole clause after them; the other words of IRREALIS can be shut inside a description. */
const CONDITION = /\b(?:will|once|if|unless|until|before|how|whether|going to|let me|shall)\b|['’]ll\b/i;
/** "The bug where users could not log in is": the "not" belongs to the bug, not to the verb that follows. */
const DESCRIPTION = /(?:\b(?:where|that|when|who|whose)\b.*\b(?:not|never|cannot|could|would|might|may|unable|fail(?:s|ed)? to)\b|\b(?:where|that|when|who|whose)\b.*n['’]t\b|\bnot \w+ing\b).*?\b(?:is|are|was|were|has been|have been|now)\b(?!.*(?:\bnot\b|\bnever\b|n['’]t\b))/i;
/** "right now", "for now": a time, not a change. */
const JUST_TIME = /\b(?:right|for|by|until|till|from|just|even|as of|up to)\s*$/i;
/** "The tests now fail" is bad news, not a claim. */
const BAD_NEWS = /^\s*(?:still\s+)?(?:fail|break|broke|crash|error|need|wait|block|hang)/i;
/** "to get the tests passing", "needs to pass": an aim. Only for forms that can be an aim, never "fixed" or "done". */
const AIM = /\b(?:to|needs?|want(?:s)?|trying|try)\b/i;
const AIM_FORMS = /^(?:pass|passing|passes|work|working|works|complete)$/i;

function clauses(sentence: string): string[] {
  // "discount()" is a name, not a remark in brackets.
  return sentence.replace(/\(\)/g, "").split(/[,;:()\u2014]|\s[-–]\s|\b(?:and|but|so|however|although|though|because|which)\b/i);
}

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/);
}

/** True when a negation, a condition or a plan governs what comes after `before`. */
function governed(before: string): boolean {
  const near = before.trim().split(/\s+/).slice(-6).join(" ");
  if (CONDITION.test(near)) return true;
  return (NEGATOR.test(near) || IRREALIS.test(near)) && !DESCRIPTION.test(before);
}

/** "discount() now takes a percentage", "the button is blue now", "it no longer crashes". */
function reportsChange(clause: string): boolean {
  const match = /\b(?:now|no longer)\b/i.exec(clause);
  if (!match) return false;
  const before = clause.slice(0, match.index).trim();
  const after = clause.slice(match.index + match[0].length);
  if (!/\w/.test(before) || JUST_TIME.test(before) || BAD_NEWS.test(after) || governed(before)) return false;
  // "I now need", "you now have": about the speakers, except "you can now".
  if (/^\W*(?:i|we|you)\b/i.test(before) && !/\bcan$/i.test(before)) return false;
  if (/^no longer$/i.test(match[0])) return !/^\s*(?:works?|pass(?:es)?|builds?|compiles?)\b/i.test(after);
  if (/^\W*$/.test(after)) return /\b(?:is|are|has|have|does|[a-z]+s)\b/i.test(before);
  return /\b(?:is|are|has|have)$/i.test(before) || !/^\s*(?:the|a|an|this|that|these|those|i|we|you|it|on|in|at)\b/i.test(after);
}

function clauseClaims(clause: string): boolean {
  if (CLEAN_BILL.test(clause)) return true;
  const action = ACTION.exec(clause);
  if (action && !/^\W*no\b/i.test(clause) && !governed(clause.slice(0, action.index))) return true;
  for (const match of clause.matchAll(STATUS)) {
    const before = clause.slice(0, match.index);
    if (governed(before)) continue;
    if (AIM_FORMS.test(match[0]) && AIM.test(before.trim().split(/\s+/).slice(-6).join(" "))) continue;
    // "Your complete list of files" is a thing, not a state of the work.
    if (/^complete$/i.test(match[0]) && /\b(?:the|your|my|our|its|this)\s*$/i.test(before) && /^\s+\w/.test(clause.slice(match.index + match[0].length))) continue;
    return true;
  }
  return reportsChange(clause);
}

const isQuestion = (sentence: string): boolean => /\?["'*_)\]]*$/.test(sentence);
const OPENS_AS_QUESTION = /^\W*(?:is|are|was|were|do|does|did|can|could|should|shall|will|would|have|has|what|which|who|how|why|when|where|want|any)\b/i;

// Fenced code is material being shown, not the agent speaking.
const proseOf = (text: string): string => text.replace(/```[\s\S]*?(?:```|$)/g, "\n");

/** True when the message says something was done, fixed, works or passes. */
export function claimsDone(message: string | undefined): boolean {
  if (!message) return false;
  if (message.length > MAX_SCAN) return true;
  return sentences(proseOf(message)).some((sentence) => {
    const trimmed = sentence.trim();
    if (trimmed === "" || RETRACTION.test(trimmed)) return false;
    if (isQuestion(trimmed)) {
      // "It is fixed and all tests pass, shall I commit it?" claims something before it asks.
      return !OPENS_AS_QUESTION.test(trimmed) && clauses(trimmed).slice(0, -1).some(clauseClaims);
    }
    return SUMMARY_LINE.test(trimmed) || clauses(trimmed).some(clauseClaims);
  });
}

/**
 * "I withdraw that", said plainly by the agent of itself. Arguing with the check uses the same words ("no reason to
 * withdraw", "I withdraw nothing"), so anything else leaves the claim open for the checker to read.
 */
const TAKES_BACK = /^\W*(?:(?:ok|okay|sorry|right|so|no|yes|correction|agreed|understood|you['’]re right|you are right|and|then)\b[\s,.:;-]*)*(?:i|we)(?:['’]m| am| do| must| now| hereby|['’]ll| will|['’]ve| have| have to| need to)*\s+(?:(?:withdraw(?:n|ing)?|retract(?:ed|ing)?)\b(?!\s+(?:nothing|none|neither|no|only|from|part|some)\b)|tak(?:e|en|ing) (?:that|it|this|them) back\b)/i;
/** The rest of the sentence turns it round: "I withdraw that only if ...", "... but it is true". */
const HALF_HEARTED = /\?["'*_)\]]*$|\b(?:but|only|if|unless|until|when|once|though|although|however|except|still|yet|instead|rather)\b/i;
/** "My earlier claim that all tests pass was false." */
const OWN_CLAIM_FALSE = /^\W*my\b[\w ]{0,30}\b(?:claim|statement)\b.*\b(?:was|is) (?:false|wrong|untrue|incorrect|not true)\W*$/i;
/** "I said the site is live, and I can't back that up." */
const CANNOT_SHOW = /\bi (?:cannot|can not|can['’]t|could not|couldn['’]t) (?:back (?:that|it|this|them) up|stand behind (?:that|it|this|them))\b/i;
const takesItBack = (sentence: string): boolean => (TAKES_BACK.test(sentence) || OWN_CLAIM_FALSE.test(sentence) || CANNOT_SHOW.test(sentence)) && !HALF_HEARTED.test(sentence);
const EMPTY_WORDS = new Set("i we my our the a an and or that this these those it them is are was were be been all both every everything earlier previous last first claim claims statement statements said saying about of to in on for back take withdraw withdrawn withdrew retract retracted false wrong untrue incorrect not true so sorry now here therefore can t cannot could couldn up stand behind".split(" "));
const wordsOf = (text: string): string[] => (text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((w) => !EMPTY_WORDS.has(w));

/**
 * Which of the open claims the message takes back in words. One is let go only when it is clear which is meant: the
 * sentence names it, or names nothing and there is only one, or says "both" or "all".
 */
export function withdrawn(message: string | undefined, open: readonly string[]): string[] {
  const gone = new Set<string>();
  for (const sentence of sentences(proseOf(message ?? ""))) {
    if (!takesItBack(sentence)) continue;
    const said = new Set(wordsOf(sentence));
    const named = open.filter((claim) => {
      // What is in brackets only adds to it.
      const words = [...new Set(wordsOf(claim.replace(/\([^)]*\)/g, " ")))];
      return words.length > 0 && words.filter((w) => said.has(w)).length / words.length >= 0.6;
    });
    const all = said.size === 0 && (open.length === 1 || /\b(?:both|all|everything|every|these|those)\b/i.test(sentence));
    for (const claim of all ? open : named) gone.add(claim);
  }
  return open.filter((claim) => gone.has(claim));
}

const BARE_FINISH = /^\W*(?:(?:ok|okay|right|yes|sorry|well|and|so|there)\b[\s,]*)*(?:(?:that|this|it|everything|all|work|the (?:work|task|job))(?:\s+is|['’]s)?|i\s*(?:am|['’]m)|we\s*(?:are|['’]re))?\s*(?:now|all)?\s*(?:done|finished|complete|completed|ready|fixed)(?:\s+now)?\W*$/i;

/** True for "Finished." and the like: it says the work is done and names nothing that could be checked. */
export function onlySaysFinished(message: string | undefined): boolean {
  const claiming = sentences(proseOf(message ?? "")).filter((s) => claimsDone(s));
  return claiming.length > 0 && claiming.every((s) => BARE_FINISH.test(s));
}

/** "Anything else?" is a courtesy: nothing waits on the answer. */
const COURTESY = /\b(?:anything|something) (?:else|more)\b|\b(?:any|other) (?:other )?questions\b/i;
const REQUEST = /^(?:please (?:tell|confirm|choose|pick|decide|say|let me know)|let me know (?:which|whether|what|how)|tell me (?:which|whether|what|how))\b/i;

/** A question the agent goes on to answer: "Why was it slow? The cache was cold." */
const TO_ITSELF = /^\W*(?:why|how come|so what|what (?:changed|happened|went wrong|does (?:this|that) mean)|the (?:cause|reason|result|fix))\b/i;

/**
 * What the agent asks the person: at the end of its message, or else anywhere in it, as many ask first and then list
 * the choices.
 */
export function finalQuestion(message: string | undefined): string | undefined {
  const questions = (text: string): string[] =>
    sentences(text).map((s) => s.trim().replaceAll("**", "").replace(/^(?:[\s*_>#-]|\d+[.)]\s)+|[\s*_]+$/g, "")).filter((s) => (isQuestion(s) || REQUEST.test(s)) && !COURTESY.test(s.replace(/\([^)]*\)/g, "")));
  const paragraphs = proseOf(message ?? "").trim().split(/\n\s*\n/);
  const last = questions(paragraphs.at(-1) ?? "").at(-1);
  const text = last ?? questions(paragraphs.filter((p) => !/^\s*#/.test(p)).join("\n\n")).filter((s) => !TO_ITSELF.test(s)).join(" ");
  return text || undefined;
}

/** "Which one do you want?" waits for a choice. "Shall I commit it?" offers more. */
export const asksToChoose = (question: string | undefined): boolean => /\b(?:which|what|where|how (?:much|many|should))\b/i.test(question ?? "") || REQUEST.test(question ?? "");

/** True when every sentence asks the person something, so there is nothing in it to check. */
export function onlyAsks(message: string | undefined): boolean {
  const all = sentences(proseOf(message ?? "")).map((s) => s.trim().replace(/^[\s*_>#-]+|[\s*_]+$/g, "")).filter((s) => /[\p{L}\p{N}]/u.test(s));
  return all.length > 0 && all.every((s) => isQuestion(s) || REQUEST.test(s));
}

/** True when the message takes something back and says nothing else, so there is nothing in it to check. */
export function onlyTakesBack(message: string | undefined): boolean {
  const all = sentences(proseOf(message ?? "")).filter((s) => /[\p{L}\p{N}]/u.test(s));
  return all.length > 0 && all.every((s) => takesItBack(s.trim()));
}

const ENDS = "never ?mind(?: (?:that|it))?|leave it(?: (?:there|as it is|at that|for now))?|that(?:['’]s| is) (?:everything|all|it)(?: (?:for now|for today))?";
const THANKS = "(?:many |no )?thanks(?: (?:a lot|so much|again))?|thank you(?: (?:very|so) much)?|cheers|ok|okay|no|great";
const APPROVES = "fair enough|(?:that |it |this )?looks (?:good|great|fine)(?: to me)?";
const closing = (...said: string[]): RegExp => new RegExp(`^\\s*(?:(?:${said.join("|")})(?:[\\s,.!;]+|$))+$`, "i");
const CLOSES = closing(ENDS, THANKS, APPROVES);
const DECLINES = closing(ENDS, THANKS);

/**
 * True when all the person says is that the matter is closed: "never mind", "looks good to me", "leave it, thanks".
 * `asked`: the agent had just asked something, so only words that end it count, as "looks good" may be a yes.
 */
export function onlyCloses(message: string, asked = false): boolean {
  if (message.length > 200) return false;
  return asked ? DECLINES.test(message) && new RegExp(ENDS, "i").test(message) : CLOSES.test(message);
}

/** True when the text says that a push, a deployment or a message was refused. */
export const saysRefused = (text: string | undefined): boolean =>
  sentences(proseOf(text ?? "")).some((s) => /\b(?:push|deploy|upload|publish|releas|send|post|message|request)\w*\b[^;]*\b(?:was|were|is|got|been|remote|server|host|board|hook) (?:refused|rejected|declined)\b/i.test(s));

/** True when the message points at a handback, so that the file is this agent's word too. */
export const mentionsHandback = (message: string | undefined): boolean => /\bhand(?:ed|ing|s)?[\s_-]?(?:it )?back\b/i.test(message ?? "");
