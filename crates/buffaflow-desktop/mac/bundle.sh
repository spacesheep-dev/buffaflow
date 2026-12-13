#!/bin/sh
# Builds Buffaflow.app: the release binary as the bundle's executable, Info.plist, the mascot icon, an ad-hoc signature.
#   mac/bundle.sh             → target/release/Buffaflow.app
#   mac/bundle.sh --install   … and puts it at ~/Applications/Buffaflow.app, replacing what's there
# The app opens with no arguments; `open Buffaflow.app --args --host <url>` passes some.
# BUFFAFLOW_SIGN=<identity> signs with a certificate instead of ad hoc ("Apple Development: …"). An ad-hoc signature
# changes with every build, so the Keychain asks again for the app's kept keys after each install; a certificate's
# doesn't, so "Always Allow" lasts.
set -eu

install=
for a in "$@"; do
  case $a in
    --install) install=1 ;;
    -h | --help) sed -n '2,8s/^# \{0,1\}//p' "$0"; exit 0 ;;
    *) echo "bundle.sh: unknown argument $a" >&2; exit 2 ;;
  esac
done

mac=$(cd "$(dirname "$0")" && pwd)
crate=$(dirname "$mac")
cargo=$(command -v cargo || echo "$HOME/.cargo/bin/cargo")
"$cargo" build --release --manifest-path "$crate/Cargo.toml"

bin="${CARGO_TARGET_DIR:-$crate/target}/release/buffaflow-desktop"
app="${CARGO_TARGET_DIR:-$crate/target}/release/Buffaflow.app"
version=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$crate/Cargo.toml" | head -n 1)
build=$(git -C "$crate" rev-list --count HEAD 2>/dev/null || echo 1)
# The oldest macOS the binary runs on, as the linker recorded it.
minos=$(vtool -show-build "$bin" | awk '$1 == "minos" { print $2; exit }')

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$bin" "$app/Contents/MacOS/buffaflow-desktop"
sed -e "s/@VERSION@/$version/" -e "s/@BUILD@/$build/" -e "s/@MINOS@/${minos:-11.0}/" \
  "$mac/Info.plist" >"$app/Contents/Info.plist"
plutil -lint -s "$app/Contents/Info.plist"
printf 'APPL????' >"$app/Contents/PkgInfo"
python3 "$mac/icon.py" "$app/Contents/Resources/AppIcon.icns"
codesign --force --sign "${BUFFAFLOW_SIGN:--}" --identifier dev.buffaflow.desktop "$app"
codesign --verify --strict "$app"
echo "built $app ($version, build $build, macOS $minos+)"

if [ -n "$install" ]; then
  dest="$HOME/Applications/Buffaflow.app"
  mkdir -p "$HOME/Applications"
  rm -rf "$dest"
  ditto "$app" "$dest"
  # Launch Services keeps the old bundle's icon until it's told the bundle changed.
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$dest"
  echo "installed $dest"
fi
