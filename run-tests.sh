#!/usr/bin/env bash
# Run every test file in test/ and report pass/fail per file.
#
# Test batteries load the real plugins, whose debounced savers write
# gitignored runtime state (levels.json, colors.json, streaks.json, tiers…).
# Back-to-back processes can race those saves, so the whole run is wrapped
# in a snapshot → restore: the working tree's runtime state is stashed to a
# temp dir first and put back afterwards, whatever happens.
cd "$(dirname "$0")" || exit 1

STATE_FILES=(
  src/plugins/leveling/levels.json
  src/plugins/user-colors/colors.json
  src/plugins/member-tiers/member-tiers.json
  src/plugins/watch-streak/streaks.json
  src/plugins/zfirst-time-chatter/seen.json
  src/plugins/commands-list/state.json
  src/plugins/yt-identity/yt-identity.json
  src/plugins/0yt-points/.yt-points.json
  src/plugins/account-link/account-link.json
  src/bans.json
)

SNAP=$(mktemp -d /tmp/test-state.XXXX)
for f in "${STATE_FILES[@]}"; do
  if [ -f "$f" ]; then mkdir -p "$SNAP/$(dirname "$f")"; cp "$f" "$SNAP/$f"; fi
done
restore() {
  for f in "${STATE_FILES[@]}"; do
    if [ -f "$SNAP/$f" ]; then cp "$SNAP/$f" "$f"; else rm -f "$f"; fi
  done
  rm -rf "$SNAP"
}
trap restore EXIT

pass=0; fail=0; failed=()
# --require preloads the discord.js shim hook (issue #36): test processes
# that load plugins directly must survive discord.js NOT being installed,
# exactly like production boot. No-op when the real package is present.
NODE_ARGS="--require ./src/plugins/discord/hook.js"
for t in test/*.test.js; do
  if node $NODE_ARGS "$t" > /tmp/t-out.txt 2>&1; then
    pass=$((pass+1)); echo "PASS  $t"
  else
    fail=$((fail+1)); failed+=("$t"); echo "FAIL  $t"
    sed -n '1,15p' /tmp/t-out.txt
  fi
done
echo "———— $pass passed, $fail failed ————"
[ $fail -eq 0 ] || { printf 'FAILED FILES:\n'; printf '  %s\n' "${failed[@]}"; exit 1; }
