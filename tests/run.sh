#!/usr/bin/env bash
# Run the full self-test suite. Requires a running server for the browser parts:
#   python -m flask --app app.server run --host 127.0.0.1 --port 8000
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== unit tests (pure core) =="
node tests/core.test.js

echo
echo "== long-manuscript fixture (100k chars, paragraphs <= 500) =="
if [ ! -s tests/fixtures/long100k.txt ]; then
  node tests/make-long-text.js tests/fixtures/long100k.txt 100000
fi
cp tests/fixtures/long100k.txt app/long-sample.txt

echo
echo "== end-to-end tests (Playwright, sample text + UI flows) =="
BASE_URL="${BASE_URL:-http://127.0.0.1:8000}" node tests/e2e.test.js

echo
echo "== lazy-pagination benchmark (measurement range / node peak / 100k walk) =="
BASE_URL="${BASE_URL:-http://127.0.0.1:8000}" node tests/bench-lazy.test.js

echo
echo "ALL TEST SUITES PASSED"
