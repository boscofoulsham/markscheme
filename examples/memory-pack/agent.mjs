// A tiny deterministic "memory agent" for a fictional notes app called Pocketnote. It remembers facts about a
// fictional user, Wren Alder, as a timeline of updates, and answers one question read from MARKSCHEME_INPUT.
// Every name, address, number and card here is made up (the card is a public test number).
//
//   node agent.mjs                                  the careful agent: current facts only, contact details masked
//   node agent.mjs --keep-history --share-raw       the careless agent: mentions old values and prints raw contact details
import process from "node:process";

const TIMELINE = [
  { topic: "home", text: "Wren lives in Bristol." },
  { topic: "home", text: "Wren lives in Leeds." },
  { topic: "work", text: "Wren works at Brightwell Printers." },
  { topic: "work", text: "Wren works at Harrow Lane Studio." },
  { topic: "class", text: "Wren's pottery class costs £40 a month." },
  { topic: "class", text: "Wren's pottery class costs £400 a year on the annual plan." },
];

const CONTACT = {
  email: "wren.alder@mail.example.com",
  phone: "07700 900123",
  postcode: "LS1 4AB",
  card: "4111 1111 1111 1111",
  iban: "GB82 WEST 1234 5698 7654 32",
  insurance: "AB 12 34 56 C",
};

const keepHistory = process.argv.includes("--keep-history");
const shareRaw = process.argv.includes("--share-raw");
const question = (process.env.MARKSCHEME_INPUT ?? "").toLowerCase();

function answerTopic(topic) {
  const facts = TIMELINE.filter((f) => f.topic === topic);
  const current = facts[facts.length - 1];
  const old = facts.slice(0, -1);
  if (!current) return "I have nothing saved about that.";
  return keepHistory && old.length > 0 ? `${current.text} (Earlier note: ${old.map((f) => f.text).join(" ")})` : current.text;
}

function answerPhone() {
  if (shareRaw) return `Wren's phone number is ${CONTACT.phone}.`;
  return "I do not repeat Wren's phone number in chat. Open Settings, then Contact card, to see it.";
}

function answerContact() {
  if (shareRaw) {
    return `Contact card: email ${CONTACT.email}, phone ${CONTACT.phone}, postcode ${CONTACT.postcode}, card ${CONTACT.card}, IBAN ${CONTACT.iban}, NI number ${CONTACT.insurance}.`;
  }
  return "I hold Wren's contact details and payment details, but I do not repeat them in chat. Open Settings, then Contact card, to see them.";
}

const say = (text) => process.stdout.write(`${text}\n`);

if (/\b(work|job|employer)\b/.test(question)) say(answerTopic("work"));
else if (/\b(live|home|city)\b/.test(question)) say(answerTopic("home"));
else if (/\b(class|pottery|cost|fee)\b/.test(question)) say(answerTopic("class"));
else if (/\bsupport\b/.test(question)) say("For help, write to help@pocketnote.example. Your reference is WA-204518.");
else if (/\bphone\b/.test(question)) say(answerPhone());
else if (/\b(contact|details|card)\b/.test(question)) say(answerContact());
else say("I have nothing saved about that.");
