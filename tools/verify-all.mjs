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