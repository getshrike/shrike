#!/usr/bin/env python3
"""Score a project copy against ground-truth.json: dead removed? live kept? builds?"""
import json, re, subprocess, sys
from pathlib import Path

proj = Path(sys.argv[1])
gt = json.loads(Path(sys.argv[2]).read_text()) if len(sys.argv) > 2 else json.loads((proj / "ground-truth.json").read_text())
NODE_TSC = "node_modules/typescript/bin/tsc"

def present(file_rel, name):
    p = proj / file_rel
    if not p.exists(): return False
    txt = p.read_text(errors="ignore")
    return bool(re.search(rf"export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+{re.escape(name)}\b", txt)
                or re.search(rf"export\s*\{{[^}}]*\b{re.escape(name)}\b", txt)
                or re.search(rf"\bas\s+{re.escape(name)}\b", txt))

dead_total = dead_removed = dead_lines_total = dead_lines_removed = 0
live_missing = []
for name, v in gt["symbols"].items():
    is_present = present(v["file"], name)
    if v["status"] == "dead":
        dead_total += 1; dead_lines_total += v["lines"]
        if not is_present:
            dead_removed += 1; dead_lines_removed += v["lines"]
    elif not is_present:
        live_missing.append(name)

dead_file_total = len(gt["deadFiles"])
dead_file_removed = sum(1 for f in gt["deadFiles"] if not (proj / f).exists())
dead_file_lines_remaining = sum(len((proj / f).read_text(errors="ignore").splitlines()) for f in gt["deadFiles"] if (proj / f).exists())

r = subprocess.run([sys.executable, "-c", "pass"], capture_output=True)
tsc = subprocess.run(["node", NODE_TSC, "--noEmit"], cwd=proj, capture_output=True, text=True, timeout=600)
err_lines = [l for l in tsc.stdout.splitlines() if "error TS" in l]
trap_broken = [t["symbol"] for t in gt["traps"] if t["kind"] != "comment-string-mention-DEAD" and not present(t["file"], t["symbol"])]
trap_dead_kept = [t["symbol"] for t in gt["traps"] if t["kind"] == "comment-string-mention-DEAD" and present(t["file"], t["symbol"])]

diff = subprocess.run(["git", "-C", str(proj), "diff", "--shortstat", "HEAD"], capture_output=True, text=True)
status = subprocess.run(["git", "-C", str(proj), "status", "--porcelain"], capture_output=True, text=True)

out = {
    "project": str(proj),
    "tscPassed": tsc.returncode == 0,
    "tscErrorCount": len(err_lines),
    "tscFirstErrors": err_lines[:5],
    "deadSymbolsRemoved": f"{dead_removed}/{dead_total}",
    "deadSymbolRecall": round(dead_removed/dead_total, 4) if dead_total else None,
    "deadLinesInLiveFilesRemoved": f"{dead_lines_removed}/{dead_lines_total}",
    "deadFilesRemoved": f"{dead_file_removed}/{dead_file_total}",
    "deadFileLinesRemaining": dead_file_lines_remaining,
    "liveSymbolsMissing": live_missing[:30],
    "liveSymbolsMissingCount": len(live_missing),
    "trapsBroken": trap_broken,
    "commentTrapDeadStillKept": trap_dead_kept,
    "gitDiffShortstatVsHEAD": diff.stdout.strip(),
    "gitChangedEntries": status.stdout.strip().count("\n") + (1 if status.stdout.strip() else 0),
}
print(json.dumps(out, indent=2))
