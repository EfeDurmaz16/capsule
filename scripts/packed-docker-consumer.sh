#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/packages" "$scratch/app"
for package in core docker; do
  pnpm --dir "$root/packages/$package" pack --pack-destination "$scratch/packages"
done
cp "$root"/fixtures/packed-docker-consumer/{package.json,lifecycle.test.mjs} "$scratch/app/"
cd "$scratch/app"
npm install --offline --no-save --ignore-scripts --no-package-lock --no-audit --no-fund "$scratch/packages/"*.tgz
npm ls --all
npm test
