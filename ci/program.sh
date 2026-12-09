#!/usr/bin/env bash
# Build and test the Halley guard program. Run by .github/workflows/program.yml; works the same on any machine with
# the Anza Solana toolchain and Rust installed.
set -euo pipefail
cd "$(dirname "$0")/.."
echo "== rule tests (host)"
cargo test -p halley --lib
echo "== program build (SBF)"
built=""
for tools in ${SBF_TOOLS:-v1.52 v1.53 v1.51}; do
  # devnet runs SBPF v0 programs (classic eBPF machine 247); newer SBPF versions are refused at deploy time
  if cargo build-sbf --tools-version "$tools" --arch v0 --manifest-path programs/halley/Cargo.toml; then built="$tools"; break; fi
  echo "platform tools $tools did not build, trying the next"
done
[ -n "$built" ] || { echo "no platform tools built the program"; exit 1; }
echo "built with platform tools $built"
machine=$(python3 -c "import struct;d=open('target/deploy/halley.so','rb').read(64);print(struct.unpack('<H',d[18:20])[0], struct.unpack('<I',d[48:52])[0])")
echo "ELF machine/flags: $machine (247 = SBPF v0, what devnet accepts)"
[ "${machine%% *}" = "247" ] || { echo "build is not SBPF v0"; exit 1; }
echo "== devnet programs for the end-to-end tests"
mkdir -p tests-program/fixtures
solana program dump -u devnet GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y tests-program/fixtures/pm_amm.so
solana program dump -u devnet metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s tests-program/fixtures/mpl_token_metadata.so
echo "== end-to-end tests (LiteSVM, real pm-AMM and Metaplex)"
cargo test --manifest-path tests-program/Cargo.toml -- --test-threads=1
sha256sum target/deploy/halley.so | tee target/deploy/halley.so.sha256
