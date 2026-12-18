#!/usr/bin/env node
/**
 * fix-manifest-v3 — восстановление манифеста из бэкапа pre-g81-r8 + удаление
 * хвостового дубля инварианта v3 ПОСТРОЧНО (без regex-охвата через весь документ).
 */
import { readFileSync, writeFileSync, openSync, fsyncSync, closeSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const P = (...s) => path.join(ROOT, ...s);
const REL = "docs/NEXUS-WORKS-MANIFEST.md";
const BK = P(".backups", "pre-g81-r8", REL);
const die = (m) => { console.error("[manifest] FAIL:", m); process.exit(1); };

if (!existsSync(BK)) die("нет бэкапа " + BK);
const cur = readFileSync(P(REL), "utf8").replace(/\r\n/g, "\n");
const bkRaw = readFileSync(BK, "utf8");
const crlf = bkRaw.includes("\r\n");
const lines = bkRaw.replace(/\r\n/g, "\n").split("\n");

console.log("[manifest] сейчас в файле строк:", cur.split("\n").length);
console.log("[manifest] в бэкапе строк:", lines.length);
console.log("[manifest] инвариант 13 сейчас:", cur.includes("13. LM Studio") ? "есть" : "ОТСУТСТВУЕТ");
console.log("[manifest] инвариант 13 в бэкапе:", lines.some((l) => l.includes("13. LM Studio")) ? "есть" : "ОТСУТСТВУЕТ");

const MARK = "2. (v3, 2026-12-18, G8.1-final)";
const hits = [];
lines.forEach((l, i) => { if (l.includes(MARK)) hits.push(i); });
console.log("[manifest] вхождений v3 в бэкапе:", hits.length);
if (hits.length === 0) die("в бэкапе нет канона v3 — не трогаю, пришли вывод");

let out = lines;
if (hits.length > 1) {
  const last = hits[hits.length - 1];
  let end = lines.length - 1;
  for (let i = last; i < lines.length; i++) {
    if (lines[i].includes("Остальные 12 заповедей")) { end = i; break; }
  }
  let start = last;
  while (start > 0 && lines[start - 1].trim() === "") start--;
  out = lines.slice(0, start).concat(lines.slice(end + 1));
  console.log("[manifest] удалён хвостовой дубль: строки", start + 1, "-", end + 1);
}
while (out.length > 1 && out[out.length - 1].trim() === "" && out[out.length - 2].trim() === "") out.pop();

const body = out.join("\n");
const fd = openSync(P(REL), "w");
try { writeFileSync(fd, crlf ? body.replace(/\n/g, "\r\n") : body); fsyncSync(fd); } finally { closeSync(fd); }

const chk = readFileSync(P(REL), "utf8").replace(/\r\n/g, "\n");
const count = (chk.match(/2\. \(v3, 2026-12-18, G8\.1-final\)/g) || []).length;
const checks = [
  ["инвариант v3 ровно один", count === 1],
  ["инвариант 3 на месте", chk.includes("3. Один небundled-скилл на роль")],
  ["инвариант 13 на месте", chk.includes("13. LM Studio")],
  ["сводка МАНИФЕСТА на месте", chk.includes("# МАНИФЕСТ NEXUS WORKS")],
  ["заголовок Хартии v3", chk.includes("Хартия инвариантов v3")],
  ["старый инвариант 2 удалён", !chk.includes("2. Родитель in_review, done — только дети")],
];
console.log("\n=== ПРОВЕРКА С ДИСКА ===");
let bad = 0;
for (const [n, ok] of checks) { console.log("  " + (ok ? "OK  " : "FAIL") + " " + n); if (!ok) bad++; }
console.log("\n" + (bad ? "ВНИМАНИЕ: " + bad + " не прошли" : "МАНИФЕСТ ВОССТАНОВЛЕН"));
process.exit(bad ? 1 : 0);
