#!/usr/bin/env bash
# Run in a separate disposable workspace, never on a production install.
set -euo pipefail
source_root="$(realpath "${1:?Usage: bash tests/run-integration.sh PATH_TO_CLEAN_SOURCE_CHECKOUT}")"
patch_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
scratch="$(mktemp -d)"
runtime="$scratch/test-runtime"
mkdir -p "$runtime/admin"
touch "$runtime/.disposable-account-test"
for name in servidor_missoes.mjs servidor_itens.mjs servidor_estado_local.mjs servidor_experiencia.mjs servidor_loja.mjs servidor_moderacao.mjs servidor_eventos.mjs servidor_recursos.mjs servidor_raid.mjs individuo.mjs regras.mjs golpes_todos.mjs golpes_base.mjs; do
  cp -- "$source_root/$name" "$runtime/"
done
for name in esquemas.mjs esquemas_f2.mjs esquemas_f3.mjs; do
  cp -- "$source_root/admin/$name" "$runtime/admin/"
done
cp -- "$patch_root/servidor.mjs" "$patch_root/servidor_contas.mjs" "$patch_root/vite.config.js" "$runtime/"
printf '{"type":"module","private":true}\n' > "$runtime/package.json"
# Only public dependency packages, no app data or secrets, no package scripts.
npm install --prefix "$runtime" --cache "$scratch/npm-cache" --ignore-scripts --no-audit --no-fund --save-exact ws@8.21.3 vite@6.4.3
python3 "$patch_root/tests/account-server.integration.py" "$runtime"
python3 "$patch_root/tests/private-data.integration.py" "$runtime"
printf 'Disposable test files left at %s (contains synthetic test accounts only).\n' "$scratch"
