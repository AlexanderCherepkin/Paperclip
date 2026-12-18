sed -i 's/--spec-typedraft-mtp/--spec-type draft-mtp/' config/engine-dossier.md
echo "=== CHECK DOSSIER LINE 14 ==="
grep -n "spec-type" config/engine-dossier.md

node -e '
  const fs = require("fs");
  const p = "config/llm-profile.json";
  const d = JSON.parse(fs.readFileSync(p, "utf8"));
  d.headless_service = true;
  d.headless_footprint_2026_12_18 = {
    daemon_pid: 17756,
    process_count: 5,
    private_mb: 457.4,
    working_set_mb: 591.3,
    gui_baseline_private_mb: 855.9,
    gui_bloated_private_mb: 2058,
    commit_free_gb: 34.8,
    ram_free_gb_cold: 14.94,
    load_sec: 22.13,
    cold_ping_ms: 3332
  };
  fs.writeFileSync(p, JSON.stringify(d, null, 2) + "\n", "utf8");
  console.log("llm-profile.json updated: headless_service =", d.headless_service);
'

node -e '
  const fs = require("fs");
  const p = "config/engine-dossier.md";
  let t = fs.readFileSync(p, "utf8");
  const oldLine = "- LM Studio GUI (проверка 2026-12-18): 6 процессов, `292.6 MB` WS / `855.9 MB` Private (в более длинной сессии доходило до `~2.01 GB` Private). Запланирован перевод на headless `lms daemon`.";
  const newLine = "- LM Studio переведён на headless `lms daemon` (`llmster`, PID 17756, `v0.4.31+1`, 2026-12-18): 5 процессов, `457.4 MB` Private / `591.3 MB` WS (против `855.9–907.8 MB` Private в свежем GUI и `~2.01 GB` Private в длинной сессии); `CommitFreeGB` вырос `34.02 -> 34.80 GB`, холодная загрузка `my models` `22.13s`, ping `200 OK` (`3332 ms`).";
  if (t.includes(oldLine)) {
    t = t.replace(oldLine, newLine);
    fs.writeFileSync(p, t, "utf8");
    console.log("engine-dossier.md updated");
  } else {
    console.log("WARN: anchor not found in engine-dossier.md");
  }
'

rm -rf "/c/Users/shyri/AppData/Local/Temp/nexus-bench-b"
echo "nexus-bench-b removed: $([ ! -d '/c/Users/shyri/AppData/Local/Temp/nexus-bench-b' ] && echo YES || echo NO)"

git status -s
git diff --stat