#!/usr/bin/env bash
set -euo pipefail

# Only use runner-side code. The extracted repo and output are untrusted data.
script_dir=$(cd "$(dirname "$0")" && pwd)
PYTHONSAFEPATH=1 python3 - "$script_dir" "$TARGET_REPO_DIR" <<'PY'
import json
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import triage

try:
    builds = json.loads((Path(sys.argv[2]) / "evidence.json").read_text())["builds"]
    result = json.loads(Path("output/agent-result.json").read_text())
    reads = triage.read_index(Path("output/reads.jsonl"), builds)
    triage.validate(result, builds, reads)
except (KeyError, OSError, ValueError, TypeError):
    sys.exit("Check schema, coverage of every F, sensitive text and exact citation IDs from this iteration. Use the helper again if a read is missing.")
PY
