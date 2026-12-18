#!/usr/bin/env node
/**
 * patch-r9-narration-guard — G8.1-final / R9: закрытие прод-дыры «заявил делегирование, 0 детей».
 * Если rawMarkers.length === 0 AND delegatedCount === 0 AND llmOutput содержит ключевые слова
 * делегирования ("delegate", "assigned", "Aliased", "delegat") — один retry-оборот с усиленным
 * system-сообщением, принуждающим к маркерному формату ===DELEGATE: Имя | ТЗ===.
 * Снова 0 → throw (watchdog эскалирует, ≤2 попыток, инвариант сохранён).
 */
import { readFileSync, writeFileSync, openSync, fsyncSync, closeSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const P = (...s) => path.join(ROOT, ...s);
const BK = P(".backups", "pre-r9");
const log = (...a) => console.log("[R9]", ...a);
const die = (m) => { console.error("[R9] FAIL:", m); process.exit(1); };

const REL = "nexus-bridge.mjs";
if (!existsSync(P(REL))) die("нет " + REL);
const raw = readFileSync(P(REL), "utf8");
const crlf = raw.includes("\r\n");
const lines = raw.replace(/\r\n/g, "\n").split("\n");

// Якорь 1: конец блока делегирования (перед блоком аудитора)
const AUDITOR_BLOCK = "  // 5. Приватный отчёт аудитора директору в комментарии";
const idx1 = lines.findIndex((l) => l.includes(AUDITOR_BLOCK));
if (idx1 < 0) die("якорь блока аудитора не найден");

// Якорь 2: delegatedCount объявлен в блоке делегирования
const DELEGATED_DECL = "let delegatedCount = 0;";
const idx2 = lines.findIndex((l) => l.includes(DELEGATED_DECL));
if (idx2 < 0) die("delegatedCount не объявлен");

log("якоря найдены: auditor_block=" + idx1, "delegatedCount=" + idx2);

// Бэкап
mkdirSync(BK, { recursive: true });
copyFileSync(P(REL), path.join(BK, REL));
log("бэкап:", BK);

// R9: вставляем retry-блок перед блоком аудитора
const R9 = `
  // R9 (G8.1-final / narration-guard): если директор заявил делегирование, но 0 детей создано — retry с маркерным форматом.
  const claimedDelegation = /\\b(delegat|assign|handoff)\\w*/i.test(llmOutput);
  if (rawMarkers.length === 0 && delegatedCount === 0 && claimedDelegation && privileges.canCreateIssues) {
    logger.warn(\`[\${agentName}] R9: claimed delegation but 0 children — retrying with marker format\`);
    const repairSystem = \`CRITICAL: You must delegate using the format:
===DELEGATE: AgentName | Task description===
Example:
===DELEGATE: Alias-frontend | Create index.html===
Do NOT just describe what you would do — call the tool or emit the marker.
Available agents: \${specialistTargets.map(a => a.name).join(", ")}\`;
    const repairMessages = [
      { role: "system", content: repairSystem },
      { role: "user", content: issue.description || issue.title }
    ];
    try {
      const repairResponse = await llmClient.chat(repairMessages, {
        role: isDirectorRole ? "director" : "executor",
        reasoning: "off",
        preserveReasoning: false,
        maxTokens: safeMaxTokens,
        firstTokenTimeoutMs: isAuditor ? (config.FIRST_TOKEN_AUDITOR_MS || 240000) : undefined,
        signal: abortController.signal,
        onChunk: () => watchdog?.recordActivity(),
        runId: issueKey + "-repair",
        issueKey: issueKey
      });
      let repairOutput = "";
      if (repairResponse && typeof repairResponse[Symbol.asyncIterator] === "function") {
        for await (const chunk of repairResponse) repairOutput += typeof chunk === "string" ? chunk : (chunk?.content || "");
      } else if (typeof repairResponse === "string") repairOutput = repairResponse;
      else if (repairResponse && typeof repairResponse === "object") repairOutput = repairResponse.content || "";
      const repairMarkers = extractDelegations({ content: repairOutput, toolCalls: [] });
      if (repairMarkers.length > 0) {
        const validRepair = filterValidDelegates(repairMarkers, cachedAgents);
        for (const marker of validRepair) {
          const child = await delegateTask(paperclipApiClient, {
            companyId: resolvedCompanyId,
            parentIssueId: issue.id,
            assigneeName: marker.assigneeName,
            taskDescription: marker.taskDescription,
            parentDir: workspaceDir,
            parentIssue: issue
          });
          delegatedCount++;
          logger.log(\`[\${agentName}] R9 repair: delegated \${child.identifier || child.id} -> \${marker.assigneeName}\`);
        }
      }
      if (delegatedCount === 0) {
        throw new Error("R9 repair failed: still 0 children after retry (claimed delegation)");
      }
    } catch (e) {
      throw new Error(\`R9 narration-guard: \${e.message}\`);
    }
  }
`;

lines.splice(idx1, 0, R9);
const body = lines.join("\n");
const fd = openSync(P(REL), "w");
try { writeFileSync(fd, crlf ? body.replace(/\n/g, "\r\n") : body); fsyncSync(fd); } finally { closeSync(fd); }
log("записано (fsync, EOL сохранён)");

// Syntax check + автооткат
const chk = spawnSync(process.execPath, ["--check", P(REL)], { encoding: "utf8" });
if (chk.status !== 0) {
  copyFileSync(path.join(BK, REL), P(REL));
  die("синтаксис сломан:\n" + chk.stderr + "\nАВТООТКАТ выполнен");
}
log("node --check OK");

// Проверка с диска
const final = readFileSync(P(REL), "utf8");
const checks = [
  ["R9 блок добавлен", final.includes("R9 (G8.1-final / narration-guard)")],
  ["R9 retry с repairSystem", final.includes("repairSystem = `CRITICAL:")],
  ["R9 throw при 0 детей", final.includes("R9 repair failed: still 0 children")],
  ["delegatedCount инкрементируется в repair", final.includes("delegatedCount++")],
];
console.log("\n=== ПРОВЕРКА С ДИСКА ===");
let bad = 0;
for (const [n, ok] of checks) { console.log("  " + (ok ? "OK  " : "FAIL") + " " + n); if (!ok) bad++; }
console.log("\n" + (bad ? "ВНИМАНИЕ: " + bad + " не прошли" : "R9 APPLIED: все " + checks.length + " проверок зелёные"));
console.log("\nДальше:\n  node tools/test-delegate.mjs\n  node tools/verify-all.mjs");
process.exit(bad ? 1 : 0);

