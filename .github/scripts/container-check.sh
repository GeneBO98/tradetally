#!/usr/bin/env bash
# Run on an isolated GitHub runner. Use the shipped Compose configuration
# with a disposable project directory, database volume and bind mounts.
set -euo pipefail
: "${RUNNER_TEMP:?}" "${IMAGE:?}" "${GITHUB_REPOSITORY:?}"
work=$(mktemp -d "$RUNNER_TEMP/tradetally.XXXXXX")
cp docker-compose.yaml "$work/"
cd "$work"
cat > compose.ci.yaml <<'YAML'
services:
  app:
    image: ${APP_IMAGE:?}
YAML
export DB_PASSWORD=ci-postgres JWT_SECRET=disposable-ci-jwt-signing-secret-for-upgrade-test
export DISABLE_BACKGROUND_JOBS=true REQUIRE_HTTPS=false
compose=(docker compose -p "tt-ci-${GITHUB_RUN_ID:?}" -f docker-compose.yaml -f compose.ci.yaml)
candidate=tradetally-ci:local
if [[ "$PUBLISH" == true ]]; then candidate="$IMAGE@$DIGEST"; fi
export APP_IMAGE="$candidate"
logfile="$RUNNER_TEMP/container-check.log"
cleanup() {
  "${compose[@]}" logs --no-color >> "$logfile" || true
  "${compose[@]}" down -v
}
trap cleanup EXIT
api=http://localhost:8080/api
boot() {
  echo "Starting $APP_IMAGE"
  "${compose[@]}" up -d
  for attempt in {1..120}; do
    if curl -fsS --max-time 5 "$api/health" >/dev/null 2>&1; then return; fi
    sleep 2
  done
  echo "Application health check timed out" >&2
  return 1
}

boot
timeout 60 google-chrome --headless --no-sandbox --disable-gpu --virtual-time-budget=15000 \
  --dump-dom http://localhost:8080/login > login.html
grep -q 'type="password"' login.html
cleanup

# The release event arrives after publication, so exclude the candidate
# and any newer versions when rebuilding or validating a historical tag.
baseline=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" \
  --jq '.[] | select(.draft == false and .prerelease == false) | .tag_name' |
  python3 -c '
import os, re, sys
def version(tag):
    return tuple(map(int, tag[1:].split(".")))
target = os.environ.get("RELEASE_TAG")
tags = [s.strip() for s in sys.stdin if re.fullmatch(r"v\d+\.\d+\.\d+", s.strip())]
print(max((t for t in tags if not target or version(t) < version(target)), key=version)[1:])
')
export APP_IMAGE="$IMAGE:$baseline"
boot
credentials='{"email":"upgrade@example.com","password":"Ci-only-Password42!"}'
auth() {
  curl -fsS -H 'Content-Type: application/json' -d "$credentials" "$api/auth/$1"
}
login() {
  token=$(auth login | jq -er '.token | strings')
}
get() {
  curl -fsS -H "Authorization: Bearer $token" "$api/$1"
}
auth register >/dev/null
login
import_id=$(curl -fsS -H "Authorization: Bearer $token" -F broker=tradestation \
  -F "file=@$GITHUB_WORKSPACE/.github/scripts/upgrade-trades.csv" "$api/trades/import" | jq -er .importId)
for attempt in {1..90}; do
  status=$(get "trades/import/status/$import_id" | jq -er .importLog.status)
  case "$status" in
    completed) break ;;
    failed) echo 'Fixture import failed' >&2; exit 1 ;;
  esac
  sleep 2
done
test "$status" = completed

snapshot() {
  get trades | jq -e '(.trades // .) | map({id,symbol,quantity:(.quantity|tonumber),pnl_cents:(.pnl|tonumber * 100 | round)}) |
    select(length == 1 and .[0].symbol == "HCAI" and .[0].quantity == 100 and .[0].pnl_cents == 5692)'
  get trades/analytics | jq -e '.summary | {count:.totalTrades, net_cents:(.totalPnL * 100 | round)} |
    select(.count == 1 and .net_cents == 5692)'
}
snapshot > before.json
cat before.json
"${compose[@]}" logs --no-color >> "$logfile"
export APP_IMAGE="$candidate"
boot
login
snapshot > after.json
diff -u before.json after.json
