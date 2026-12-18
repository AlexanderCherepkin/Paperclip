import io
import re
import shutil
import sys
from datetime import datetime
from pathlib import Path

if isinstance(sys.stdout, io.TextIOWrapper):
    sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent
BUNDLE_FILE = ROOT / "bundle.txt"
BACKUP_ROOT = ROOT / ".unpack_backup"

BEGIN_RE = re.compile(r"^<<<FILE:\s*(.+?)\s*>>>\s*$")
END_RE = re.compile(r"^<<<END_FILE>>>\s*$")


def parse_bundle(text: str) -> list[tuple[str, str]]:
    files: list[tuple[str, str]] = []
    current_path: str | None = None
    current_lines: list[str] = []

    for line in text.splitlines(keepends=True):
        stripped = line.rstrip("\n")
        if current_path is None:
            match = BEGIN_RE.match(stripped)
            if match:
                current_path = match.group(1).strip().replace("\\", "/")
                current_lines = []
        else:
            if END_RE.match(stripped):
                files.append((current_path, "".join(current_lines)))
                current_path = None
                current_lines = []
            else:
                current_lines.append(line)

    if current_path is not None:
        raise ValueError(
            f"Не найден закрывающий маркер <<<END_FILE>>> для файла: {current_path}"
        )
    return files


def main() -> None:
    if not BUNDLE_FILE.exists():
        print(f"[ОШИБКА] Не найден файл {BUNDLE_FILE.name} рядом со скриптом.")
        sys.exit(1)

    raw = BUNDLE_FILE.read_text(encoding="utf-8-sig")
    raw = raw.replace("\r\n", "\n").replace("\r", "\n")
    entries = parse_bundle(raw)

    if not entries:
        print("[ВНИМАНИЕ] В bundle.txt не найдено блоков с маркером FILE.")
        sys.exit(1)

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_dir = BACKUP_ROOT / timestamp
    written = 0

    for rel_path, content in entries:
        candidate = Path(rel_path)
        if candidate.is_absolute():
            print(f"[ПРОПУСК] Абсолютный путь запрещён: {rel_path}")
            continue

        target = (ROOT / candidate).resolve()
        try:
            safe_rel = target.relative_to(ROOT)
        except ValueError:
            print(f"[ПРОПУСК] Путь выходит за пределы проекта: {rel_path}")
            continue

        if target.exists() and target.is_file():
            bak_target = backup_dir / safe_rel
            bak_target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, bak_target)

        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8", newline="\n")
        print(f"[OK] {safe_rel.as_posix()} ({len(content)} симв.)")
        written += 1

    print(f"\nГотово. Записано файлов: {written} из {len(entries)}.")
    if backup_dir.exists():
        print(f"Резервные копии старых версий: {backup_dir.relative_to(ROOT).as_posix()}")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"[ОШИБКА] {exc}")
        sys.exit(1)
        