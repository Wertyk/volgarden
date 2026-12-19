#!/bin/sh
set -eu

version=v1.57
bin="${XDG_CACHE_HOME:-$HOME/.cache}/solana/$version/platform-tools/rust/bin"
if [ ! -x "$bin/rustc" ]; then
  cargo build-sbf --install-only --tools-version "$version" --no-rustup-override
fi
# The host compiler in platform-tools also supports MagicSVM's solana-syscalls.
if [ "${1:-}" = test ]; then
  PATH="$bin:$PATH" exec cargo test --locked --manifest-path tests-magicsvm/Cargo.toml
fi
mkdir -p target/deploy target/idl
# cargo-build-sbf always creates a keypair. Keep that disposable output isolated.
out=$(mktemp -d "$PWD/target/sbf.XXXXXXXX")
discard_build_output() {
  for file in "$out/volgarden-keypair.json" "$out/volgarden.so"; do
    if [ -f "$file" ]; then
      rm "$file"
    fi
  done
  rmdir "$out"
}
trap discard_build_output EXIT
PATH="$bin:$PATH" anchor build --ignore-keys --no-idl --tools-version "$version" -- \
  --no-rustup-override --sbf-out-dir "$out" -- --locked
anchor idl build -p volgarden -o target/idl/volgarden.json -- --locked
mv "$out/volgarden.so" target/deploy/volgarden.so
