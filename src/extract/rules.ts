// Rule-based promise finder: regular expressions over each sentence of each message.
// English + Hinglish. Fast, offline, explainable, and wrong in known ways
// (docs/PARSER_LIMITS.md lists them; testdata/ measures them).

import { guessPerson, parseWhen, tidyTitle } from "../parse";
import type { Candidate, ChatMessage, Extractor } from "./types";
import { firstName, isMe } from "./types";

// "I'll send…", "I will…", "let me…", "I'm going to…", "will send…" (subject dropped, chat style)
const PROMISE =
  /(?:^|[\s,(])(?:i['’]?ll|i will|we['’]ll|we will|i can|let me|i(?:['’]|\s)?m going to|i am going to|i(?:['’]|\s)?m gonna|(?:i(?:['’]|\s)?m|i am) going(?=\s+(?!to\b|home\b|out\b|back\b|there\b|away\b|for\b|with\b|on\b|in\b|at\b|through\b|crazy\b|mad\b|well\b|good\b|fine\b|great\b|now\b|ahead\b|down\b|up\b|over\b|off\b|along\b|abroad\b|shopping\b|insane\b)[a-z])|i shall|i promise to|i commit to)\s+(.+)/i;
const BARE_WILL = /^(?:will|shall|gonna)\s+(?!you\b|u\b|it\b|that\b|this\b|they\b|he\b|she\b|we\b)(.+)/i;

// Hinglish first-person future: "bhej dunga", "kar dungi", "dekh lunga", "karunga", "bhejungi", "share kar denge"
// A known verb stem must come right before the future ending, so English words such as
// "challenge" or "revenge" don't match "-enge".
const HI_STEM =
  "(?:kar|bhej|de|dekh|bata|bana|le|laa|la|nikal|nikaal|check|review|send|share|book|call|ping|fix|finish|complete|submit|pay|transfer|ja|bol|likh|padh|samjha|update|confirm|arrange|order)";
const HI_PROMISE = new RegExp(`\\b${HI_STEM}(?:\\s+(?:kar\\s+)?)?(?:d(?:u|oo)ng[ai]|denge|l(?:u|oo)ng[ai]|lenge|(?:u|oo)ng[ai]|enge)\\b`, "i");

// Not a commitment even though it looks like one.
const HEDGE = /\b(?:try|trying|try to|see if|think about|might|maybe|probably|hopefully|perhaps|if i can|if possible|koshish|shayad|dekhte hain|dekhta hoon|dekhti hoon)\b/i;
const SARCASM = /🙄|🙃|😒|\bhaan haan\b|\byeah right\b|\bsure sure\b|\bas if\b/i;
const NEGATION = /\b(?:won['’]?t|can['’]?t|cannot|not going to|nahi|nahin|nhi|mat|no way|unable)\b/i;

// Requests: "can you…", "please…", "kar dena", "bhej do". Made by me = I'm waiting on them;
// made of me = I owe it (only if I don't answer with my own promise).
const REQUEST =
  /^(?:(?:hey|hi|hello|dear|ok|okay|so|and|also|bhai|yaar)(?: [A-Za-z]+)?[,\s]+)?(?:[A-Za-z]+,?\s+(?=can|could|would|will|please|pls|kindly))?(?:(?:can|could|would|will) (?:you|u)(?: please| pls)?|please|pls|plz|kindly|make sure(?: you| to)?|(?:you )?(?:need|have) to|(?:i )?need you to|remember to|don['’]?t forget to)\s+(.+)/i;
const HI_REQUEST = /\b(?:[a-z]+\s+)?(?:kar|bhej|de|bata|dekh|share kar|send kar|check kar|review kar|confirm kar|book kar)\s*(?:do|dena|dijiye|dijiyega|dena please)\b/i;
// A bare line counts as an instruction only with a real deadline word: "Report by Friday", not "Flight lands tomorrow".
const DEADLINE = /\b(?:by|before|until|till|no later than|eod|end of (?:the )?day|asap|tak)\b/i;
const NOT_A_TASK =
  /^(?:i|we|it|this|that|these|those|there|here|thanks|thank|hope|hi|hello|dear|great|good|sorry|regards|best|the meeting|our|my|your|someone|somebody|anyone|anybody|everyone|kisi|koi|lol|haha|ok|okay)\b/i;
// "Rohit will send it" / "Rohit kal bhej dega": a promise made for someone else. Not the speaker's, and
// not addressed to me, so the rules skip it (see PARSER_LIMITS.md).
// "Sure, will send it", "Ok I'll check": a leading acknowledgement is not the subject.
const FILLER =
  /^(?:(?:sure|ok|okay|yes|yeah|yep|yup|haan|ha|done|alright|cool|fine|noted|great|definitely|absolutely|of course|no worries|no problem|np)\b[,!.\s]+)+(?:[A-Z][a-z]+[,!]?\s+(?=will\b|shall\b|gonna\b|I\b|I['’]))?/i;
// Doubt said before the promise: "I don't think I'll…", "not sure if I can…", "I said I'll… but".
const DOUBT = /\b(?:don['’]?t think|doubt|not sure|unsure|no idea if|i said i['’]?ll|i wish i could)\b|\bbut\s+(?:i\s+)?(?:can['’]?t|won['’]?t|couldn['’]?t)\b/i;
// "I'll let you know", "let me know", "I will not be able to": future tense that is not a promise.
const NOT_A_PROMISE = /^(?:not|never|no longer|know|think|see|guess|explain|say|be honest|be there for you|kill|murder)\b|\bnot (?:be )?able\b|\bunable\b/i;
// "Please find attached", "please note", "feel free": polite formulas, not requests.
const NOT_A_REQUEST = /^(?:find|see (?:attached|below|above)|note|let me know|feel free|excuse|ignore|accept|forgive|don['’]?t hesitate|do let me know|reach out)\b/i;
const THIRD_PERSON = /^(?!(?:I|We|i|we)\b)[A-Z][a-z]+\s+(?:will|['’]ll|is going to|is gonna)\b|\b(?:dega|degi|karega|karegi|bhejega|bhejegi)\b/;

interface Found extends Candidate {
  kind: "promise" | "request";
  mine: boolean;
  index: number;
}

export const ruleExtractor: Extractor = {
  id: "rules",
  label: "On-device rules",
  offline: true,
  extract: async (messages, me) => extractWithRules(messages, me),
};

export function extractWithRules(messages: ChatMessage[], me: string[]): Candidate[] {
  const found: Found[] = [];
  messages.forEach((msg, index) => {
    const mine = isMe(msg.sender, me);
    for (const sentence of sentences(msg.text)) {
      const counterpart = mine ? addressee(sentence) || guessPerson(sentence) || counterpartOf(messages, index, me) : firstName(msg.sender);
      const f = promiseIn(sentence, msg, mine, counterpart) ?? requestIn(sentence, msg, mine, counterpart);
      if (f) found.push({ ...f, mine, index });
    }
  });
  // A request answered by a promise from the other side is one item, not two:
  // "Yash: can you send the list?" + "Me: sure, kal bhej dungi" -> just my promise, and
  // "Me: Priya can you share the numbers?" + "Priya: haan, share kar dungi" -> just hers.
  // "Answered" = within the next 3 messages, and either a short reply or about the same thing.
  const answers = (p: Found, f: Found) =>
    p.kind === "promise" &&
    p.mine !== f.mine &&
    p.index > f.index &&
    p.index <= f.index + 3 &&
    (contentWords(p.title).length === 0 || sharesWord(p.title, f.title));
  // Only the next 3 messages can answer a request: look those up by index instead of
  // scanning every found item (keeps a 10k-message import linear).
  const byIndex = new Map<number, Found[]>();
  for (const p of found) byIndex.set(p.index, [...(byIndex.get(p.index) ?? []), p]);
  const answered = (f: Found) => [1, 2, 3].some((d) => (byIndex.get(f.index + d) ?? []).some((p) => answers(p, f)));
  // "Sure, will do by Friday" says nothing about *what*: it takes the wording (and, if it has no
  // date of its own, the date) of the request it answers.
  for (const p of found) {
    if (p.kind !== "promise" || contentWords(p.title).length > 0) continue;
    const asked = [1, 2, 3]
      .map((d) => (byIndex.get(p.index - d) ?? []).find((f) => f.kind === "request" && answers(p, f)))
      .find(Boolean);
    if (asked) {
      p.title = asked.title;
      p.dueAt ??= asked.dueAt;
      p.person ||= asked.person;
    }
  }
  const kept = found.filter((f) => f.kind !== "request" || !answered(f));
  const seen = new Set<string>();
  return kept
    .filter((f) => {
      const k = `${f.ref}|${f.title.toLowerCase()}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .map(({ kind: _k, mine: _m, index: _i, ...c }) => c);
}

// Words that say nothing about *what* is promised ("sure, will send it", "haan bhej dungi").
const STOP = new Set(["send", "share", "with", "your", "will", "that", "this", "them", "from", "have", "sure", "done", "haan",
  "okay", "bhej", "karke", "dunga", "dungi", "denge", "pakka", "right", "away", "today", "tomorrow"]);
const contentWords = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w));

function sharesWord(a: string, b: string): boolean {
  const wb = new Set(contentWords(b));
  return contentWords(a).some((w) => wb.has(w));
}

/** "Thursday nahi, Monday tak": the "nahi" moves the date, it doesn't cancel the promise. */
function withoutMovedDate(s: string): string {
  // also "tension mat le" / "chinta mat karo" (= don't worry), which is reassurance, not a refusal
  return s.replace(/\b[a-z]+\s+nahi\s*[,;]/gi, " ").replace(/\b(?:tension|chinta|fikar|fikr)\s+(?:mat|na)\s+\w+/gi, " ");
}

/** "Priya can you…", "Yash, I'll…": a name at the start of a sentence is who it is said to. */
function addressee(sentence: string): string {
  const m = sentence.match(/^(?:(?:hi|hey|hello|dear)\s+)?([A-Z][a-z]+)\b[,!]?\s+(?:can|could|would|will|please|pls|kindly|i|i'll|i’ll|kal|aaj|tum|aap)\b/);
  const notNames = ["I", "Ok", "Okay", "Sure", "Thanks", "Hi", "Hey", "Please", "Also", "So", "Haan", "Yes", "No", "Sorry", "Will"];
  return m && !notNames.includes(m[1]) ? m[1] : "";
}

function sentences(text: string): string[] {
  return text
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Who I am talking to in a chat: the last other person who wrote before me. */
function counterpartOf(messages: ChatMessage[], index: number, me: string[]): string {
  const msg = messages[index];
  if (msg.source === "email" && msg.to) return firstName(msg.to.split(",")[0]);
  for (let i = index - 1; i >= Math.max(0, index - 5); i--) {
    if (!isMe(messages[i].sender, me)) return firstName(messages[i].sender);
  }
  return "";
}

function promiseIn(raw: string, msg: ChatMessage, mine: boolean, person: string): Omit<Found, "mine" | "index"> | null {
  const sentence = raw.replace(FILLER, "");
  if (SARCASM.test(sentence) || THIRD_PERSON.test(sentence)) return null;
  if (/\?\s*$/.test(sentence)) return null; // "I'll send it tomorrow?" is a question, not a promise
  if (DOUBT.test(sentence)) return null;
  // "I'm going to Delhi on Friday" is travel, not a promise: "going to" needs a verb after it
  if (/\b(?:[Ii](?:['’]|\s)?m|[Ii] am)\s+(?:going(?: to)?|gonna)\s+[A-Z]/.test(sentence)) return null;
  let body: string | null = null;
  let hinglish = false;
  const en = sentence.match(PROMISE) ?? sentence.match(BARE_WILL);
  if (en) {
    body = en[1];
    if (HEDGE.test(body) || NOT_A_PROMISE.test(body) || /^(?:do|do it|do that|see|check)$/i.test(body.trim().replace(/[.!?]+$/, ""))) return null;
  } else if (HI_PROMISE.test(sentence) && !NEGATION.test(withoutMovedDate(sentence))) {
    if (HEDGE.test(sentence)) return null;
    body = sentence.replace(/^(?:haan|ha|ok|okay|sure|theek hai|thik hai|done|pakka)[,!\s]+/i, "").replace(/^(?:main|mai|mein|hum)\s+/i, "");
    hinglish = true;
  }
  if (body === null) return null;
  const { at: inBody, rest } = parseWhen(body.replace(/[.!?]+$/, ""), msg.sentAt);
  // The date can sit before "I'll" ("Next week we'll plan the offsite"): fall back to the whole sentence.
  const at = inBody ?? parseWhen(sentence, msg.sentAt).at;
  let text = rest;
  if (mine && person) text = text.replace(/\b(?:you|u)\b/i, person);
  if (!mine) text = text.replace(/\b(?:you|u)\b/i, "me").replace(/\byour\b/i, "my");
  // "Yes, will do by EOD": the date took the only other word. Still my promise; when it answers a
  // request, the request's wording is kept instead (see `answers` above).
  const title = tidyTitle(text).length >= 3 ? tidyTitle(text) : at !== null ? "Will do" : "";
  if (title.length < 3) return null;
  return {
    kind: "promise",
    ref: msg.ref,
    quote: raw,
    title,
    direction: mine ? "i_owe" : "owed_to_me",
    person,
    dueAt: at,
    confidence: (hinglish ? 0.8 : 0.9) - (at === null ? 0.15 : 0),
  };
}

function requestIn(sentence: string, msg: ChatMessage, mine: boolean, person: string): Omit<Found, "mine" | "index"> | null {
  const s = sentence.replace(/[.!?]+$/, "").trim();
  if (SARCASM.test(s) || THIRD_PERSON.test(s)) return null;
  let body: string;
  const m = s.match(REQUEST);
  const hi = !m && HI_REQUEST.test(s);
  if (m && NOT_A_REQUEST.test(m[1])) return null;
  if (m) body = m[1];
  else if (hi) body = s;
  else if (DEADLINE.test(s) && !NOT_A_TASK.test(s) && !NEGATION.test(withoutMovedDate(s)) && !HI_PROMISE.test(s) && /^[A-Za-z]/.test(s) && s.split(/\s+/).length >= 3 && !/\?$/.test(sentence)) body = s;
  else return null;
  const { at, rest } = parseWhen(body, msg.sentAt);
  if (!m && !hi && at === null) return null; // a bare instruction needs a real date to count
  let text = rest;
  if (!mine) text = text.replace(/\b(?:you|u)\b/i, "me").replace(/\byour\b/i, "my");
  const title = tidyTitle(text.replace(/\?$/, ""));
  if (title.length < 3) return null;
  return {
    kind: "request",
    ref: msg.ref,
    quote: sentence,
    title,
    direction: mine ? "owed_to_me" : "i_owe",
    person,
    dueAt: at,
    confidence: at === null ? 0.5 : 0.65,
  };
}

/** Paste mode / tests: "Name: text" lines, one message per line, all sent at `now`. "Me" is the user. */
export function extractFromText(text: string, source: "whatsapp" | "email" = "whatsapp", now = Date.now()): Candidate[] {
  const msgs: ChatMessage[] = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l, i) => {
      const m = l.match(/^([A-Za-z][\w .'-]{0,24}?):\s+(.*)$/);
      return { source, ref: `paste#${i + 1}`, sender: m ? m[1] : "Me", sentAt: now, text: m ? m[2] : l };
    });
  return extractWithRules(msgs, ["me"]);
}
