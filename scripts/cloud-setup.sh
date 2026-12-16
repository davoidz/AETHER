#!/bin/bash
# AETHER for Claude Code cloud sessions.
#
# Installs the transcript watcher (aether-watch.mjs) into ~/.aether and makes the session's
# shell start it, so cloud threads show up in AETHER on your own computer through the relay.
# Fetched by the cloud environment's setup script:
#
#   curl -fsSL https://<relay>/client/cloud-setup.sh | AETHER_RELAY_URL=https://<relay> bash || true
#
# Never fails the environment: every step that can go wrong exits 0 with a note.
set -u

URL="${AETHER_RELAY_URL:-}"
URL="${URL%/}"
# https only (plain http just for a relay on this machine), and nothing that needs quoting.
if ! printf '%s' "$URL" | grep -Eq '^(https://[A-Za-z0-9.-]+|http://(localhost|127\.0\.0\.1))(:[0-9]+)?$'; then
  echo "aether: set AETHER_RELAY_URL to the relay's https:// address"
  exit 0
fi

# Filled in when the relay is built: the SHA-256 of each file below.
AETHER_SUMS=""
FILES="aether-watch.mjs aether-transport.mjs claude-hook.mjs claude-signals.mjs claude-thoughts.mjs aether-heartbeat.mjs"
DIR="$HOME/.aether"
MARK="# aether-presence watcher"

TMP=$(mktemp -d) || exit 0
trap 'rm -rf "$TMP"' EXIT

# Download everything first; install nothing unless all of it arrived intact.
for f in $FILES; do
  if ! curl -fsSL --connect-timeout 10 --max-time 30 --retry 2 "$URL/client/$f" -o "$TMP/$f"; then
    echo "aether: could not fetch $f from $URL (is the host in the environment's allowed domains?)"
    exit 0
  fi
done
if [ -n "$AETHER_SUMS" ] && ! (cd "$TMP" && printf '%s\n' "$AETHER_SUMS" | sha256sum -c --quiet - >/dev/null 2>&1); then
  echo "aether: the downloaded files do not match their checksums; nothing installed"
  exit 0
fi
mkdir -p "$DIR" || exit 0
for f in $FILES; do
  mv -f "$TMP/$f" "$DIR/$f" || exit 0
done
printf '{"url":"%s"}\n' "$URL" > "$DIR/relay.json"

cat > "$DIR/start.sh" <<'START'
#!/bin/sh
# Starts the AETHER watcher, detached and silent; the watcher itself allows one per machine.
[ -f "$HOME/.aether/aether-watch.mjs" ] || exit 0
command -v node >/dev/null 2>&1 || exit 0
if command -v setsid >/dev/null 2>&1; then
  setsid node "$HOME/.aether/aether-watch.mjs" --run </dev/null >/dev/null 2>&1 &
else
  nohup node "$HOME/.aether/aether-watch.mjs" --run </dev/null >/dev/null 2>&1 &
fi
exit 0
START
chmod +x "$DIR/start.sh"

# Claude Code builds the session's shell by sourcing the shell's startup file (~/.bashrc for
# bash), so a line at the very top, before any "not interactive: stop here" guard, starts the
# watcher with the session. Written in place, so a symlinked or protected file stays as it is.
LINE="[ -x \"\$HOME/.aether/start.sh\" ] && \"\$HOME/.aether/start.sh\" $MARK"
for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
  [ "$rc" = "$HOME/.zshrc" ] && [ ! -f "$rc" ] && continue
  [ -f "$rc" ] || : > "$rc"
  grep -qF "$MARK" "$rc" && continue
  { printf '%s\n' "$LINE"; cat "$rc"; } > "$TMP/rc" && cat "$TMP/rc" > "$rc"
done
echo "aether: watcher installed; relay $URL"
exit 0
