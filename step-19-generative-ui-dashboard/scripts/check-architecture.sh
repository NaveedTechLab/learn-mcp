#!/usr/bin/env bash
# scripts/check-architecture.sh: blocks any change that crosses a boundary in
# ARCHITECTURE.md. Run it from the step folder (npm run check:architecture);
# CI runs it on every push. It prints every crossing as
#   RULE <id>: <file>:<line>: <what was found>
# and exits 1 if there is at least one, 0 if there is none.
#
# It FAILS (exit 2), rather than passing, when a folder it must search is
# missing or a search itself fails, so a renamed folder can't turn the check
# into a silent pass.
#
# WHAT IT CANNOT CATCH (it searches text; it does not understand code):
#   - an import written in a way the patterns don't match: a dynamic
#     import("pg"), a re-export from another module, or a
#     driver reached through another package (for example postgres.js);
#   - SQL text built at run time ("BEG" + "IN", or set_config in a variable);
#   - a KV key or Durable Object name built in another file and passed in,
#     or a KV binding handed to a function under another name;
#   - an orgId/userId input field added through .extend(), a shared schema
#     object or a field name built at run time;
#   - anything in scripts/ or test/ (Node scripts and tests may use the
#     owner role and the driver directly; they never run in the Worker);
#   - behaviour. Whether row-level security really keeps companies apart is
#     proved by the cross-tenant tests (test/tenancy), not here.
set -uo pipefail

cd "$(dirname "$0")/.." || { echo "check-architecture: cannot enter the step folder" >&2; exit 2; }

for dir in src widgets; do
  if [ ! -d "$dir" ]; then
    echo "check-architecture: the folder $dir/ is missing, so its rules can't be checked. Failing on purpose." >&2
    exit 2
  fi
done

violations=0
# A search runs inside $( ), a subshell, where `exit` would only end the
# subshell. So a failed search also leaves this file behind, and the script
# checks it before giving its verdict.
failed_flag=$(mktemp)
rm -f "$failed_flag"
trap 'rm -f "$failed_flag"' EXIT

# search <pattern> <paths...>: grep -rnE, but a grep ERROR (status 2) stops
# the script instead of looking like "no match".
search() {
  local pattern=$1
  shift
  local out status
  out=$(grep -rnE --include='*.ts' --include='*.tsx' --exclude-dir=dist --exclude-dir=node_modules -- "$pattern" "$@" 2>&1)
  status=$?
  if [ "$status" -gt 1 ]; then
    echo "check-architecture: the search for /$pattern/ failed: $out" >&2
    touch "$failed_flag"
    exit 2
  fi
  printf '%s' "$out"
}

# report <rule> <allowed files, |-separated> <what> <matches>: prints each
# match whose file is not in the allowed list.
report() {
  local rule=$1 allowed=$2 what=$3 matches=$4
  [ -z "$matches" ] && return 0
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    local file=${line%%:*}
    if [ -n "$allowed" ] && printf '%s\n' "$allowed" | tr '|' '\n' | grep -qxF -- "$file"; then
      continue
    fi
    local rest=${line#*:}
    local lineno=${rest%%:*}
    local code=${rest#*:}
    echo "RULE $rule: $file:$lineno: $what: $(printf '%s' "$code" | sed -E 's/^[[:space:]]+//' | cut -c1-140)"
    violations=$((violations + 1))
  done <<< "$matches"
}

# A1. Only the tenant router (src/db.ts) imports the database driver at run
#     time. `import type` is allowed anywhere: it disappears when bundled.
report A1 "src/db.ts" "the database driver is imported outside src/db.ts" \
  "$(search 'from[[:space:]]+"pg(/[^"]*)?"|import[[:space:]]+"pg"|require\("pg"\)' src widgets | grep -vE ':[[:space:]]*import[[:space:]]+type[[:space:]]' || true)"

# A2. Only src/db.ts opens a transaction, sets the tenant or makes a client.
report A2 "src/db.ts" "a transaction, set_config or a new database client outside src/db.ts" \
  "$(search '"BEGIN|set_config[[:space:]]*\(|new[[:space:]]+pg\.(Client|Pool)|\.connect\(\)' src widgets)"

# A3. Widgets run in the user's browser: they never import server code.
report A3 "" "a widget imports server code (src/) or the driver" \
  "$(search 'from[[:space:]]+"(\.\./)+src/|from[[:space:]]+"pg"' widgets)"

# A4. Durable Object names come only from tenantObjectName() (src/tenant.ts),
#     on the same line as idFromName(). And only the two wiring files make them.
report A4 "" "idFromName() without tenantObjectName() on the same line" \
  "$(search 'idFromName\(' src | grep -v 'tenantObjectName(' || true)"
report A4 "src/index.ts|src/event-deps.ts" "a Durable Object stub is made outside the wiring files" \
  "$(search 'idFromName\(' src)"

# A5. KV is read and written only by src/settings.ts (keys from tenantKey()),
#     and only src/index.ts hands it the KV binding.
report A5 "src/settings.ts" "KV is read or written outside src/settings.ts" \
  "$(search '\bkv\.(get|put|delete|list|getWithMetadata)\(' src)"
report A5 "src/settings.ts" "src/settings.ts must build KV keys with tenantKey()" \
  "$(grep -q 'tenantKey(' src/settings.ts && true || echo 'src/settings.ts:1:no tenantKey( call found')"
report A5 "src/index.ts" "the KV binding is used outside src/index.ts" \
  "$(search '\benv\.KV\b' src)"

# A6. Only the wiring files read env (secrets and bindings). Everything else
#     gets what it needs as arguments.
report A6 "src/index.ts|src/auth.ts|src/import-deps.ts|src/event-deps.ts" "env (secrets and bindings) is imported outside the wiring files" \
  "$(search 'import[[:space:]]*\{[^}]*\benv\b[^}]*\}[[:space:]]*from[[:space:]]*"cloudflare:workers"' src widgets)"
report A6 "src/telemetry.ts" "cloudflare:workers is imported as a whole namespace (it would reach env)" \
  "$(search 'import[[:space:]]+\*[[:space:]]+as[[:space:]]+[A-Za-z_]+[[:space:]]+from[[:space:]]+"cloudflare:workers"' src widgets)"

# A7. Production code never imports tests.
report A7 "" "src/ or widgets/ imports test code" \
  "$(search 'from[[:space:]]+"(\.\./)+test/|from[[:space:]]+"\./test/' src widgets)"

# A8. No tool input schema takes a company or user id: the company and the
#     user come ONLY from the verified token. Looks inside every
#     `const <name>Input = z.object({ ... })` block and every inline
#     `inputSchema: z.object({ ... })`.
input_fields=$(awk '
  /(const[[:space:]]+[A-Za-z0-9_]+Input[[:space:]]*=|inputSchema:)[[:space:]]*z\.object\(/ { inside = 1; depth = 0 }
  inside {
    line = $0
    opens = gsub(/\{/, "{", line); closes = gsub(/\}/, "}", line)
    if ($0 ~ /(^|[^A-Za-z0-9_])(org_?[iI]d|orgId|user_?[iI]d|userId|company_?[iI]d|tenant_?[iI]d)[[:space:]]*:/) print FILENAME ":" FNR ":" $0
    depth += opens - closes
    if (depth <= 0 && $0 ~ /\)/) inside = 0
  }
' src/*.ts) || { echo "check-architecture: scanning the input schemas failed" >&2; exit 2; }
report A8 "" "a tool input schema has a company or user id field" "$input_fields"

if [ -e "$failed_flag" ]; then
  echo "check-architecture: a search failed (see above), so the result can't be trusted. Failing on purpose." >&2
  exit 2
fi
if [ "$violations" -gt 0 ]; then
  echo "check-architecture: $violations crossing(s) of ARCHITECTURE.md. Fix the code, or change the rule in its OWN commit." >&2
  exit 1
fi
echo "check-architecture: OK, no crossings of the 8 rules in ARCHITECTURE.md."
