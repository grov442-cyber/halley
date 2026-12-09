#!/usr/bin/env bash
# Build and test the Halley guard program. Run by .github/workflows/program.yml; works the same on any machine with
# the Anza Solana toolchain and Rust installed.
set -euo pipefail
cd "$(dirname "$0")/.."
echo "== rule tests (host)"
cargo test -p halley --lib
build() {   # build(arch, tools...) builds target/deploy/halley.so for one SBPF version with the first platform tools that work
  local arch="$1"; shift
  for tools in "$@"; do
    if cargo build-sbf --tools-version "$tools" --arch "$arch" --manifest-path programs/halley/Cargo.toml; then echo "built SBPF $arch with platform tools $tools"; return 0; fi
    echo "platform tools $tools did not build SBPF $arch, trying the next"
  done
  echo "no platform tools built SBPF $arch"; return 1
}
echo "== program build for the tests (SBPF v0: LiteSVM 0.6 loads v0)"
build v0 ${SBF_TOOLS:-v1.52 v1.53 v1.51}
echo "== devnet SBPF features"
solana feature status -u devnet 2>/dev/null | grep -iE "sbpf|sbf" || true
echo "== devnet programs for the end-to-end tests"
mkdir -p tests-program/fixtures
solana program dump -u devnet GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y tests-program/fixtures/pm_amm.so
solana program dump -u devnet metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s tests-program/fixtures/mpl_token_metadata.so
echo "== end-to-end tests (LiteSVM, real pm-AMM and Metaplex)"
cargo test --manifest-path tests-program/Cargo.toml -- --test-threads=1
echo "== program build for devnet (SBPF v3: devnet has SIMD-0500 active, so only v3 programs can be deployed)"
echo "   same source as the tested build, compiled for the newer bytecode version"
build v3 ${SBF_TOOLS_V3:-v1.53 v1.54}
python3 -c "import struct;d=open('target/deploy/halley.so','rb').read(64);print('ELF machine', struct.unpack('<H',d[18:20])[0], 'flags', struct.unpack('<I',d[48:52])[0])"
sha256sum target/deploy/halley.so | tee target/deploy/halley.so.sha256
echo "== IDL (anchor idl build); lands in the build artifact as halley.so.idl.json"
if ! command -v anchor >/dev/null 2>&1; then
  cargo install --git https://github.com/solana-foundation/anchor --tag v0.31.1 anchor-cli --locked -q || echo "anchor-cli did not install"
fi
if command -v anchor >/dev/null 2>&1; then
  (ANCHOR_LOG=true anchor idl build -p halley -o target/deploy/halley.so.idl.json 2>&1 | tail -40) || true; [ -s target/deploy/halley.so.idl.json ] && echo "IDL bytes: $(wc -c < target/deploy/halley.so.idl.json)" || echo "IDL build failed (non-fatal)"
fi
