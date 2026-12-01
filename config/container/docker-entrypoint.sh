#!/bin/sh
# One-command container entrypoint.
#
# Two facts force this wrapper: the vendored webserver refuses wildcard binds,
# so both listeners must name a concrete interface; and a non-loopback listener
# needs a credential family, so a fresh deployment gets a demo virtual key.
set -eu

BIN=/app/dist/aifudogs.mjs
SHIPPED_CONFIG=/app/config/gateway.config.yaml
DATA_DIR=/app/data
RUNTIME_CONFIG="$DATA_DIR/runtime.config.yaml"
IDENTITY="$DATA_DIR/identity.json"
KEY_FILE="$DATA_DIR/demo-key"

# Anything other than `serve` (and no arguments at all) is passed through:
# --version, doctor, config, keys, control, ... all keep working in the image.
case "${1:-}" in
  serve) shift ;;
  "") : ;;
  *) exec node "$BIN" "$@" ;;
esac

mkdir -p "$DATA_DIR"

HOST=$(hostname -i | awk '{print $1}')
if [ -z "$HOST" ]; then
  echo 'entrypoint: cannot determine the container address' >&2
  exit 1
fi

if [ -n "${AIFUDOGS_CONFIG:-}" ]; then
  # An operator-supplied config owns its own listen addresses and registry.
  RUNTIME_CONFIG=$AIFUDOGS_CONFIG
else
  sed "s/__CONTAINER_HOST__/$HOST/g" "$SHIPPED_CONFIG" > "$RUNTIME_CONFIG"
  cp /app/config/registry.yaml "$DATA_DIR/registry.yaml"
fi

if [ ! -f "$IDENTITY" ]; then
  OUT=$(node "$BIN" keys create --identity "$IDENTITY" --org default --name container-demo --json)
  KEY=$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).secret))')
  # --identity cannot carry entitlements, so grant the demo key the one
  # virtual model the shipped registry declares. Without this the key would
  # authenticate and still be refused every route.
  node -e '
    const fs = require("fs")
    const path = process.argv[1]
    const document = JSON.parse(fs.readFileSync(path, "utf8"))
    const key = document.keys[document.keys.length - 1]
    key.virtualModels = ["v_chat"]
    key.operations = ["All"]
    fs.writeFileSync(path, JSON.stringify(document, null, 2))
  ' "$IDENTITY"
  printf '%s\n' "$KEY" > "$KEY_FILE"
  chmod 600 "$IDENTITY" "$KEY_FILE"
  printf 'aifudogs demo key (also in %s): %s\n' "$KEY_FILE" "$KEY"
fi

exec node "$BIN" serve --config "$RUNTIME_CONFIG" "$@"
