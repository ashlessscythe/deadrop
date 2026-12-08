#!/usr/bin/env bash
# Mac app support for the Capacitor shell (used by the "mac" job in .github/workflows/native.yml).
#
# Capacitor's Swift package (capacitor-swift-pm) ships Capacitor and Cordova as prebuilt frameworks for
# iPhone and the simulator only, with no Mac Catalyst slice. This script builds the same version from
# Capacitor's own Xcode project for Mac Catalyst, wraps it in a local package with the same name, and points
# CapApp-SPM and every plugin at it. Run after `npx cap sync ios`. It only rewrites files that npm and
# `cap sync` regenerate (node_modules, CapApp-SPM/Package.swift), so the iPhone build is untouched.
set -euo pipefail
cd "$(dirname "$0")/.."
NATIVE="$PWD"
VER=$(node -p "require('@capacitor/ios/package.json').version")
WORK="${RUNNER_TEMP:-/tmp}/capacitor-catalyst"
PKG="$WORK/capacitor-swift-pm"   # folder name = package identity the plugins ask for
rm -rf "$WORK"; mkdir -p "$WORK" "$PKG"

git clone -q --depth 1 --branch "$VER" https://github.com/ionic-team/capacitor "$WORK/src"
(cd "$WORK/src/ios/Capacitor" && xcodebuild archive -workspace Capacitor.xcworkspace -scheme Capacitor -configuration Release \
  -destination 'generic/platform=macOS,variant=Mac Catalyst' -archivePath "$WORK/catalyst.xcarchive" -derivedDataPath "$WORK/dd" \
  SKIP_INSTALL=NO BUILD_LIBRARY_FOR_DISTRIBUTION=YES SUPPORTS_MACCATALYST=YES CODE_SIGNING_ALLOWED=NO | tail -n 25; exit ${PIPESTATUS[0]})

for fw in Capacitor Cordova; do
  f="$WORK/catalyst.xcarchive/Products/Library/Frameworks/$fw.framework"
  [ -d "$f" ] || f=$(find "$WORK/dd/Build" -type d -name "$fw.framework" -path '*maccatalyst*' | head -n 1)
  [ -n "$f" ] && [ -d "$f" ] || { echo "::error::$fw.framework was not built for Mac Catalyst"; exit 1; }
  xcodebuild -create-xcframework -framework "$f" -output "$PKG/$fw.xcframework"
done

# App Store processing rejects Capacitor and Cordova without an XCFramework signature (ITMS-91065, they are on
# Apple's list of commonly used SDKs). Capacitor's own release zips are signed; ours are signed here with a
# throwaway self-signed code-signing certificate, which Apple accepts as the signature file.
if [ "$(uname)" = Darwin ]; then
  KC="$WORK/sign.keychain-db"; KP=deadrop-ci
  security create-keychain -p "$KP" "$KC"
  security set-keychain-settings "$KC"
  security unlock-keychain -p "$KP" "$KC"
  cat > "$WORK/cert.cnf" <<'CNF'
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = Deadrop Capacitor Mac build
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -config "$WORK/cert.cnf" -keyout "$WORK/key.pem" -out "$WORK/cert.pem" 2>/dev/null
  openssl pkcs12 -export -inkey "$WORK/key.pem" -in "$WORK/cert.pem" -name "Deadrop Capacitor Mac build" -out "$WORK/id.p12" -passout pass:"$KP" \
    || openssl pkcs12 -export -legacy -inkey "$WORK/key.pem" -in "$WORK/cert.pem" -name "Deadrop Capacitor Mac build" -out "$WORK/id.p12" -passout pass:"$KP"
  security import "$WORK/id.p12" -k "$KC" -P "$KP" -T /usr/bin/codesign
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KP" "$KC" >/dev/null
  security list-keychains -d user -s "$KC" $(security list-keychains -d user | tr -d '"')
  # codesign only uses a certificate it can build a trust chain for (passwordless sudo on CI runners).
  sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain "$WORK/cert.pem" \
    || echo "::warning::could not trust the signing certificate"
  ID=$(openssl x509 -in "$WORK/cert.pem" -noout -fingerprint -sha1 | cut -d= -f2 | tr -d :)
  for fw in Capacitor Cordova; do
    codesign --timestamp -s "$ID" --keychain "$KC" "$PKG/$fw.xcframework"
    codesign -dvv "$PKG/$fw.xcframework" 2>&1 | grep -E '^(Authority|Signature|Timestamp)' | sed "s#^#$fw.xcframework: #"
  done
fi

cat > "$PKG/Package.swift" <<'SWIFT'
// swift-tools-version:5.3
import PackageDescription
// Built by native/tools/capacitor-catalyst.sh: Capacitor with a Mac Catalyst slice.
let package = Package(
    name: "capacitor-swift-pm",
    products: [
        .library(name: "Capacitor", targets: ["Capacitor"]),
        .library(name: "Cordova", targets: ["Cordova"])
    ],
    targets: [
        .binaryTarget(name: "Capacitor", path: "Capacitor.xcframework"),
        .binaryTarget(name: "Cordova", path: "Cordova.xcframework")
    ]
)
SWIFT

# Point every manifest that asks for capacitor-swift-pm by URL at the local copy.
FILES=$(grep -rl --include=Package.swift 'ionic-team/capacitor-swift-pm' "$NATIVE/ios/App/CapApp-SPM" "$NATIVE/node_modules" || true)
[ -n "$FILES" ] || { echo "::error::no Package.swift refers to capacitor-swift-pm"; exit 1; }
for f in $FILES; do
  perl -0pi -e 's#\.package\(\s*url:\s*"https://github\.com/ionic-team/capacitor-swift-pm(?:\.git)?"\s*,[^()]*(?:\([^()]*\)[^()]*)*\)#.package(path: "'"$PKG"'")#g' "$f"
  ! grep -q 'ionic-team/capacitor-swift-pm' "$f" || { echo "::error::could not rewrite $f"; exit 1; }
  echo "Capacitor for Mac: $f"
done
# A pin for the remote package would clash with the local one.
find "$NATIVE/ios/App" -name Package.resolved -delete
