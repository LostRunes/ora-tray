process.env.TZ = "Asia/Kolkata";

import assert from "node:assert/strict";
import { test } from "node:test";
import { toInternational } from "./phone";
import { monthGrid } from "./ui/DatePicker";

test("phone: picked country code is added unless the number has its own", () => {
  assert.equal(toInternational("7667408570", "IN"), "+917667408570");
  assert.equal(toInternational("076674 08570", "IN"), "+917667408570"); // trunk 0 dropped
  assert.equal(toInternational("+44 7700 900123", "IN"), "+447700900123");
  assert.equal(toInternational("(415) 555-0100", "US"), "+14155550100");
  assert.equal(toInternational("  ", "IN"), "");
});

test("calendar: Monday-first weeks covering the whole month", () => {
  const days = monthGrid(2026, 11); // December 2026 starts on a Tuesday
  assert.equal(days.length % 7, 0);
  assert.equal(new Date(days[0]).getDay(), 1);
  assert.equal(new Date(days[0]).getDate(), 30); // Mon 30 Nov
  assert.ok(days.some((d) => new Date(d).getMonth() === 11 && new Date(d).getDate() === 31));
  assert.equal(new Set(days).size, days.length);
});
