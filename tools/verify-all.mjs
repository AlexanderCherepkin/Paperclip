#!/usr/bin/env node
// tools/verify-all.mjs — единая точка входа верификации (инвариант №10).
// Реализация: tools/verify-runner.mjs; шаги: tools/verify-manifest.json.
//   node tools/verify-all.mjs             — FULL (герметичные + живые шаги)
//   node tools/verify-all.mjs --hermetic  — только герметичные шаги
//   node tools/verify-all.mjs --preflight — проверка манифеста и наличия целей
//   node tools/verify-all.mjs --step=id   — один шаг (не является приёмкой)
import { main } from './verify-runner.mjs';

process.exitCode = await main(process.argv.slice(2));
