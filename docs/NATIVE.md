# Deadrop apps (iOS, iPadOS, Mac and Android)

The apps are a Capacitor shell around the same web app in `public/`. The native project lives in
`native/`; nothing in `public/` imports native code. Inside the apps, `native/www/native.js` sets
`globalThis.DeadropNative` before the app loads, and `public/core/platform.js` reads it.

| | Web (PWA) | Apps |
|---|---|---|
| Relay for new mailboxes | whoever served the page | always `https://deadrop.tonysapps.info` |
| Content-Security-Policy | `public/_headers` | same policy as a `<meta>` tag (added by `build-www.mjs`) |
| Service worker | yes | no (files ship inside the app) |
| Alerts while closed | Web Push (VAPID) | Firebase Cloud Messaging, stored on the relay as `fcm:<token>` |
| Face ID / fingerprint | passkey (WebAuthn PRF) | Keychain / Keystore secret released only by biometrics, in the same wrapping slot a passkey uses |
| Deadrop Pro | sold through Polar | App Store in-app purchase `info.tonysapps.deadrop.pro`, or a Polar key bought on the web (App Review 3.1.3(b)); a web-purchase link shows only on the US App Store (3.1.1(a)). `public/ui/pro-native.js` |
| Socket in background | stays open | closed when the app goes to the background, so the relay sends a push instead |

Store IDs: bundle ID and Android application ID `info.tonysapps.deadrop`; App Store Connect record
"Deadrop Messenger"; home-screen name "Deadrop".

## Mac app
The Mac app is the same `App` target built for **Mac Catalyst**, with the same bundle ID, so it is the
macOS platform of the same App Store Connect record (universal purchase: Deadrop Pro bought on iPhone
is owned on the Mac too).
- Capacitor's Swift package ships no Mac Catalyst slice, so CI runs `native/tools/capacitor-catalyst.sh`
  after `cap sync`: it builds the same Capacitor version from Capacitor's own Xcode project for Mac
  Catalyst and points CapApp-SPM and the plugins at that local copy. The iPhone build is untouched.
- Mac only: `App/App-Mac.entitlements` (App Sandbox, network, camera, files the person picks, push,
  associated domains), "Optimize for Mac" interface (device family 6), window shape in `AppDelegate.swift`.
- The web code sees `DeadropNative.mac` (true in the Mac app): Touch ID wording, no "Update now"
  banner (the relay only knows the iPhone version).
- To try it on a Mac: run `tools/capacitor-catalyst.sh` after `npm run sync`, open Xcode, pick "My Mac".

## Share sheet (1.2)
"Deadrop" shows in the iPhone, iPad and Mac share sheets for photos, videos, files, a web link or text (up to 10 items).
- `ios/App/ShareExtension/` is a Share Extension target (`info.tonysapps.deadrop.share`), embedded in the app and built
  for Mac Catalyst too. It never sends anything: it copies what was shared into the App Group
  `group.info.tonysapps.deadrop` (`ShareInbox/<uuid>/`, `manifest.json` written last), turns HEIC and other photos
  the app cannot show into JPEG, skips copying files over 50 MB (`MAX_FILE`), then opens `deadrop://share`. If that
  does not open the app, it says "Open Deadrop to choose who to send it to". Shares nobody picks up are deleted after a day.
- The app reads the inbox through its own plugin, `ios/App/App/ShareInbox.swift` (`MainViewController` registers it;
  `Main.storyboard` points at that class), exposed to the web code as `DeadropNative.takeShared()`.
- The web app checks the inbox at unlock, whenever the app comes to the front, and on `deadrop://share`; then
  "Send to…" lists the chats that can be written in. Text and links go into the chosen chat's message box, files
  through the usual send sheet one by one, so nothing is sent without a tap (`public/app.js`, `test/share.e2e.mjs`).
- Signing: the app and the extension both carry the App Group. CI's automatic signing (`-allowProvisioningUpdates`
  with the Admin API key) registers the extension's App ID, the App Group and their profiles on the first signed run.
  If it cannot, register them once at developer.apple.com: Identifiers, "+", App Groups, `group.info.tonysapps.deadrop`;
  then on both `info.tonysapps.deadrop` and `info.tonysapps.deadrop.share` (make it if missing), enable App Groups and tick it.

## Build locally
```
cd native
npm ci
npm run sync          # build www/ from ../public, then copy it into ios/ and android/
npx cap open ios      # Xcode (Mac only)
npx cap open android  # Android Studio
```
`tools/icons.cjs` regenerates icons and splash screens from `public/icon.svg`.

## CI (`.github/workflows/native.yml`)
- Pull requests that touch `native/` build an unsigned iOS simulator app and an Android debug APK. No secrets needed.
- Pull requests also build the Mac app (unsigned).
- Signed runs first revoke leftover "Apple Development: Created via API" certificates more than 2 hours old (`native/tools/revoke-ci-dev-certs.mjs`). Every run makes one on its throwaway runner, and Apple caps how many a team can have (Tony agreed 2026-12-02).
- Signed runs then delete provisioning profiles for the app and the share extension that lack the App Group (`native/tools/drop-stale-profiles.mjs`), so automatic signing makes fresh ones instead of reusing a profile made before the group was set up.
- Actions, "Deadrop apps", Run workflow, tick "upload": signs the iOS app and sends it to TestFlight, and (with "mac" ticked, the default) signs the Mac app and sends it to App Store Connect. Tick "android" too to sign Android and send it to Play internal testing (as a draft). Android is on hold until there is a test device (Dec 2026).

## One-time setup

### GitHub secrets
Repository, Settings, Secrets and variables, Actions, New repository secret.

| Secret | What it is | Where it comes from |
|---|---|---|
| `APPLE_TEAM_ID` | 10-character team ID | developer.apple.com, Account, Membership details |
| `ASC_KEY_ID` | App Store Connect API key ID | appstoreconnect.apple.com, Users and Access, Integrations, App Store Connect API, Team Keys, "+" with the **Admin** role (Admin lets Apple sign builds for CI, so no certificates are made by hand) |
| `ASC_ISSUER_ID` | Issuer ID | shown above that keys table |
| `ASC_KEY_P8` | the key file itself | the .p8 downloaded once when the key is made; paste the whole text including BEGIN/END lines |
| `ANDROID_KEYSTORE_BASE64` | Android upload key, base64 | `keytool -genkeypair -v -keystore upload.jks -alias upload -keyalg RSA -keysize 4096 -validity 10000 -storetype PKCS12`, then `base64 -i upload.jks` |
| `ANDROID_KEYSTORE_PASSWORD` | its password | the one chosen above (PKCS12 uses one password for store and key) |
| `PLAY_SERVICE_ACCOUNT_JSON` | lets CI upload to Play | Google Cloud service account JSON key, invited in Play Console, Users and permissions, with release permissions for this app |

Keep a copy of `upload.jks` and its password somewhere safe. If it is lost, Play App Signing can reset the upload key.

### Firebase (alerts while the app is closed)
1. console.firebase.google.com, create a project (Analytics off).
2. Add an iOS app and an Android app, both `info.tonysapps.deadrop`.
3. Put `GoogleService-Info.plist` in `native/ios/App/App/` (and add it to the App target in Xcode) and `google-services.json` in `native/android/app/`. These are app settings, not secrets.
4. developer.apple.com, Keys, "+", tick Apple Push Notifications service (environment Sandbox & Production), download the .p8. Upload it in Firebase, Project settings, Cloud Messaging, Apple app configuration, **in both the development and the production slot** (with the key ID and team ID). With only one slot filled, TestFlight builds get `THIRD_PARTY_AUTH_ERROR`.

To check alerts end to end: in the app, Settings, Alerts when closed, Send a test alert. It shows what FCM answered (for example `THIRD_PARTY_AUTH_ERROR` = Apple refused Firebase's APNs key; `relay-not-configured` = the Worker secret is missing).
5. Firebase, Project settings, Service accounts, Generate new private key. Add the JSON to the Worker as the secret `FCM_SERVICE_ACCOUNT` (Cloudflare dashboard, Workers & Pages, deadrop, Settings, Variables and Secrets, type Secret), or `npx wrangler secret put FCM_SERVICE_ACCOUNT < key.json`.

Steps 1 to 3 are done: Firebase project `deadrop-81ce5`, both files committed. Without the plist/json the apps still build and run; the alerts switch just fails to turn on. Without the Worker secret the relay skips native pushes and delivery is unaffected.

### App Store Connect
- Export compliance: Deadrop uses end-to-end encryption built from standard algorithms (not exempt, not offered in France). Each new build waits as "Missing Compliance" in TestFlight until the questions are answered again. `ITSAppUsesNonExemptEncryption` is deliberately not set: NO would claim an exemption, and YES needs an export compliance code from Apple.
- Privacy "nutrition label": no data collected by the developer; the relay holds only ciphertext. Device push tokens go to Google (Firebase) and Apple only to deliver alerts.
- Leave China mainland out of availability.
- Privacy policy URL `https://deadrop.tonysapps.info/privacy/`, support URL `https://deadrop.tonysapps.info/support/` (plain pages in `public/privacy/` and `public/support/`, left out of the app build; Settings, About links to both).

### Google Play
- Developer account ($25 once, ID check). New personal accounts must run a closed test with at least 12 testers for 14 days before production.
- The first .aab must be uploaded by hand in Play Console (download it from a CI run's artifacts); after that the workflow can upload.
- Data safety form: same answers as Apple's privacy label.

## Saving files and invite links
- Saving a received file or exporting a backup opens the system share sheet ("Save to Files", AirDrop, another app) through `native.saveFile`; the file sits in the app's cache only while the sheet is open.
- Invite links (`https://deadrop.tonysapps.info/#i=…`) open the app when it is installed (universal links): `public/.well-known/apple-app-site-association` names app `LJU4593RX3.info.tonysapps.deadrop` for paths `/` with fragment `i=*`, and the app's entitlement claims `applinks:deadrop.tonysapps.info`. Links on the workers.dev address still open the website.

## Deadrop Pro in the app
- Product: App Store Connect, the app, Monetization, In-App Purchases, "+", **Non-Consumable**, reference name "Deadrop Pro", product ID `info.tonysapps.deadrop.pro`. Created 2026-12-24 at $3.99 (USA base price). Needs the Paid Apps agreement (Business section) Active. Apple requires the first in-app purchase to be submitted together with a new app version; until the product exists there, the app shows "Not available in the App Store right now".
- The app checks ownership on the device with StoreKit 2 (`@capgo/native-purchases`), remembers it for the next launch, and re-checks at each launch (refunds lock Pro again). "Restore purchase" covers new phones.
- Web keys: the same `pro-line.js` key check as the website. The Pro server must list `capacitor://localhost` in `ALLOWED_ORIGINS`, or key checks from the app fail.
- The "buy it on the web" link appears only when the App Store country (StoreKit storefront) is `USA`.

## Updates and App Store links
- **Update now banner:** the iPhone app asks the relay (`GET /relay/v1/app/ios`, which asks Apple's public lookup for `info.tonysapps.deadrop`, cached an hour) which version the App Store offers. If it is newer than the installed one, a banner offers "Update now", which opens the App Store page; "Not now" hides it until the next version. Nothing shows before the app is listed, so TestFlight testers rely on TestFlight's own notices. On the website, a new service worker (bump `CACHE` in `public/sw.js`) taking over an open page shows the same banner, and the button reloads.
- **Safari "Open / Get" bar:** `public/index.html` carries `<meta name="apple-itunes-app" content="app-id=6841588513">` (6841588513 is the App Store ID). Safari shows nothing until the app is live. `build-www.mjs` removes it from the app.
- **Version line:** a tiny "Deadrop 1.5.3 (136)" under the chat list and in Settings, About (`public/core/version.js`). Nothing to edit by hand: the apps read their own version and build number from the native app (`MARKETING_VERSION` in the Xcode project; the build number native.yml stamps, run number + 100), and the website shows `public/version.json`, which deploy.yml writes at each deploy from `MARKETING_VERSION` and the commit (for example "1.5.3 · d5050a8"). The one manual step stays the same as before: bump `MARKETING_VERSION` for each upload. Android's `versionName` still defaults to the number in `android/app/build.gradle`.
- **Website link:** Settings, About shows "Get Deadrop for iPhone and iPad" once the relay reports a listed version.
- **At release:** add `"appStore": "https://apps.apple.com/app/id6841588513"` to the Deadrop entry in the Tony's Apps directory (`apps.json`, kept in a separate repository); the directory's share sheet then shows "Get it on the App Store".

## Known gaps before release
- Not yet run on real devices: camera scanning, Face ID, share sheet, universal links.
- Android is on hold until there is a test device. It has no App Links file yet (`assetlinks.json` needs the Play signing key's SHA-256).
