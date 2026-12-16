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
case "$URL" in
  https://*|http://*) ;;
  *) echo "aether: set AETHER_RELAY_URL to the relay's https:// address"; exit 0 ;;
esac

DIR="$HOME/.aether"
mkdir -p "$DIR" || exit 0
for f in aether-watch.mjs aether-transport.mjs claude-hook.mjs claude-signals.mjs claude-thoughts.mjs aether-heartbeat.mjs; do
  if ! curl -fsSL "$URL/client/$f" -o "$DIR/$f.tmp"; then
    echo "aether: could not fetch $f from $URL (is the host in the environment's allowed domains?)"
    rm -f "$DIR/$f.tmp"
    exit 0
  fi
  mv "$DIR/$f.tmp" "$DIR/$f"
done
printf '{"url":"%s"}\n' "$URL" > "$DIR/relay.json"

cat > "$DIR/start.sh" <<'START'
#!/bin/sh
# Starts the AETHER watcher once per machine, detached and silent.
[ -f "$HOME/.aether/aether-watch.mjs" ] || exit 0
command -v node >/dev/null 2>&1 || exit 0
pid=$(cat /tmp/aether-watch.pid 2>/dev/null)
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then exit 0; fi
if command -v setsid >/dev/null 2>&1; then
  setsid node "$HOME/.aether/aether-watch.mjs" --run </dev/null >/dev/null 2>&1 &
else
  nohup node "$HOME/.aether/aether-watch.mjs" --run </dev/null >/dev/null 2>&1 &
fi
exit 0
START
chmod +x "$DIR/start.sh"

# Claude Code builds its shell snapshot by sourcing the shell startup file, so a line at the
# very top (before any "not interactive, stop here" guard) starts the watcher with the session.
LINE='[ -x "$HOME/.aether/start.sh" ] && "$HOME/.aether/start.sh" # aether'
for rc in "$HOME/.bashrc" "$HOME/.profile" "$HOME/.zshrc"; do
  [ "$rc" = "$HOME/.zshrc" ] && [ ! -f "$rc" ] && continue
  touch "$rc"
  if ! grep -q '# aether$' "$rc"; then
    { printf '%s\n' "$LINE"; cat "$rc"; } > "$rc.aether-tmp" && mv "$rc.aether-tmp" "$rc"
  fi
done
echo "aether: watcher installed; relay $URL"
exit 0
