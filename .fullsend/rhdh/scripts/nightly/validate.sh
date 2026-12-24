#!/usr/bin/env bash
set -euo pipefail

# Fullsend runs this from the iteration directory on the host.
python3 - "${FULLSEND_OUTPUT_SCHEMA}" <<'PY'
import json
import sys
from pathlib import Path
from jsonschema import Draft202012Validator

schema = json.loads(Path(sys.argv[1]).read_text())
errors = list(Draft202012Validator(schema).iter_errors(json.loads(Path("output/agent-result.json").read_text())))
for error in errors[:10]:
    print(f"Invalid {error.validator} at {error.json_path}")
sys.exit(bool(errors))
PY
