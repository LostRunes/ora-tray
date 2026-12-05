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
  const bin = atob(s.replace(/[^A-Za-z0-9+/=]/g, ""));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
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

export function decodeWords(s: string): string {
  return s
    .replace(/\?=\s+=\?/g, "?==?") // whitespace between encoded words is dropped
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, cs: string, enc: string, data: string) =>
      bytesToText(enc.toUpperCase() === "B" ? base64Bytes(data) : qpBytes(data, true), cs),
    );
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

/** The readable text of a MIME entity: first text/plain, else text/html without tags. */
function textOf(h: Headers, body: string): string {
  const type = (h["content-type"] ?? "text/plain").toLowerCase();
  if (type.startsWith("multipart/")) {
    const boundary = param(h["content-type"] ?? "", "boundary");
    if (!boundary) return "";
    const parts = body
      .split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?\\s*\\r?\\n`))
      .slice(1)
      .map((p) => {
        const [ph, pb] = splitHeadBody(p);
        return { h: parseHeaders(ph), b: pb };
      });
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
      .replace(/<(?:br|\/p|\/div|\/li)[^>]*>/gi, "\n")
      .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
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
    if (/^On\b.*\bwrote:\s*$/.test(l) || (/^On\b/.test(l) && /wrote:\s*$/.test(next))) break;
    if (/^From:\s.+/.test(l) && /^(Sent|Date|To):\s/.test(next)) break; // Outlook-style quoted header
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join("\n").trim();
}

export function parseEml(raw: string, fileName: string): ChatMessage | null {
  const [head, body] = splitHeadBody(raw);
  const h = parseHeaders(head);
  if (!h.from) return null;
  const text = stripQuoted(textOf(h, body));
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
    const m = parseEml(f.text, f.name);
    if (m) messages.push(m);
    else failed.push(f.name);
  }
  messages.sort((a, b) => a.sentAt - b.sentAt);
  return { messages, failed };
}
