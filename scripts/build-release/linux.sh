#!/usr/bin/env bash
# Runs inside the build container, from a fresh checkout; see ../build-release.py.
# Progress goes to the log, the finished files leave as a tar on descriptor 3.
set -euo pipefail
tag=$1 commit=$2 build_number=$3
out=$HOME/out rust=$HOME/rust android=$HOME/android
export PYTHONDONTWRITEBYTECODE=1
mkdir "$out"

python3 scripts/release-build-inputs.py --install --local --work "$rust" \
  --target x86_64-unknown-linux-gnu --target aarch64-linux-android
python3 scripts/alpha-release.py build-cli --tag "$tag" --commit "$commit" \
  --platform cli-linux-x64 --inputs "$rust/receipt.json" --output "$out"

python3 scripts/android-release-inputs.py --install --local --work "$android" --rust-work "$rust"
python3 scripts/native-alpha.py --platform android-arm64 --tag "$tag" --commit "$commit" \
  --build-number "$build_number" --inputs "$rust/receipt.json" --android-inputs "$android/receipt.json" \
  --output "$out" --unsigned-android --acquire-android-dependencies

cp "$rust/receipt.json" "$out/inputs-linux.json"
cp "$android/receipt.json" "$out/inputs-android.json"
tar --create --directory "$out" --exclude='*-staging' . >&3
