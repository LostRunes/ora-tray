// Scores an extractor on testdata/ against the hand labels in testdata/expected.json.
//   npm run eval                       on-device rules
//   GROQ_API_KEY=gsk_... npm run eval -- --ai   also the Groq extractor (key from the environment only)
// Prints precision / recall / F1, due-date and person accuracy, and every miss.

process.env.TZ = "Asia/Kolkata"; // the test data is written in IST

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { api } from "../src/api";
import type { Candidate, ChatMessage, Extractor } from "../src/extract/types";
import { groqExtractor } from "../src/extract/groq";
import { ruleExtractor } from "../src/extract/rules";
import { parseEmlFiles } from "../src/importers/eml";
import { parseWhatsApp } from "../src/importers/whatsapp";

const root = join(import.meta.dirname, "..", "testdata");

interface Label {
  file: string;
  match: string;
  direction: string;
  person: string;
  due: string | null;
}

export function loadTestData() {
  const chatText = readFileSync(join(root, "whatsapp_chat.txt"), "utf8");
  const chat = parseWhatsApp(chatText, "whatsapp_chat.txt").messages;
  const emailFiles = readdirSync(join(root, "emails"))
    .filter((f) => f.endsWith(".eml"))
    .map((name) => ({ name, text: readFileSync(join(root, "emails", name), "utf8") }));
  const emails = parseEmlFiles(emailFiles).messages;
  const fileOf = new Map<string, string>();
  chat.forEach((m) => fileOf.set(m.ref, "whatsapp_chat.txt"));
  emails.forEach((m) => fileOf.set(m.ref, emailFiles.find((f) => f.text.includes(m.ref))?.name ?? m.ref));
  const labels = JSON.parse(readFileSync(join(root, "expected.json"), "utf8"));
  return { chat, emails, fileOf, labels: labels.promises as Label[], me: labels.me as string[] };
}

const day = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export async function score(ex: Extractor, verbose = true) {
  const { chat, emails, fileOf, labels, me } = loadTestData();
  const byRef = new Map<string, ChatMessage>([...chat, ...emails].map((m) => [m.ref, m]));
  const t0 = performance.now();
  const found: Candidate[] = [...(await ex.extract(chat, me)), ...(await ex.extract(emails, me))];
  const ms = performance.now() - t0;

  const unmatched = [...labels];
  const tp: { c: Candidate; l: Label }[] = [];
  const fp: Candidate[] = [];
  for (const c of found) {
    const msg = byRef.get(c.ref);
    const i = unmatched.findIndex((l) => l.file === fileOf.get(c.ref) && msg?.text.includes(l.match) && l.direction === c.direction);
    if (i >= 0) tp.push({ c, l: unmatched.splice(i, 1)[0] });
    else fp.push(c);
  }
  const P = tp.length / Math.max(1, tp.length + fp.length);
  const Rc = tp.length / labels.length;
  const F1 = (2 * P * Rc) / Math.max(1e-9, P + Rc);
  const dated = tp.filter((x) => x.l.due !== null);
  const dueOk = dated.filter((x) => x.c.dueAt !== null && day(x.c.dueAt) === x.l.due!.slice(0, 10)).length;
  const personOk = tp.filter((x) => x.c.person.toLowerCase() === x.l.person.toLowerCase()).length;
  const result = {
    extractor: ex.label,
    messages: chat.length + emails.length,
    labels: labels.length,
    found: found.length,
    tp: tp.length,
    fp: fp.length,
    fn: unmatched.length,
    precision: P,
    recall: Rc,
    f1: F1,
    dueDay: `${dueOk}/${dated.length}`,
    person: `${personOk}/${tp.length}`,
    ms: Math.round(ms),
  };
  if (verbose) {
    console.log(`\n== ${ex.label} on ${result.messages} messages (${labels.length} labelled promises)`);
    console.log(
      `precision ${(P * 100).toFixed(0)}%  recall ${(Rc * 100).toFixed(0)}%  F1 ${(F1 * 100).toFixed(0)}%  ` +
        `due day right ${result.dueDay}  person right ${result.person}  time ${result.ms} ms`,
    );
    for (const c of fp) console.log(`  FP  [${fileOf.get(c.ref)}] "${c.quote}" -> ${c.direction} ${c.person} "${c.title}"`);
    for (const l of unmatched) console.log(`  FN  [${l.file}] "${l.match}" (${l.direction} ${l.person})`);
    for (const x of dated.filter((x) => !(x.c.dueAt !== null && day(x.c.dueAt) === x.l.due!.slice(0, 10))))
      console.log(`  DUE [${x.l.file}] "${x.l.match}": got ${x.c.dueAt ? new Date(x.c.dueAt).toString().slice(0, 21) : "none"}, expected ${x.l.due}`);
    for (const x of tp.filter((x) => x.c.person.toLowerCase() !== x.l.person.toLowerCase()))
      console.log(`  WHO [${x.l.file}] "${x.l.match}": got "${x.c.person}", expected ${x.l.person}`);
  }
  return result;
}

const isMain = process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/eval-extractor.ts");
if (isMain) {
  const rows = [await score(ruleExtractor)];
  if (process.argv.includes("--ai")) {
    const key = process.env.GROQ_API_KEY;
    if (!key) throw new Error("Set GROQ_API_KEY in the environment for --ai");
    // Outside the desktop app there is no Rust side: call Groq directly with the same prompt.
    api.aiChat = async (system: string, user: string) => {
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-oss-120b", // keep in step with src-tauri/src/ai.rs
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      if (!r.ok) throw new Error(`Groq HTTP ${r.status}: ${await r.text()}`);
      return (await r.json()).choices[0].message.content as string;
    };
    rows.push(await score(groqExtractor));
  }
  console.log("\n| Extractor | Precision | Recall | F1 | Due day right | Person right | Time |");
  console.log("|---|---|---|---|---|---|---|");
  for (const r of rows)
    console.log(
      `| ${r.extractor} | ${(r.precision * 100).toFixed(0)}% (${r.tp}/${r.tp + r.fp}) | ${(r.recall * 100).toFixed(0)}% (${r.tp}/${r.labels}) | ${(r.f1 * 100).toFixed(0)}% | ${r.dueDay} | ${r.person} | ${r.ms} ms |`,
    );
}
