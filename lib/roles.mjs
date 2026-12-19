#!/usr/bin/env node
/**
 * roles — маппинг агента к роли, скиллу и матрице привилегий.
 *
 * Правила:
 * - PAPERCLIP_AGENT_ID из env → GET /api/agents/:id → agent
 * - Маппинг ролей по name/urlKey, не по role (enum ролей неполный — U-07)
 * - Один скилл на роль (инвариант 3, ≤2500 токенов)
 * - Матрица привилегий в коде моста, гранты API справочные (§4.10)
 *
 * Запуск тестов: cd C:\PAPERCLIP && node tools\test-roles.mjs
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const MAX_SKILL_CHARS = 8750; // ~2500 токенов
const API_TIMEOUT_MS = 30000;

const ATLAS_QA_ADDENDUM = [
  "",
  "## Atlas-CSS UI/UX & QA Rules (No Network)",
  "- Work strictly inside the assigned workspace directory; do not invoke external network calls.",
  "- Enforce semantic HTML5, consistent CSS custom properties/tokens, balanced braces, responsive layout (mobile + desktop), and WCAG AA contrast.",
  "- Fix visual/layout defects directly in CSS/HTML; flag ambiguous UX trade-offs for human review."
].join("\n");

export class RoleNotFoundError extends Error {
  constructor(agentName) {
    super(`role not found for agent: ${agentName}`);
    this.name = "RoleNotFoundError";
    this.agentName = agentName;
  }
}

export class SkillNotFoundError extends Error {
  constructor(roleName) {
    super(`skill not found for role: ${roleName}`);
    this.name = "SkillNotFoundError";
    this.roleName = roleName;
  }
}

// Маппинг ролей: name/urlKey → { role, skillKey, privileges }
const ROLE_MAP = {
  "alias-director-general": {
    role: "director",
    skillKey: "deep-reasoning-architect",
    privileges: {
      canCreateIssues: true,
      canReadIssues: true,
      canUpdateIssues: true,
      canArchiveIssues: true,
      canReadAgents: true,
      canReadSkills: true,
      canReadSecrets: true, // только имена
      canDeploy: true,
      canWriteFiles: false, // директор не пишет файлы напрямую
      maxTokens: 12288,
    },
  },
  "alias-frontend": {
    role: "frontend",
    skillKey: "universal-web-architect",
    privileges: {
      canCreateIssues: false,
      canReadIssues: true,
      canUpdateIssues: true,
      canArchiveIssues: false,
      canReadAgents: false,
      canReadSkills: true,
      canReadSecrets: false,
      canDeploy: false,
      canWriteFiles: true,
      maxTokens: 8192,
    },
  },
  "atlas-css": {
    role: "atlas-css",
    skillKey: "universal-web-architect", // + QA-регламент в промпте
    extraRegulation: ATLAS_QA_ADDENDUM,
    privileges: {
      canCreateIssues: false,
      canReadIssues: true,
      canUpdateIssues: true,
      canArchiveIssues: false,
      canReadAgents: false,
      canReadSkills: true,
      canReadSecrets: false,
      canDeploy: false,
      canWriteFiles: true,
      maxTokens: 8192,
    },
  },
  "games-engineer": {
    role: "games-engineer",
    skillKey: "universal-game-architect",
    privileges: {
      canCreateIssues: false,
      canReadIssues: true,
      canUpdateIssues: true,
      canArchiveIssues: false,
      canReadAgents: false,
      canReadSkills: true,
      canReadSecrets: false,
      canDeploy: false,
      canWriteFiles: true,
      maxTokens: 8192,
    },
  },
  "backend-bot-engineer": {
    role: "bot-engineer",
    skillKey: "universal-bot-engineer",
    privileges: {
      canCreateIssues: false,
      canReadIssues: true,
      canUpdateIssues: true,
      canArchiveIssues: false,
      canReadAgents: false,
      canReadSkills: true,
      canReadSecrets: false,
      canDeploy: false,
      canWriteFiles: true,
      maxTokens: 8192,
    },
  },
  "bot-engineer": {
    role: "bot-engineer",
    skillKey: "universal-bot-engineer",
    privileges: {
      canCreateIssues: false,
      canReadIssues: true,
      canUpdateIssues: true,
      canArchiveIssues: false,
      canReadAgents: false,
      canReadSkills: true,
      canReadSecrets: false,
      canDeploy: false,
      canWriteFiles: true,
      maxTokens: 8192,
    },
  },
  "nexus-auditor": {
    role: "auditor",
    skillKey: "audit-reviewer",
    privileges: {
      canCreateIssues: false,
      canReadIssues: true,
      canUpdateIssues: false,
      canArchiveIssues: false,
      canReadAgents: true,
      canReadSkills: true,
      canReadSecrets: false,
      canDeploy: false,
      canWriteFiles: false, // только чтение
      maxTokens: 8192,
    },
  },
};

function stripFrontmatter(md) {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

function readSkillMarkdownFromDisk(companyId, skillKey, rootDir) {
  const candidates = [
    path.join(rootDir, "skills", skillKey, "SKILL.md"),
  ];

  const pkgBase = path.join(
    os.homedir(),
    ".paperclip",
    "instances",
    "default",
    "skills",
    String(companyId || ""),
    "__packages__"
  );

  try {
    if (fs.existsSync(pkgBase)) {
      for (const dir of fs.readdirSync(pkgBase)) {
        candidates.push(path.join(pkgBase, dir, "SKILL.md"));
      }
    }
  } catch {
    // ignore fs errors
  }

  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, "utf8");
      const nameMatch = raw.match(/^---[\s\S]*?\bname:\s*([^\r\n]+)/m);
      const declaredName = nameMatch ? nameMatch[1].trim().replace(/^['"]|['"]$/g, "") : null;
      if (filePath.includes("__packages__") && declaredName !== skillKey) {
        continue;
      }
      return stripFrontmatter(raw);
    } catch {
      // try next candidate
    }
  }

  return "";
}

export class RoleManager {
  constructor(opts = {}) {
    this.baseUrl = opts.baseUrl || "http://127.0.0.1:3100";
    this.agentId = opts.agentId || process.env.PAPERCLIP_AGENT_ID;
    this.rootDir = opts.rootDir || process.env.PAPERCLIP_ROOT || "C:\\PAPERCLIP";
    this.token =
      opts.token ||
      process.env.PAPERCLIP_API_KEY ||
      process.env.PAPERCLIP_TOKEN ||
      "";
    this._fetch = opts.fetch || fetch;
    if (!this.agentId) throw new Error("PAPERCLIP_AGENT_ID not set");
  }

  _headers() {
    return {
      accept: "application/json",
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
    };
  }

  async loadAgent() {
    const res = await this._fetch(`${this.baseUrl}/api/agents/${this.agentId}`, {
      method: "GET",
      headers: this._headers(),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`agent load failed: ${res.status} ${await res.text()}`);
    return res.json();
  }

  resolveRole(agent) {
    const key = (agent.urlKey || agent.name || "").toLowerCase();
    const roleConfig = ROLE_MAP[key];
    if (!roleConfig) throw new RoleNotFoundError(agent.name || key);
    return { ...roleConfig, agent };
  }

  async loadSkill(companyId, skillKey) {
    const res = await this._fetch(`${this.baseUrl}/api/companies/${companyId}/skills`, {
      method: "GET",
      headers: this._headers(),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`skills load failed: ${res.status} ${await res.text()}`);
    const skills = await res.json();
    const skill = skills.find((s) => s.name === skillKey || s.key === skillKey || s.slug === skillKey);
    const diskContent = readSkillMarkdownFromDisk(companyId, skillKey, this.rootDir);

    if (!skill && !diskContent) {
      throw new SkillNotFoundError(skillKey);
    }

    const baseObj = skill || {
      name: skillKey,
      key: skillKey,
      sourceType: "managed",
      trustLevel: "markdown_only",
    };

    return {
      ...baseObj,
      content: diskContent || baseObj.content || baseObj.description || "",
    };
  }

  async getRoleContext() {
    const agent = await this.loadAgent();
    const roleConfig = this.resolveRole(agent);
    const skill = await this.loadSkill(agent.companyId, roleConfig.skillKey);
    const combined = [skill.content || "", roleConfig.extraRegulation || ""]
      .filter(Boolean)
      .join("\n")
      .slice(0, MAX_SKILL_CHARS);

    return {
      agent,
      ...roleConfig,
      skill,
      skillContent: combined,
      regulation: combined,
    };
  }
}
