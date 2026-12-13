#!/bin/sh
# Builds Buffaflow.app: the release binary as the bundle's executable, Info.plist, the mascot icon, a signature.
#   mac/bundle.sh             → target/release/Buffaflow.app
#   mac/bundle.sh --install   … and puts it at ~/Applications/Buffaflow.app, replacing what's there
# The app opens with no arguments; `open Buffaflow.app --args --host <url>` passes some.
# It's signed with the first "Developer ID Application" certificate in the Keychain, else ad hoc; BUFFAFLOW_SIGN=<identity>
# picks another (`-` for ad hoc). A certificate's signature stays the same across builds, so the Keychain keeps trusting
# the app with its kept keys; an ad-hoc one changes with every build, so the Keychain asks again after each install.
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
sign=${BUFFAFLOW_SIGN:-}
if [ -z "$sign" ]; then
  # `  1) <sha-1> "Developer ID Application: <team>"`: the hash, so two certificates of one name can't be ambiguous.
  found=$(security find-identity -v -p codesigning | grep -m 1 '"Developer ID Application: ' || true)
  sign=$(echo "$found" | awk '{ print $2 }')
  if [ -n "$found" ]; then
    echo "signing with $(echo "$found" | cut -d '"' -f 2)"
  else
    echo "no Developer ID certificate found: signing ad hoc"
  fi
else
  echo "signing with $sign"
fi
codesign --force --sign "${sign:--}" --identifier dev.buffaflow.desktop "$app"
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
