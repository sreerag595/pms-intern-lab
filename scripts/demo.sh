#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -z "${XDG_RUNTIME_DIR:-}" ] || [ ! -w "${XDG_RUNTIME_DIR:-/nonexistent}" ]; then
  export XDG_RUNTIME_DIR="${TMPDIR:-/tmp}/pms-lab-runtime-$(id -u)"
  mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
fi

API="${API:-http://localhost:4000}"

if ! curl -sf -m 3 "$API/health" >/dev/null; then
  echo "API is not answering at $API — run 'pnpm api:dev' first." >&2
  exit 1
fi

TODAY=$(curl -s "$API/health" | python3 -c 'import json,sys; print(json.load(sys.stdin)["propertyToday"])')
day() {
  python3 -c 'from datetime import date,timedelta
import sys
print(date.fromisoformat(sys.argv[1])+timedelta(days=int(sys.argv[2])))' "$TODAY" "$1"
}
reseed() { pnpm --silent db:seed >/dev/null; }

post() {
  curl -sS -m 8 -o /dev/null -w '%{http_code}' -X POST "$API/api/bookings" \
    -H 'content-type: application/json' -d "$1"
}

echo "today (property-local): $TODAY"
reseed
echo

echo "── D1 ── checkout day frees a room"
echo "GET /api/availability?roomTypeId=3 (SUITE) from $(day 3) to $(day 6)"
curl -s "$API/api/availability?roomTypeId=3&from=$(day 3)&to=$(day 6)" | python3 -m json.tool
echo "hand-computed truth: $(day 3)=2, $(day 4)=3, $(day 5)=4  (301 checks out on $(day 4), 303 block ends on $(day 5))"
echo

echo "── D2 ── invalid stays should both return 422"
for dates in "6 4" "7 7"; do
  read -r start end <<< "$dates"
  body=$(printf '{"roomTypeId":1,"checkIn":"%s","checkOut":"%s","source":"walkin","guest":{"name":"Demo"}}' "$(day "$start")" "$(day "$end")")
  printf 'day %s to day %s -> HTTP %s\n' "$start" "$end" "$(post "$body")"
done

echo "── D3 ── concurrent requests"
reseed
echo "8 concurrent walk-ins for the same SUITE range ($(day 8) .. $(day 10)) where 3 suites are free"
burst=$(mktemp -d)
trap 'rm -rf "$burst"' EXIT
for i in $(seq 1 8); do
  (
    curl -s -m 8 -o "$burst/body_$i" -w '%{http_code}' -X POST "$API/api/bookings" \
      -H 'content-type: application/json' \
      -d "{\"roomTypeId\":3,\"checkIn\":\"$(day 8)\",\"checkOut\":\"$(day 10)\",\"source\":\"walkin\",\"guest\":{\"name\":\"Burst $i\"}}" \
      > "$burst/code_$i"
  ) &
done
wait
for code in 201 409 500; do
  n=$(grep -lx "$code" "$burst"/code_* 2>/dev/null | wc -l || true)
  printf '  HTTP %s: %s\n' "$code" "$n"
done
printf 'expected: 3x201 and 5x409 room_unavailable. A 500 means the exclusion constraint fired and nobody mapped it.\n'
echo
reseed
echo "demo data reset."
