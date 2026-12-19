#!/usr/bin/env node
/**
 * git — безопасные git-операции с askpass-токеном.
 *
 * Правила:
 * - Токен через GIT_ASKPASS (не в URL, не в .git/config)
 * - Feature-branch (не main/master)
 * - --force-with-lease только на свою ветку
 * - Очистка remote в finally
 * - Никакого --force в main/master
 *
 * Запуск тестов: cd C:\PAPERCLIP && node tools\test-git.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export class GitError extends Error {
  constructor(msg, details) { super(msg); this.name = "GitError"; this.details = details; }
}
export class GitSecurityError extends Error {
  constructor(msg) { super(msg); this.name = "GitSecurityError"; }
}

export async function git(cwd, args, opts = {}) {
  const { token, env: extraEnv = {} } = opts;
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    if (token) {
      const askpassScript = path.join(os.tmpdir(), `git-askpass-${Date.now()}.sh`);
      const content = process.platform === "win32"
        ? `@echo off\necho ${token}`
        : `#!/bin/sh\necho "${token}"`;
      fs.writeFileSync(askpassScript, content, { mode: 0o755 });
      env.GIT_ASKPASS = askpassScript;
      env.GIT_TERMINAL_PROMPT = "0";
    }
    
    const child = spawn("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("close", (code) => {
      if (token && env.GIT_ASKPASS) {
        fs.unlinkSync(env.GIT_ASKPASS);
      }
      if (code === 0) resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      else reject(new GitError(`git ${args.join(" ")} failed: ${stderr.trim()}`, { code, stdout, stderr }));
    });
    child.on("error", (err) => {
      if (token && env.GIT_ASKPASS) {
        try { fs.unlinkSync(env.GIT_ASKPASS); } catch {}
      }
      reject(new GitError(`spawn failed: ${err.message}`, err));
    });
  });
}

export async function getCurrentBranch(cwd) {
  try {
    const result = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return result.stdout.trim();
  } catch (err) {
    if (err.message.includes("ambiguous argument 'HEAD'")) {
      const symResult = await git(cwd, ["symbolic-ref", "--short", "HEAD"]);
      return symResult.stdout.trim();
    }
    throw err;
  }
}

export function isProtectedBranch(branch) {
  const protectedBranches = ["main", "master", "develop"];
  return protectedBranches.includes(branch);
}

function validateBranchName(branch) {
  if (typeof branch !== "string" || branch.length === 0 || branch.length > 255) return false;
  if (branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/")) return false;
  if (branch.endsWith(".") || branch.endsWith(".lock") || branch.includes("..") || branch.includes("//")) return false;
  if (branch.includes("@{") || /[\x00-\x20~^:?*[\\]/.test(branch)) return false;
  if (branch.split("/").some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock"))) return false;
  return /^[A-Za-z0-9._/-]+$/.test(branch);
}

export async function push(cwd, remote, branch, opts = {}) {
  const { force = false, token } = opts;
  const currentBranch = await getCurrentBranch(cwd);
  if (typeof remote !== "string" || !remote || remote.startsWith("-")) {
    throw new GitSecurityError(`refusing invalid remote: ${remote}`);
  }
  const targetBranch = String(branch || "").replace(/^refs\/heads\//, "");
  if (!validateBranchName(targetBranch)) {
    throw new GitSecurityError(`refusing invalid branch/refspec: ${branch}`);
  }
  // A model-controlled marker must not be able to pass git options
  // (--mirror/--force/--delete) or push some other local branch as a refspec.
  if (targetBranch !== currentBranch) {
    throw new GitSecurityError(`refusing to push ${targetBranch}: current branch is ${currentBranch}`);
  }

  // Check the destination, not only the checked-out branch. A feature branch
  // can otherwise force-push its ref into main/master via `push origin main`.
  if (force && (isProtectedBranch(targetBranch) || isProtectedBranch(currentBranch))) {
    throw new GitSecurityError(`refusing to force push to protected branch: ${isProtectedBranch(targetBranch) ? targetBranch : currentBranch}`);
  }
  
  const args = force ? ["push", "--force-with-lease", remote, branch] : ["push", remote, branch];
  return git(cwd, args, { token });
}

export async function checkout(cwd, branch, opts = {}) {
  const { create = false } = opts;
  const args = create ? ["checkout", "-b", branch] : ["checkout", branch];
  return git(cwd, args);
}

export async function addRemote(cwd, name, url, opts = {}) {
  const { token } = opts;
  return git(cwd, ["remote", "add", name, url], { token });
}

export async function removeRemote(cwd, name) {
  try {
    await git(cwd, ["remote", "remove", name]);
  } catch (err) {
    if (!err.message.includes("No such remote")) throw err;
  }
}

export async function withRemote(cwd, name, url, fn, opts = {}) {
  const { token } = opts;
  await addRemote(cwd, name, url, { token });
  try {
    return await fn();
  } finally {
    await removeRemote(cwd, name);
  }
}

export async function getStatus(cwd) {
  const result = await git(cwd, ["status", "--porcelain"]);
  const lines = result.stdout.split("\n").filter(Boolean);
  return lines.map((line) => {
    const status = line.slice(0, 2).trim();
    const file = line.slice(3);
    return { status, file };
  });
}

export async function commit(cwd, message) {
  return git(cwd, ["commit", "-m", message]);
}

export async function add(cwd, files) {
  const fileArgs = Array.isArray(files) ? files : [files];
  return git(cwd, ["add", ...fileArgs]);
}
