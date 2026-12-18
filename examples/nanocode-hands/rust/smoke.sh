#!/bin/sh
set -eu
src=${1:?pass a local nanocodexyz/nanocode checkout}
rev=3696f9d069d909a8cd77fb647b86383547f956df
here=$(CDPATH= cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/capsule-hands.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
# Isolate the upstream patches and vendor tree from the host workspace.
git -C "$src" archive "$rev" Cargo.toml Cargo.lock crates vendor/cargo | tar -x -C "$tmp"
cd "$tmp"
mkdir -p example/src
cp "$here/main.rs" example/src/
cp Cargo.lock example/
cat > example/Cargo.toml <<'TOML'
[workspace]
[package]
name = "capsule-hands-smoke"
version = "0.0.0"
edition = "2024"
[dependencies]
nanocode-hands = { path = "../crates/runtime/hands" }
nanocode-sync = { path = "../crates/core/sync" }
serde_json = { path = "../crates/patches/serde_json" }

[patch.crates-io]
serde = { path = "../crates/patches/serde" }
serde_core = { path = "../crates/patches/serde_core" }
serde_derive = { path = "../crates/core/serde-derive" }
serde_json = { path = "../crates/patches/serde_json" }
itoa = { path = "../crates/core/itoa" }
memchr = { path = "../crates/core/memchr" }
rustls-pki-types = { path = "../crates/patches/rustls-pki-types" }

[profile.dev]
debug = false
TOML
cargo --config 'source.crates-io.replace-with="vendored"' \
  --config 'source.vendored.directory="vendor/cargo"' \
  run --offline --manifest-path example/Cargo.toml -- "$here/../worker.mjs"
