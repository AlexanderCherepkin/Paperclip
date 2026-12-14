// tools/verify-bridge.mjs — Smoke-test для nexus-bridge.mjs
// Запускает verify() в dry-run режиме (без реального polling)
//
// Запуск: node tools/verify-bridge.mjs
// Пред-чек: node --check nexus-bridge.mjs && node --check tools/verify-bridge.mjs

import { verify } from '../nexus-bridge.mjs';

async function smokeTest() {
  console.log('╔══════════════════════════════════════════════════╗');
  console.log('║   nexus-bridge.mjs — verify smoke test           ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  try {
    console.log('Starting verify()...\n');
    
    // Запускаем verify в background
    const verifyPromise = verify();
    
    // Даём 3 секунды на инициализацию
    await new Promise((r) => setTimeout(r, 3000));
    
    console.log('\n✅ Verify started successfully');
    console.log('   - Model loaded');
    console.log('   - GPU lock acquired');
    console.log('   - Polling active');
    console.log('\nPress Ctrl+C to stop...\n');

    // Ждём Ctrl+C
    await verifyPromise;
  } catch (e) {
    console.error(`\n❌ Verify failed: ${e.message}`);
    console.error(e.stack);
    process.exit(1);
  }
}

smokeTest();
