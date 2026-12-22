# CI Smoke & Branch Protection (GitHub Rulesets)

## Smoke pipeline
- Entrypoint: `node tools/test-ci.mjs`
- Workflow: `.github/workflows/ci.yml` (`ubuntu-latest`, Node `24.x`)
- Suites (no GPU / no LM Studio): 24 hermetic unit/regression suites, including `sanitize`, `watchdog`, `delegate`, `autoclose`, `files` (path/junction sandbox), `gpu-lock` ownership/takeover races, `g12-multi-worker` (host-wide GPU lock; NEX-08), `roles`, `llm`, `validate`, `git` safety/commit marker, workspace guard, R9 repair, run binding, auditor fallback, failed-run rollback, `verify-failclosed`, `w1-smoke` (Wow Loop CLI with a loopback mock LLM), `w1-decision-log` (temporary git repo), and `w1-ledger` (reducer and fail-closed checks). The watchdog suite alone takes ~17s because it exercises real short timeouts.
- Excludes live LM Studio, Vision QA, and heavy Playwright/E2E suites.
- Dependencies are not installed in the smoke job because the suites rely on Node.js built-ins and `git` only (no network, GPU, or live Paperclip required).

## Unified verify (fail-closed)
- Entrypoint: `node tools/verify-all.mjs` (thin wrapper over `tools/verify-runner.mjs`).
- Manifest: `tools/verify-manifest.json` — 38 required steps: 30 hermetic and 8 live. The live steps are G3, G5, G6.2.1–G6.2.4, G8.2.2 and G8.2.3.
- Modes: default FULL; `--hermetic` runs the 30 non-live steps and prints `HERMETIC GATES GREEN — LIVE NOT RUN`; `--live` is an alias of FULL; `--step <id>` runs one diagnostic step and never prints a factory-wide banner; `--preflight` checks the manifest and target paths.
- FULL requires eight live steps and reachable Paperclip (`127.0.0.1:3100`) / LM Studio (`127.0.0.1:1234`) endpoints. Hermetic mode requires neither service and is not a full acceptance result.
- Fail-closed rules: a missing required script, a non-zero exit, a skipped required check, a timeout, output overflow, a forbidden output pattern, or missing/mismatched declared evidence is FAIL. A script step without `expected` counts or `successAll` evidence is rejected by manifest validation.
- A run writes a JSON receipt under `report/verify/` with commit, branch, dirty flag, mode, verdict, environment, duration and per-step counts/reasons. `--pin` records the manifest SHA and commit after a FULL pass.
- Do not run `verify-all --hermetic` in GitHub Actions: G4 needs Miniflare/wrangler, G8.2.1 needs Playwright/Chromium, G6 uses local `.backups/pre-phase6`, and G8.2.4 reads local `workspace/MEMORY.md`. GitHub CI keeps the 24-suite `test-ci` smoke; `verify-all --hermetic` is the local extended check.

## Branch protection (`Settings -> Rules -> Rulesets -> main`)
- Enforcement status: `Active`
- Target branches: `Default` (`Applies to 1 target: main`)
- Bypass list: empty
- Branch lifecycle:
  - `Restrict deletions`: ON
  - `Block force pushes`: ON
  - `Restrict creations`, `Restrict updates`, `Require linear history`: OFF
- Peer review:
  - `Require a pull request before merging`: ON
  - `Required approvals`: `0` (solo maintainer can merge own PR after CI passes)
  - `Automatically request Copilot code review`: OFF
- Automated verification:
  - `Require status checks to pass`: ON
  - `Require branches to be up to date before merging`: ON
  - Required check: `smoke / Smoke tests (no GPU)`
