// .eml (RFC 822 / MIME) -> ChatMessage. Small hand-written parser:
// * unfolds headers, decodes RFC 2047 words (=?UTF-8?B?...?=, =?UTF-8?Q?...?=)
// * walks multipart bodies to the first text/plain part (falls back to text/html without tags)
// * decodes quoted-printable and base64, honours the charset when the browser knows it
// * drops the quoted reply ("> ..." lines, "On ... wrote:", "-----Original Message-----") and
//   the signature ("-- "), so a promise quoted from an earlier email isn't counted twice

import type { ChatMessage } from "../extract/types";

type Headers = Record<string, string>;

function splitHeadBody(raw: string): [string, string] {
  const m = raw.match(/\r?\n\r?\n/);
  if (!m || m.index === undefined) return [raw, ""];
  return [raw.slice(0, m.index), raw.slice(m.index + m[0].length)];
}

function parseHeaders(head: string): Headers {
  const out: Headers = {};
  const unfolded = head.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    if (!(k in out)) out[k] = line.slice(i + 1).trim();
  }
  return out;
}

function bytesToText(bytes: Uint8Array, charset = "utf-8"): string {
  try {
    return new TextDecoder(charset.toLowerCase()).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function base64Bytes(s: string): Uint8Array {
  // Tolerant: drop stray characters and a dangling partial group instead of throwing.
  let clean = s.replace(/[^A-Za-z0-9+/]/g, "");
  if (clean.length % 4 === 1) clean = clean.slice(0, -1);
  clean += "=".repeat((4 - (clean.length % 4)) % 4);
  try {
    return Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
  } catch {
    return new Uint8Array();
  }
}

function qpBytes(s: string, header = false): Uint8Array {
  const src = (header ? s.replace(/_/g, " ") : s).replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "=" && /^[0-9A-Fa-f]{2}$/.test(src.slice(i + 1, i + 3))) {
      out.push(parseInt(src.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      for (const b of new TextEncoder().encode(c)) out.push(b);
    }
  }
  return Uint8Array.from(out);
}

const WORD = /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g;
const WORD_RUN = /=\?[^?]+\?[bBqQ]\?[^?]*\?=(?:\s*=\?[^?]+\?[bBqQ]\?[^?]*\?=)*/g;

export function decodeWords(s: string): string {
  // A run of adjacent encoded words is decoded as one byte string: a multibyte character
  // (Devanagari, emoji) may be split across two words. Whitespace between them is dropped.
  return s.replace(WORD_RUN, (run) => {
    const words = [...run.matchAll(WORD)];
    const bytes: number[] = [];
    for (const w of words) bytes.push(...(w[2].toUpperCase() === "B" ? base64Bytes(w[3]) : qpBytes(w[3], true)));
    return bytesToText(Uint8Array.from(bytes), words[0][1]);
  });
}

function param(value: string, name: string): string | undefined {
  const m = value.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i"));
  return m ? (m[1] ?? m[2]) : undefined;
}

function decodeBody(body: string, h: Headers): string {
  const enc = (h["content-transfer-encoding"] ?? "").toLowerCase();
  const charset = param(h["content-type"] ?? "", "charset") ?? "utf-8";
  if (enc === "base64") return bytesToText(base64Bytes(body), charset);
  if (enc === "quoted-printable") return bytesToText(qpBytes(body), charset);
  return body;
}

const NAMED: Record<string, string> = {
  nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–", hellip: "…", bull: "•",
  middot: "·", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", rupee: "₹", zwnj: "", zwj: "",
};

/** The readable text of a MIME entity: first text/plain, else text/html without tags. */
function textOf(h: Headers, body: string): string {
  const type = (h["content-type"] ?? "text/plain").toLowerCase();
  if (type.startsWith("multipart/")) {
    const boundary = param(h["content-type"] ?? "", "boundary");
    if (!boundary) return "";
    const parts = body
      .split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?[ \\t]*(?:\\r?\\n|$)`))
      .slice(1)
      .filter((p) => p.trim() !== "") // the epilogue after the closing boundary
      .map((p) => {
        // a part with no headers starts with the blank line itself
        const [ph, pb] = /^\r?\n/.test(p) ? ["", p.replace(/^\r?\n/, "")] : splitHeadBody(p);
        return { h: parseHeaders(ph), b: pb };
      })
      // attached files (notes.txt, invoice.pdf) are not the message
      .filter((p) => !/attachment|filename\s*=/i.test(p.h["content-disposition"] ?? "") && !/\bname\s*=/i.test(p.h["content-type"] ?? ""));
    const plain = parts.find((p) => (p.h["content-type"] ?? "text/plain").toLowerCase().startsWith("text/plain"));
    if (plain) return textOf(plain.h, plain.b);
    for (const p of parts) {
      const t = textOf(p.h, p.b);
      if (t.trim()) return t;
    }
    return "";
  }
  const text = decodeBody(body, h);
  if (type.startsWith("text/html")) {
    return text
      .replace(/<(head|style|script)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "")
      .replace(/<(?:br|\/p|\/div|\/li|\/h\d)[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
      .replace(/&(nbsp|rsquo|lsquo|rdquo|ldquo|mdash|ndash|hellip|bull|middot|copy|reg|trade|euro|pound|rupee|zwnj|zwj);/g, (_, n: string) => NAMED[n])
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }
  return type.startsWith("text/") ? text : "";
}

/** Only the new part of a reply: no quoted history, no signature. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const next = lines[i + 1] ?? "";
    if (/^--\s?$/.test(l)) break; // signature
    if (/^-{3,}\s*Original Message\s*-{3,}/i.test(l) || /^_{10,}$/.test(l.trim())) break;
    // Gmail's "On Tue, 1 Dec 2026 at 10:00, Priya <p@x.com> wrote:" may be wrapped over up to 3 lines
    if (/^On\b/.test(l) && [l, next, lines[i + 2] ?? ""].some((x) => /\bwrote:\s*$/.test(x))) break;
    // Outlook-style quoted header, also "*From:* / *Sent:*" when bold survives as asterisks
    if (/^\*?From:\*?\s.+/.test(l) && /^\*?(Sent|Date|To):\*?\s/.test(next)) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join("\n").trim();
}

export function parseEml(raw: string, fileName: string): ChatMessage | null {
  const [head, body] = splitHeadBody(raw);
  const h = parseHeaders(head);
  if (!h.from) return null;
  // Plain-text mail is often hard-wrapped at ~72 columns: join lines inside a paragraph so
  // "...to Priya by\nFriday 5pm." stays one sentence and keeps its date. Lists stay split.
  const text = stripQuoted(textOf(h, body)).replace(/([^\n])\n(?![\n\-*•]|\s*\d+[.)]\s)/g, "$1 ");
  const date = Date.parse(h.date ?? "");
  const subject = decodeWords(h.subject ?? "").replace(/^(?:(?:re|fwd?|aw):\s*)+/i, "");
  return {
    source: "email",
    ref: h["message-id"]?.replace(/[<>]/g, "") || fileName,
    sender: decodeWords(h.from),
    to: decodeWords(h.to ?? ""),
    sentAt: Number.isFinite(date) ? date : Date.now(),
    subject,
    text,
  };
}

export function parseEmlFiles(files: { name: string; text: string }[]): { messages: ChatMessage[]; failed: string[] } {
  const messages: ChatMessage[] = [];
  const failed: string[] = [];
  for (const f of files) {
    try {
      const m = parseEml(f.text, f.name);
      if (m) messages.push(m);
      else failed.push(f.name);
    } catch {
      failed.push(f.name); // one broken file must not stop the import
    }
  }
  messages.sort((a, b) => a.sentAt - b.sentAt);
  return { messages, failed };
}
