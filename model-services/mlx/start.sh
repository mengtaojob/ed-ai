#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
run=qlora/output/mlx-logistics
test -s "$run/model/model.safetensors"
test -s "$run/adapter/adapters.safetensors"
shasum -a 256 "$run/model/model.safetensors" "$run/adapter/adapters.safetensors"
exec "$run/venv/bin/mlx_lm.server" --model "$run/model" --adapter-path "$run/adapter" \
  --host 127.0.0.1 --port "${MLX_LOGISTICS_PORT:-8011}" --chat-template-args '{"enable_thinking":false}'
