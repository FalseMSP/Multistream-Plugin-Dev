#!/usr/bin/env bash
# Run every test file in test/ and report pass/fail per file.
cd /home/z/my-project/repo || exit 1
pass=0; fail=0; failed=()
for t in test/*.test.js; do
  if node "$t" > /tmp/t-out.txt 2>&1; then
    pass=$((pass+1)); echo "PASS  $t"
  else
    fail=$((fail+1)); failed+=("$t"); echo "FAIL  $t"
    sed -n '1,15p' /tmp/t-out.txt
  fi
done
echo "———— $pass passed, $fail failed ————"
[ $fail -eq 0 ] || { printf 'FAILED FILES:\n'; printf '  %s\n' "${failed[@]}"; exit 1; }
