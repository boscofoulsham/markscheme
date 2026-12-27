// Whether a message from the person is plainly chat: thanks, a greeting, or a question with no word of change in it.
// It only saves money. A turn that changed nothing and claims nothing is let through without a check when every message
// it answers is chat; anything not recognised here is checked. It never decides what a message asks for.
//
// Limits: English only, so "Merci" costs a check. A wish put as a plain question ("Where are the tests?") reads as chat.

const COURTESY = new Set("many thanks thank you cheers ta hi hello hey morning afternoon evening bye goodbye claude there and so very really much a lot great good nice perfect lovely brilliant excellent awesome amazing cool fine ok okay super wonderful clear lgtm that that's is was it it's all me i'm we're done for today now your help helps helped helpful makes sense got understood have night day weekend one work job stuff see later".split(" "));
const THANKS = /\b(?:thanks?|cheers|ta)\b/;
/** Said alone after the agent's question, "ok" is an answer. */
const GREETING = /\b(?:hi|hello|hey|morning|afternoon|evening|bye|goodbye|night)\b/;

const QUESTION = /^(?:what|what's|why|how|who|who's|which|where|where's|when|is|are|was|were|does|did|(?:do|has|have)(?=.*\?$))\b(?! (?:about|come|if|i|we|you want)\b)/;
/** "What does parse() return": the verb says what the code does, not what to do to it. */
const HOW_IT_IS = /^(?:what|why|how|which|where|when)(?: \w+)? (?:is|are|was|were|does|did|do(?! (?:i|we)\b))\b/;
const CHANGE = /\b(?:add|append|apply|build|bump|change|clean|commit|configure|convert|correct|create|cut|delete|deploy|disable|do|drop|edit|enable|extend|fix|forget|get|give|handle|hide|implement|improve|insert|install|keep|let|make|merge|migrate|move|optimi[sz]e|patch|port|print|push|put|redo|refactor|remove|rename|replace|reset|restore|return|revert|rewrite|run|send|set|ship|show|simplify|skip|sort|split|stop|support|switch|take|tidy|try|turn|undo|update|upgrade|use|wire|write)(?:t?ing)?\b/;
const WISH = /\b(?:can(?!'t)|could|should|shall|would|will|may|might|must|need|needs|want|please|instead|rather|possible|(?:a|any) way|chance|able|time to|let's|wish|better)\b/;
const NOT = /\b(?<!\b(?:and|or) )not\b|\b(?:no|never|nothing|none|without|missing|still|cannot)\b|n't\b/;
const FAULT = /\b(?:wrong|broken|bugs?|buggy|crash\w*|fail\w*|errors?|incorrect|forgot\w*|missed|missing|ugly|slow|expected behaviou?r)\b/;
/** "Did you push that?", "Has it gone out?": the verb says what happened, not what to do. */
const WHAT_HAPPENED = /^(?:did|was|were|has|have)\b/;
/** "So they've all had that now?", "You ran the tests?" */
const ALREADY = /^(?:you|they|it|that|this|everyone|everybody|everything|all)\b.*(?:\b(?:did|was|were|has|had|have|got|went|gone|sent|been|ran|\w{2,}ed)\b|'ve\b)/;
/** "Anything I should know?", "Any errors?" */
const ANYTHING = /^any(?:thing)?\b(?: (?:else )?(?:i|we) (?:should|need to|must|ought to) (?:know|worry)\b)?/;
/** "Explain how it works", "give me a tour of this project": asks for an answer, unless it names a place to write it. */
const TELL = /^(?:please )?(?:(?:can|could|would) you )?(?:please )?(?:(?:explain|describe|walk me through|tell me)(?: to me)? (?:how|what|why|which|where|when|who|this|that|it|about)\b|give me an? (?:\w+ )?(?:tour|overview|summary|idea|rundown|explanation)(?= (?:of|about)\b|\W*$))(.*)$/;
const PLACE = /\b(?:in|into|to|on|for|as) (?:an?|the|our|my|docs?|readme)\b|\w\.\w/;
/** What the answer should be like, or that nothing is to be done. */
const ABOUT_THE_ANSWER = /^(?:(?:please )?(?:just|only|keep it|in|with)\b[^.]*\b(?:short|brief|simple|numbers?|names?|words?|lines?|sentences?|yes or no|curious|wondering|checking|asking)|(?:one|two|a single) (?:line|word|sentence)s?|briefly|(?:please )?(?:don't|do not) (?:change|touch|edit|do|fix) (?:it|this|that|anything)(?: yet)?)\W*$/;

/** Calls off what was asked before. Beside a question it asks for no work. */
const CALLED_OFF = /^(?:ok(?:ay)?,? |actually,? |no,? )*(?:forget|leave|skip|drop) (?:that|it|this)(?: one)?(?: for now)?\W*$/;

const sentencesOf = (text: string): string[] => text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => /[\p{L}\p{N}]/u.test(s));

function isQuestion(sentence: string): boolean {
  const said = sentence.replace(/^(?:(?:thanks|thank you|ok|okay|great|good|nice|cool|perfect|right|and|but|so|also|hi|hey|hmm?|wait|btw|(?:good )?morning)\b[\s,.!:-]*)+/, "");
  if (/^(?:is )?(?:anything|something) (?:else|still open|left)\W*$/.test(said)) return true;
  const told = TELL.exec(said)?.[1];
  if (told !== undefined) return ![CHANGE, FAULT, PLACE].some((words) => words.test(told));
  // "why is it red, make it blue": what follows a comma is read as strictly as any other words.
  const verbs = HOW_IT_IS.test(said) || WHAT_HAPPENED.test(said) ? said.split(/[,;:]/).slice(1).join(" ") : said;
  if (/\?\W*$/.test(said) && (ANYTHING.test(said) || ALREADY.test(said))) {
    const rest = said.replace(ANYTHING, "");
    if (!WISH.test(rest) && !NOT.test(rest) && !CHANGE.test(verbs) && (WHAT_HAPPENED.test(said) || ANYTHING.test(said) || !FAULT.test(rest))) return true;
  }
  return QUESTION.test(said) && !WISH.test(said) && !NOT.test(said) && !CHANGE.test(verbs);
}

function isCourtesy(sentence: string, asked: boolean): boolean {
  // "thanks for fixing that so quickly"
  const said = sentence.replace(/\b(thanks|thank you|cheers) for\b[^,.;]*?(?=\band\b|[,.;!]|$)/g, "$1");
  if (asked && !THANKS.test(said) && !GREETING.test(said)) return false;
  return (said.match(/[\p{L}\p{N}'_]+/gu) ?? []).every((w) => COURTESY.has(w));
}

/** `asked`: the agent's last message ended with a question, so a bare "ok" may be the answer to it. */
export function isChat(message: string, asked = false): boolean {
  if (unread(message)) return false;
  const text = message.toLowerCase().replace(/’/g, "'").replace(/`[^`\n]*`/g, "x");
  if (/```|^\s*\//.test(text)) return false;
  const sentences = sentencesOf(text);
  // A thumbs-up is thanks, or a yes.
  if (sentences.length === 0) return !asked;
  // Beside a question, "I can't find it." and "Just the number." ask for nothing more.
  const beside = sentences.some(isQuestion) ? (s: string) => ABOUT_THE_ANSWER.test(s) || CALLED_OFF.test(s) || !(CHANGE.test(s) || WISH.test(s) || FAULT.test(s) || s.endsWith("?")) : () => false;
  return sentences.every((s) => isQuestion(s) || isCourtesy(s, asked) || beside(s));
}

/** The most that is kept of one message, and of a request: about 15,000 tokens, where a median check takes 46,000. */
export const MAX_TASK = 60_000;

const CUT = /\n?\[markscheme left out (\d+) characters here\]\n?/g;
const cutBy = (text: string): number => [...text.matchAll(CUT)].reduce((sum, m) => sum + Number(m[1]), 0);

/** The middle goes first: the start says what it is about, and the end has the last word. */
export function cutMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  const middle = text.slice(half, -half);
  // A message can be cut again when more are added, so what went the first time is counted too.
  const left = middle.replace(CUT, "").length + cutBy(middle);
  return `${text.slice(0, half)}\n[markscheme left out ${left} characters here]\n${text.slice(-half)}`;
}

/** Cuts the longest messages, so that together they fit and each keeps its start and its end. */
export function fitTogether(messages: string[], max: number): string[] {
  let room = max;
  let each = max;
  messages.map((m) => m.length).sort((a, b) => a - b).forEach((length, i) => {
    each = Math.floor(room / (messages.length - i));
    room -= Math.min(length, each);
  });
  return messages.map((m) => cutMiddle(m, each));
}

/** Stands in the message for what only the app and the agent can see. */
export const notShown = (kind: "image" | "document"): string => `[markscheme cannot show the ${kind} here]`;

/** What of the request the checker is not shown, in words, or undefined when it has all of it. */
export function unread(text: string): string | undefined {
  const cut = cutBy(text);
  const kinds = (["image", "document"] as const).filter((kind) => text.includes(notShown(kind)));
  return [cut ? `${cut} characters in the middle` : "", ...kinds.map((kind) => (kind === "image" ? "an image" : "a document"))].filter(Boolean).join(", ") || undefined;
}
