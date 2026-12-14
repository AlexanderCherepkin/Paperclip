#!/usr/bin/env node
import fs from "node:fs";

const BASE = process.env.PAPERCLIP_API_URL || "http://127.0.0.1:3100";
const CID = process.env.PAPERCLIP_COMPANY_ID || "26398ef0-b096-435c-83cb-e4cac51361ea";
const DIRECTOR_ID = "dcfe43b4-af85-46c3-88b9-b8bd1607f74d";

async function api(path, opts = {}) {
  const headers = { ...opts.headers };
  if (opts.body !== undefined && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`${BASE}${path}`, { ...opts, headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    throw new Error(`${opts.method || "GET"} ${path} -> ${res.status}: ${text}`);
  }
  return json;
}

(async () => {
  // 1. Register universal-game-architect skill in Paperclip if missing
  const skills = await api(`/api/companies/${CID}/skills`);
  if (!skills.some((s) => s.name === "universal-game-architect" || s.key === "universal-game-architect")) {
    const skillMd = fs.readFileSync("skills/universal-game-architect/SKILL.md", "utf8");
    try {
      await api(`/api/companies/${CID}/skills`, {
        method: "POST",
        body: JSON.stringify({
          name: "universal-game-architect",
          key: "universal-game-architect",
          slug: "universal-game-architect",
          description: "Проектирование и генерация браузерных 2D-игр на Phaser 3 с процедурными ассетами",
          content: skillMd,
        }),
      });
      console.log("Created skill: universal-game-architect");
    } catch (e) {
      console.warn("Skill API registration note (local SKILL.md active):", e.message);
    }
  } else {
    console.log("Skill already exists: universal-game-architect");
  }

  // 2. Create or align Games-Engineer agent
  const agents = await api(`/api/companies/${CID}/agents`);
  const bridgeAdapter = {
    command: "node",
    args: ["C:\\PAPERCLIP\\nexus-bridge.mjs"],
  };

  const spec = {
    name: "Games-Engineer",
    urlKey: "games-engineer",
    role: "general",
    reportsTo: DIRECTOR_ID,
    adapterType: "process",
    adapterConfig: bridgeAdapter,
    runtimeConfig: { heartbeat: { enabled: false, maxConcurrentRuns: 1 } },
  };

  let targetAgent = agents.find(
    (a) => a.urlKey === spec.urlKey || a.name.toLowerCase() === spec.name.toLowerCase()
  );

  if (targetAgent) {
    targetAgent = await api(`/api/agents/${targetAgent.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        role: spec.role,
        reportsTo: DIRECTOR_ID,
        adapterType: "process",
        adapterConfig: bridgeAdapter,
        runtimeConfig: spec.runtimeConfig,
      }),
    });
    console.log(`Updated agent: Games-Engineer (${targetAgent.id})`);
  } else {
    targetAgent = await api(`/api/companies/${CID}/agents`, {
      method: "POST",
      body: JSON.stringify(spec),
    });
    console.log(`Created agent: Games-Engineer (${targetAgent.id})`);
  }

  // 3. Activate agent from paused -> idle (no body / no JSON Content-Type)
  await api(`/api/agents/${targetAgent.id}/clear-error`, { method: "POST" }).catch(() => {});
  await api(`/api/agents/${targetAgent.id}/resume`, { method: "POST" });

  // 4. Print verified roster
  const finalAgents = await api(`/api/companies/${CID}/agents`);
  console.table(
    finalAgents.map((a) => ({
      id: a.id,
      name: a.name,
      urlKey: a.urlKey,
      role: a.role,
      status: a.status,
      reportsTo: a.reportsTo,
      maxRuns: a.runtimeConfig?.heartbeat?.maxConcurrentRuns,
    }))
  );
})();