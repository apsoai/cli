#!/usr/bin/env bash
#
# Scaffold-and-compile smoke test for the Apso CLI (apsoai/cli#101).
#
# Drives the CLI exactly as a new user would, then proves the scaffolded
# project actually compiles:
#   1. build the CLI from this checkout
#   2. create a fresh project from the template with scripts/new-test-project.mjs
#      (offline: `apso init` registers a service and needs a login)
#   3. `apso generate` from the scaffolded .apsorc (if present) — no
#      --language flag on purpose: this also regression-tests that a fresh
#      scaffold resolves its language headlessly instead of prompting
#   4. install the project's deps and compile/typecheck it (per language)
#
# Exit non-zero on the first failure so CI surfaces a broken scaffold.
# Run locally: bash scripts/scaffold-smoke.sh [typescript|python|go]
# Optional: APSORC_FIXTURE=test/fixtures/<file>.apsorc to generate from a fixture.
#   test/fixtures/cascade-insert.apsorc also runs test/scripts/cascade-insert-http.ts,
#   which proves each "cascadeInsert" scenario over HTTP (apsoai/cli#309).
# Optional (go): SMOKE_DATABASE_URL=<empty Postgres> to also run `apso test smoke`.
set -euo pipefail

# One dropped HTTP/2 stream from proxy.golang.org or sum.golang.org fails a
# bare `go mod tidy` (apsoai/cli#132), so retry it: 3 attempts, 10s then 20s.
go_mod_tidy_with_retry() {
  local attempt
  for attempt in 1 2 3; do
    if go mod tidy; then return 0; fi
    if [ "$attempt" -lt 3 ]; then
      echo "go mod tidy failed (attempt $attempt/3), retrying in $((attempt * 10))s"
      sleep $((attempt * 10))
    fi
  done
  echo "FAIL: go mod tidy failed after 3 attempts"
  return 1
}

LANGUAGE="${1:-typescript}"
CLI_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORKDIR="$(mktemp -d)"
cleanup() { rm -rf "$WORKDIR"; }
trap cleanup EXIT

echo "==> Building CLI from $CLI_ROOT"
cd "$CLI_ROOT"
npm ci
npm run build

echo "==> Scaffolding a fresh $LANGUAGE project"
cd "$WORKDIR"
node "$CLI_ROOT/scripts/new-test-project.mjs" --name smoke-app --language "$LANGUAGE"
cd smoke-app

if [ -n "${APSORC_FIXTURE:-}" ]; then
  # A real-world schema (e.g. test/fixtures/inventory-multi-fk.apsorc: 9
  # entities, 13 relationships, several FKs to the same entity) instead of
  # the one-entity seed below.
  echo "==> Using fixture schema $APSORC_FIXTURE"
  cp "$CLI_ROOT/$APSORC_FIXTURE" .apsorc
  "$CLI_ROOT/bin/run" generate --language "$LANGUAGE" --adopt || {
    echo "FAIL: apso generate errored on $APSORC_FIXTURE"
    exit 1
  }
elif [ -f .apsorc ]; then
  # Templates ship with "entities": [] and every generator rejects an empty
  # entity list, so seed one small entity. This also turns the run into a real
  # codegen check: the generated files must compile below.
  echo "==> Seeding a smoke entity into .apsorc"
  node -e '
    const fs = require("fs");
    const rc = JSON.parse(fs.readFileSync(".apsorc", "utf8"));
    rc.entities = [{
      name: "SmokeWidget",
      created_at: true,
      updated_at: true,
      fields: [
        { name: "label", type: "text" },
        { name: "count", type: "integer", nullable: true },
      ],
    }];
    fs.writeFileSync(".apsorc", JSON.stringify(rc, null, 2) + "\n");
  '

  echo "==> Generating code from .apsorc"
  "$CLI_ROOT/bin/run" generate --adopt || {
    echo "FAIL: apso generate errored on a fresh scaffold"
    exit 1
  }
fi

case "$LANGUAGE" in
  typescript)
    echo "==> Installing scaffolded project dependencies"
    npm install
    echo "==> Typechecking the scaffolded project"
    # --rootDir .: the v2.0.0 template's tsconfig includes test/**/* while
    # setting rootDir to src, which trips TS6059 under a bare tsc run. rootDir
    # only shapes emit layout and this is --noEmit, so widening it is safe.
    npx tsc --noEmit --rootDir .
    # apso test smoke calls the REST routes; a GraphQL service serves POST
    # /graphql instead, and scripts/auth-smoke.mjs (typescript graphql) runs it.
    if node -e 'process.exit(/^graphql$/i.test(JSON.parse(require("fs").readFileSync(".apsorc", "utf8")).apiType || "") ? 0 : 1)'; then
      echo "==> Skipping apso test smoke: .apsorc sets apiType graphql"
    else
      echo "==> Smoke testing the endpoints on PGlite"
      "$CLI_ROOT/bin/run" test smoke
      if [ "${APSORC_FIXTURE:-}" = "test/fixtures/cascade-insert.apsorc" ]; then
        echo "==> Proving the cascadeInsert scenarios over HTTP"
        "$CLI_ROOT/node_modules/.bin/ts-node" "$CLI_ROOT/test/scripts/cascade-insert-http.ts" "$PWD"
      fi
    fi
    echo "==> Generating and verifying a migration for an added field"
    cp .apsorc "$WORKDIR/deployed.apsorc"
    node -e '
      const fs = require("fs");
      const rc = JSON.parse(fs.readFileSync(".apsorc", "utf8"));
      rc.entities[0].fields.push({ name: "note", type: "text", nullable: true });
      fs.writeFileSync(".apsorc", JSON.stringify(rc, null, 2) + "\n");
    '
    # --language: fixtures carry no "language" key, and CI is headless. The
    # headless resolution of a fresh scaffold is already checked above.
    "$CLI_ROOT/bin/run" generate --language "$LANGUAGE"
    "$CLI_ROOT/bin/run" migrate generate --baseline "$WORKDIR/deployed.apsorc"
    MIGRATION="$(ls src/migrations/*-SchemaUpdate-migration.ts)"
    "$CLI_ROOT/bin/run" migrate verify --baseline "$WORKDIR/deployed.apsorc" --migration "$MIGRATION"
    ;;
  go)
    echo "==> Resolving scaffolded project dependencies"
    go_mod_tidy_with_retry
    # cmd/main.go imports the swag-generated app/docs package; the template
    # README's setup runs swag init before the first build, so mirror that.
    echo "==> Generating Swagger docs (app/docs package)"
    go install github.com/swaggo/swag/cmd/swag@latest
    "$(go env GOPATH)/bin/swag" init -g cmd/main.go -o docs
    echo "==> Compiling the scaffolded project"
    go build ./...
    # Go services need a real Postgres. Opt in with an empty database, e.g.
    # SMOKE_DATABASE_URL=postgres://me@localhost:5432/apso_smoke?sslmode=disable
    # (DATABASE_SYNC lets the service create its tables there).
    if [ -n "${SMOKE_DATABASE_URL:-}" ]; then
      echo "==> Smoke testing the endpoints on SMOKE_DATABASE_URL"
      DATABASE_URL="$SMOKE_DATABASE_URL" DATABASE_SYNC=true "$CLI_ROOT/bin/run" test smoke
    fi
    ;;
  python)
    # The template requires Python >= 3.11; override with PYTHON=python3.12
    # if the default python3 is older.
    PYTHON_BIN="${PYTHON:-python3}"
    echo "==> Installing scaffolded project dependencies"
    "$PYTHON_BIN" -m venv .venv
    # shellcheck disable=SC1091
    . .venv/bin/activate
    pip install --quiet -e .
    echo "==> Byte-compiling the scaffolded project"
    python -m compileall -q app
    ;;
  *)
    echo "FAIL: unknown language '$LANGUAGE' (expected typescript, python, or go)"
    exit 1
    ;;
esac

echo "PASS: scaffolded $LANGUAGE project installs and compiles"
