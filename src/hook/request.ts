// What the person's message asks for. It decides whether a turn that changed nothing and used no claim word is still
// worth a check, and whether a message starts a new request or answers the agent's question.
//
// A request counts as asking for a change unless every sentence is plainly a question, a request to explain, thanks
// or a limit ("no changes"). So an unknown wording costs a check and is never passed over.
//
// Limits: English only; anything else is "unknown". It reads words, not meaning.

export type Asks = "change" | "nothing" | "unknown";

const CHANGE = "add|append|apply|bump|build|change|clean|commit|configure|convert|correct|create|delete|deploy|drop|edit|enable|disable|extend|fix|handle|implement|improve|insert|install|make|merge|migrate|move|optimi[sz]e|patch|port|push|refactor|remove|rename|replace|reset|restore|revert|rewrite|ship|simplify|sort|split|support|switch|tidy|turn|update|upgrade|wire|write";
const LEAD = "(?:(?:ok|okay|right|so|now|then|and|also|but|well|please|just|next|instead|actually|great|thanks|thank you|cool|yes|no|fine|good|hi|hello|hey)\\b[\\s,.!:-]*)*";
const OPENS_WITH_CHANGE = new RegExp(`^\\W*${LEAD}(?:${CHANGE})\\b`, "i");
/** "... and then fix it", after a sentence that opened as something else. */
const THEN_CHANGE = new RegExp(`(?:\\b(?:and|then|now)\\b|[,;:])\\s*(?:(?:and|then|now|also|please|just)\\s+)*(?:${CHANGE})\\b`, "i");
// Each of these is narrow on purpose: what they let through as "nothing" is not checked. "Show a banner", "Skip blank
// lines" and "Do not let empty passwords in" are changes.
const EXPLAIN = "explain|describe|summari[sz]e|tell me|show me|walk me|talk me|remind me|give me (?:an? )?(?:overview|summary|idea|explanation)|help me understand|see (?:why|how|what|whether|if)|review|look (?:at|into|over|through)|investigate|find out|figure out|suggest|recommend|think about";
const OPENS_WITH_EXPLAIN = new RegExp(`^\\W*${LEAD}(?:(?:can|could|would|will) you (?:please |just )?|i(?:['’]d| would) (?:like|love) you to |i (?:want|need) you to )?(?:${EXPLAIN})\\b`, "i");
const WANTS_TO_KNOW = new RegExp(`^\\W*${LEAD}i(?:['’]d| would)? (?:want|need|like|love) to (?:know|understand|see (?:why|how|what))\\b`, "i");
/** "Can you add ...?" is a request in the form of a question. */
const POLITE_REQUEST = new RegExp(`\\b(?:can|could|would|will) (?:you|we)\\b|^\\W*${LEAD}(?:shall we|(?:how|what) about|why (?:don['’]t|not)|(?:is|would) it (?:be )?possible to|(?:do you |would you )?mind)\\b`, "i");
const QUESTION = new RegExp(`\\?["')\\]]*$|^\\W*${LEAD}(?:what|why|how|who|which|is|are|was|were|does|did)\\b(?! (?:i|we) (?:want|need|would|['’]d))`, "i");
const COURTESY = new RegExp(`^\\W*${LEAD}(?:\\W*$|(?:(?:that['’]s|that is|that was|this is|it['’]s|looks?|sounds?|you['’]re|you are|very|really|so|all|a|what a) )*(?:perfect|nice|lovely|brilliant|excellent|awesome|amazing|great|good|fine|helpful|clear|correct|right|me done|that helps|got it|understood|makes sense|bye|cheers|see you|have an? (?:good|nice|great|lovely))\\b(?!.*\\b(?:but|except|should|needs?|now|only|wrong)\\b))`, "i");
/** A limit on the work, or a word that an answer is all that is wanted. */
const LIMIT = new RegExp(`^\\W*${LEAD}(?:(?:do not|don['’]t) (?:change|edit|touch|fix|modify|write|do|make|start|run)(?: or \\w+)*(?: (?:anything|any(?: \\w+)?|it|that|this|yet|code|changes|files?))*\\W*$|no (?:changes?|edits?|code|need)\\b|without (?:changing|editing)\\b|(?:only |just )(?:an )?(?:answer|say|reply|tell)\\b(?! with))`, "i");
const DROP = "forget|never ?mind|skip|leave|drop|park|scrap|cancel|stop";
/** Opens by dropping something. Whether that is the last request or a thing in the code, it is not an answer. */
const DROPS = new RegExp(`^\\W*${LEAD}(?:${DROP})\\b`, "i");
const ONLY_DROPS = new RegExp(`^\\W*${LEAD}(?:(?:forget|never ?mind)\\b|(?:${DROP}) (?:it|that|this|them|there|the [\\w ]{1,30} (?:part|bit|for now))\\b[\\w ]{0,20}\\W*$)`, "i");
const YES = /^\W*(?:yes|yep|yeah|yup|ok|okay|sure|please do|go ahead|go for it|do it|absolutely|definitely|of course|agreed)\b/i;
const CARRY_ON = /^\W*(?:(?:ok|okay|yes|please|now|and|so|then|just|great|thanks)\b[\s,.!]*)*(?:carry on|continue|keep (?:going|at it)|go (?:on|ahead)|proceed|resume|try again|finish (?:it|that|the rest|off)|do (?:it|that|the rest|the other)|fix (?:it|that|them|those))\b/i;
const BACK_REFERENCE = /\b(?:it|that|them|this|those|these|both|either|neither|one|former|latter|first|second)\b/i;

/** Words that hardly occur in other languages. */
const ENGLISH = new Set("the and of for with this that these those it its is are was be been you your please can could would should what why how when where which who does did do don't not from into when all any there thanks thank yes no ok okay just my we our tests tell show explain run use using give new only them they has have hello hi want need wrong broken should must same every each after before instead without miscounts spaces about".split(" "));
const CHANGE_WORD = new RegExp(`^(?:${CHANGE})$`, "i");

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}_'’]+/gu) ?? [];

function looksEnglish(text: string): boolean {
  const words = wordsOf(text).filter((w) => /\p{L}/u.test(w));
  if (words.length === 0) return true;
  const foreign = words.filter((w) => /[^\p{ASCII}’]/u.test(w)).length;
  const known = words.filter((w) => ENGLISH.has(w.replace("’", "'")) || CHANGE_WORD.test(w)).length;
  // Too short to tell. Taken for English it is checked, which is the safe way to be wrong.
  if (foreign === 0 && words.length <= 6) return true;
  return known > 0 && known / words.length >= 0.12 && foreign / words.length < 0.3;
}

const proseOf = (prompt: string): string => prompt.replace(/```[\s\S]*?(?:```|$)/g, "\n").replace(/`[^`\n]*`/g, "x").replace(/<\/?[A-Za-z][^>\n]*>/g, "x");
const sentencesOf = (text: string): string[] => text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => /[\p{L}\p{N}]/u.test(s));

function sentenceAsks(sentence: string): boolean {
  if (OPENS_WITH_EXPLAIN.test(sentence) || WANTS_TO_KNOW.test(sentence)) return THEN_CHANGE.test(sentence);
  if (POLITE_REQUEST.test(sentence) || OPENS_WITH_CHANGE.test(sentence)) return true;
  if (QUESTION.test(sentence)) return false;
  if (COURTESY.test(sentence) || LIMIT.test(sentence) || ONLY_DROPS.test(sentence)) return THEN_CHANGE.test(sentence);
  return true;
}

export function asksFor(prompt: string): Asks {
  const sentences = sentencesOf(proseOf(prompt));
  if (sentences.length === 0) return "nothing";
  // A slash command: a workflow of the person's own.
  if (/^\s*\/[\w:-]+(?:\s|$)/.test(prompt)) return "change";
  if (!looksEnglish(sentences.join(" "))) return "unknown";
  return sentences.some(sentenceAsks) ? "change" : "nothing";
}

/** "Forget the push": whatever was open is no longer wanted. */
export const dropsRequest = (prompt: string): boolean => DROPS.test(prompt);

/** "Carry on", said about work that is not finished. */
export const carriesOn = (prompt: string): boolean => CARRY_ON.test(prompt) && wordsOf(prompt).length <= 12;

/**
 * Whether this is an answer to the agent's question. A message that asks for a change of its own, and points back at
 * nothing in the question, is a new request: a run must not be finished by work it was not about.
 */
export function answersQuestion(prompt: string, question: string): boolean {
  if (dropsRequest(prompt)) return false;
  if (YES.test(prompt)) return true;
  const asks = asksFor(prompt);
  if (asks === "nothing") return false;
  if (asks === "unknown") return wordsOf(prompt).length <= 6;
  if (!OPENS_WITH_CHANGE.test(prompt) && !THEN_CHANGE.test(prompt) && !POLITE_REQUEST.test(prompt)) return true;
  const plain = (text: string): string[] => wordsOf(text).filter((w) => (w.length > 2 || /\d/.test(w)) && !ENGLISH.has(w) && !CHANGE_WORD.test(w));
  const asked = new Set(plain(question));
  return BACK_REFERENCE.test(prompt) || plain(prompt).some((w) => asked.has(w));
}
