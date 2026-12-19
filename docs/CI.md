# CI Smoke & Branch Protection (GitHub Rulesets)

## Smoke pipeline
- Entrypoint: `node tools/test-ci.mjs`
- Workflow: `.github/workflows/ci.yml` (`ubuntu-latest`, Node `24.x`)
- Suites (no GPU / no LM Studio): 19 hermetic unit/regression suites (~30s locally), including `sanitize`, `watchdog`, `delegate`, `autoclose`, `files` (path/junction sandbox), `gpu-lock` ownership/takeover races, `roles`, `llm`, `validate`, `git` safety/commit marker, workspace guard, R9 repair, run binding, auditor fallback, and failed-run rollback. The watchdog suite alone takes ~17s because it exercises real short timeouts.
- Excludes live LM Studio, Vision QA, and heavy Playwright/E2E suites.
- Dependencies are not installed in the smoke job because the suites rely on Node.js built-ins and `git` only (no network, GPU, or live Paperclip required).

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
