// tools/verify-all.mjs — Единая точка входа верификации Nexus Works (Инвариант 10)
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const STEPS = [
  { name: 'Syntax check (bridge + lib)', args: ['--check', 'nexus-bridge.mjs'] },
  { name: 'Unit: sanitize', script: 'tools/test-sanitize.mjs' },
  { name: 'Unit: watchdog', script: 'tools/test-watchdog.mjs' },
  { name: 'Unit: delegate', script: 'tools/test-delegate.mjs' },
  { name: 'Unit: autoclose (G8.1-final / R8)', script: 'tools/test-autoclose.mjs' },
  { name: 'Unit: files sandbox', script: 'tools/test-files.mjs' },
  { name: 'Unit: gpu-lock', script: 'tools/test-gpu-lock.mjs' },
  { name: 'Unit: gpu-lock ownership', script: 'tools/test-gpu-lock-ownership.mjs' },
  { name: 'Unit: gpu-lock stale takeover race', script: 'tools/test-gpu-lock-takeover-race.mjs' },
  { name: 'Unit: roles (auth + matrix)', script: 'tools/test-roles.mjs' },
  { name: 'Unit: llm', script: 'tools/test-llm.mjs' },
  { name: 'Unit: validate', script: 'tools/test-validate.mjs' },
  { name: 'Unit: git safety', script: 'tools/test-git.mjs' },
  { name: 'Unit: git commit marker', script: 'tools/test-git-marker.mjs' },
  { name: 'Regression: workspace guard', script: 'tools/test-workspace-guard.mjs' },
  { name: 'Regression: workspace junction guard', script: 'tools/test-workspace-junction-guard.mjs' },
  { name: 'Regression: R9 narration guard', script: 'tools/test-r9-narration-guard.mjs' },
  { name: 'Regression: Paperclip run binding', script: 'tools/test-run-binding.mjs' },
  { name: 'Regression: auditor role fallback', script: 'tools/test-auditor-fallback.mjs' },
  { name: 'Regression: failed-run rollback', script: 'tools/test-failure-rollback.mjs' },
  { name: 'Gate G12.0: multi-worker locks', script: 'tools/test-g12-multi-worker.mjs' },
  { name: 'Gate G2: Red mutations', script: 'tools/test-g2-mutations.mjs' },
  { name: 'Gate G3: Swarm dry-run', script: 'tools/test-g3-dryrun.mjs' },
  { name: 'Gate G4: Arsenal & Gates', script: 'tools/test-g4-gates.mjs' },
  { name: 'Gate G5: Regression & Chaos', script: 'tools/test-g5-chaos.mjs' },
  { name: 'Gate G6: Knowledge Library & Scale', script: 'tools/test-g6-scale.mjs' },
  { name: 'Gate G6.2.1: Games-Engineer', script: 'tools/test-g6-games.mjs' },
  { name: 'Gate G6.2.2: Deepened DBA Skill', script: 'tools/test-g6-dba.mjs' },
  { name: 'Gate G6.2.3: DevOps Bridge Functions', script: 'tools/test-g6-devops.mjs' },
  { name: 'Gate G6.2.4: Jira Connector', script: 'tools/test-g6-jira.mjs' },
  { name: 'Gate G8.2.1: Vision QA (Atlas-CSS)', script: 'tools/test-g8-vision.mjs' },
  { name: 'Gate G8.2.2: Per-Request Reasoning (Director)', script: 'tools/test-g8-reasoning.mjs' },
  { name: 'Gate G8.2.3: Native Tool-Use Delegation', script: 'tools/test-g8-tooluse.mjs' },
  { name: 'Gate G8.2.4: Semantic Memory Search', script: 'tools/test-g8-memory.mjs' }
];

function runNode(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit' });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function main() {
  console.log('════════════════════════════════════════════════════');
  console.log('  NEXUS WORKS — UNIFIED VERIFY ENTRYPOINT');
  console.log('════════════════════════════════════════════════════\n');

  for (const step of STEPS) {
    if (step.script && !existsSync(path.resolve(step.script))) {
      console.log(`⏭️  Skipping ${step.name} (${step.script} not found)`);
      continue;
    }
    console.log(`▶ ${step.name}`);
    const code = await runNode(step.args || [step.script]);
    if (code !== 0) {
      console.error(`\n❌ Unified verify stopped at: ${step.name} (exit ${code})`);
      process.exit(code);
    }
    console.log('');
  }

  console.log('✅ ALL FACTORY GATES GREEN');
}

main();
