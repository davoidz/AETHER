#!/usr/bin/env bash
# Steps through every state with plain HTTP POSTs (no Node required).
set -euo pipefail
URL="http://127.0.0.1:${AETHER_PORT:-9420}/state"
post() { curl -fsS -X POST "$URL" -H 'Content-Type: application/json' -d "$1" >/dev/null && echo "→ $1"; }
post '{"state":"idle","intensity":0.3,"label":"Standing by"}';                  sleep 3
post '{"state":"listening","intensity":0.6,"amplitude":0.4,"label":"Listening…"}'; sleep 4
post '{"state":"thinking","intensity":0.9,"label":"Synthesizing architecture…"}';  sleep 5
post '{"state":"executing","intensity":0.8,"label":"Running tool"}';              sleep 4
post '{"state":"speaking","intensity":0.7,"label":"Speaking"}';                   sleep 5
post '{"state":"error","intensity":0.6,"label":"Tool call failed"}';              sleep 4
post '{"state":"idle","intensity":0.5,"label":""}'
curl -fsS "$URL"; echo
