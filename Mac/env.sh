#!/bin/bash
set -euo pipefail

KEYS=(JARVIS_WHATSAPP_TOKEN)
FILE="$HOME/.env"
DIR="$(cd "$(dirname "$0")" && pwd)"

command -v doppler >/dev/null || brew install doppler
umask 077
touch "$FILE"

for key in "${KEYS[@]}"; do
    value=$(doppler secrets get "$key" --project jarvis --config prd --scope "$DIR" --plain) || { echo "✕ Run: doppler login --scope $DIR"; exit 1; }
    content=$(grep -v "^$key=" "$FILE" || true; echo "$key=$value")
    printf '%s\n' "$content" > "$FILE"
    echo "✔ $key"
done
