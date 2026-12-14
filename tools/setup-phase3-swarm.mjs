#!/usr/bin/env node
import fs from "node:fs";

const BASE = "http://127.0.0.1:3100";
const CID = "26398ef0-b096-435c-83cb-e4cac51361ea";
const DIRECTOR_ID = "dcfe43b4-af85-46c3-88b9-b8bd1607f74d";

async function api(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: { "Content-Type": "application/json", ...opts.headers },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    throw new Error(`${opts.method || "GET"} ${path} -> ${res.status}: ${text}`);
  }
  return json;
}

(async () => {
  // 1. Register audit-reviewer skill in Paperclip if missing
  const skills = await api(`/api/companies/${CID}/skills`);
  if (!skills.some((s) => s.name === "audit-reviewer" || s.key === "audit-reviewer")) {
    const skillMd = fs.readFileSync("skills/audit-reviewer/SKILL.md", "utf8");
    try {
      await api(`/api/companies/${CID}/skills`, {
        method: "POST",
        body: JSON.stringify({
          name: "audit-reviewer",
          key: "audit-reviewer",
          slug: "audit-reviewer",
          description: "Read-only code, CSS, and security audit reviewer reporting privately to Director",
          content: skillMd,
        }),
      });
      console.log("Created skill: audit-reviewer");
    } catch (e) {
      console.warn("Skill API registration note (local SKILL.md active):", e.message);
    }
  } else {
    console.log("Skill already exists: audit-reviewer");
  }

  // 2. Align existing 3 agents
  const agents = await api(`/api/companies/${CID}/agents`);
  const director = agents.find((a) => a.id === DIRECTOR_ID);
  if (!director) throw new Error("Director agent not found");

  const bridgeAdapter = {
    command: "node",
    args: ["C:\\PAPERCLIP\\nexus-bridge.mjs"],
  };

  await api(`/api/agents/${DIRECTOR_ID}`, {
    method: "PATCH",
    body: JSON.stringify({
      role: "ceo",
      status: "idle",
      reportsTo: null,
      adapterType: "process",
      adapterConfig: {
        ...director.adapterConfig,
        ...bridgeAdapter,
      },
      runtimeConfig: {
        ...director.runtimeConfig,
        heartbeat: { enabled: false, maxConcurrentRuns: 1 },
      },
    }),
  });

  await api(`/api/agents/56ee7eca-3c58-4718-a020-d93b9d0ed193`, {
    method: "PATCH",
    body: JSON.stringify({
      role: "general",
      status: "idle",
      reportsTo: DIRECTOR_ID,
      adapterType: "process",
      adapterConfig: bridgeAdapter,
      runtimeConfig: { heartbeat: { enabled: false, maxConcurrentRuns: 1 } },
    }),
  });

  await api(`/api/agents/f3b10c1d-e217-4939-aef2-cbd20e3a514e`, {
    method: "PATCH",
    body: JSON.stringify({
      role: "general",
      status: "idle",
      reportsTo: DIRECTOR_ID,
      adapterType: "process",
      adapterConfig: bridgeAdapter,
      runtimeConfig: { heartbeat: { enabled: false, maxConcurrentRuns: 1 } },
    }),
  });

  // 3. Create Backend-Bot-Engineer and Nexus-Auditor if missing
  const needed = [
    {
      name: "Backend-Bot-Engineer",
      urlKey: "backend-bot-engineer",
      role: "general",
      reportsTo: DIRECTOR_ID,
      adapterType: "process",
      adapterConfig: bridgeAdapter,
      runtimeConfig: { heartbeat: { enabled: false, maxConcurrentRuns: 1 } },
    },
    {
      name: "Nexus-Auditor",
      urlKey: "nexus-auditor",
      role: "general",
      reportsTo: DIRECTOR_ID,
      adapterType: "process",
      adapterConfig: bridgeAdapter,
      runtimeConfig: { heartbeat: { enabled: false, maxConcurrentRuns: 1 } },
    },
  ];

  for (const spec of needed) {
    const existing = agents.find(
      (a) => a.urlKey === spec.urlKey || a.name.toLowerCase() === spec.name.toLowerCase()
    );
    if (existing) {
      await api(`/api/agents/${existing.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          role: spec.role,
          status: "idle",
          reportsTo: DIRECTOR_ID,
          adapterType: "process",
          adapterConfig: bridgeAdapter,
          runtimeConfig: spec.runtimeConfig,
        }),
      });
      console.log(`Updated agent: ${spec.name} (${existing.id})`);
    } else {
      const created = await api(`/api/companies/${CID}/agents`, {
        method: "POST",
        body: JSON.stringify(spec),
      });
      console.log(`Created agent: ${spec.name} (${created.id})`);
    }
  }

  // 4. Print verified 5-role roster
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