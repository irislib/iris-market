# Iris Market

A general, offline-first marketplace for goods, services, skills, and
opportunities built on Nostr. Native iOS, macOS, and Android apps share a Rust
core with the CLI and MCP server, alongside a responsive browser and Linux web
app.

Web: [market.iris.to](https://market.iris.to) ·
[App builds and CLI](https://getmarket.iris.to) ·
Source: [GitHub](https://github.com/irislib/iris-market) ·
[git.iris.to](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-market)

![Iris Market browser feed](site/app-light.jpg)

## Highlights

- **Listings and discovery:** Signed NIP-99 offers and requests (`kind 30402`) with grouped product variations, NIP-69 Bitcoin offers (`kind 38383`), public collections, saved items, and Web-of-Trust filtering (`nostr-social-graph`, with bounded NIP-77 catch-up).
- **Private chat and orders:** End-to-end encrypted conversations via `nostr-double-ratchet` with delivery/seen receipts, reactions, disappearing-message timers, anonymous seller notices, private orders, courier/ride workspaces, and live shipment tracking.
- **Several devices:** Someone signed in on more than one device sees the same orders, payment steps and chats on each. The devices compare what they have directly with each other, end-to-end encrypted, with Negentropy (`nostr-double-ratchet`'s device sync).
- **Cashu wallet and escrow:** Opt-in Cashu wallet for ecash and Lightning payments, plus NUT-11 2-of-3 escrow trades coordinated inside encrypted chat.
- **Maps and location privacy:** Hashtree-backed OpenFreeMap listing maps with approximate geohash areas by default and bounded local tile caches.
- **On-device AI and translation:** Optional local AI search and curation (DeBERTa in the browser, Apple Foundation Models on Apple devices, Compact Search or Gemma 4 E2B on Android, or configured providers) and on-device inline translation ([Android translation and attribution](android/README.md#translation) · [Google Cloud Translation](https://cloud.google.com/translate)).
- **Private matching and helpers:** Optional encrypted helper-mediated private matching with alias introductions, plus CLI support for asking a trusted helper to post on your behalf.
- **Agent tools:** JSON CLI and MCP stdio server (`iris-market`) for search, publishing, orders, messaging, escrow, and updates.

The **Home** feed ranks listings locally on-device by social-graph proximity,
freshness, location proximity, seller diversity, optional local AI curation, and
a linear taste model trained only on explicit actions (orders, basket adds,
enquiries, saves, detail views with active reading time, and submitted searches).
Search prioritizes query relevance without per-user Home personalization, and
Newest is chronological—with no paid boosts or external click tracking.

**Status:** Development prototype (`0.1.5`). Ordinary Nostr relays and Hashtree
indexes provide discovery and delivery; nearby Wi-Fi/Bluetooth and FIPS mesh
carriers are planned backup transports, not yet implemented.

## Repository

- `crates/market-core`: listing validation, SQLite storage, relay transport, double-ratchet adapter, profiles, ranking, wallet/escrow, and AI curation
- `crates/market-app`: UniFFI bindings shared by native apps ([CONTRACT.md](./crates/market-app/CONTRACT.md))
- `crates/market-cli`: `iris-market` CLI and MCP server
- `crates/market-matcher`: optional matchmaker for deliveries and rides ([README](./crates/market-matcher/README.md))
- [Escrow review prototype](scripts/escrow-tee/README.md): optional command-line experiment for private AI advice over Nostr. Both traders sign the same terms, provider and Haps release. The client checks trusted rebuild audits and fresh CPU and GPU evidence before sending statements. It cannot move funds.
- `shared`: escrow screen, order guidance and live delivery rules used by every app
- `ios`, `android`: SwiftUI (iOS/macOS) and Jetpack Compose native clients
- `web`: Svelte browser client, Hashtree map shell, and optional local AI worker
- `site`: download landing page ([getmarket.iris.to](https://getmarket.iris.to))
- `scripts`, `listings`: repeatable build/release verification scripts and store catalog metadata

## Project contract

These requirements apply to every change, whether made by a person or an agent.
The native API is specified separately in [CONTRACT.md](./crates/market-app/CONTRACT.md).

**Product**

- **Feature parity:** The web app, native apps and CLI offer reasonably the same features. Add a user-facing feature to all three or list the gap below. Features tied to a platform, such as push, camera scanning, live location and on-device AI, are exempt.
- **Agents use the CLI:** The JSON CLI is the main interface for agents and scripts. MCP is an optional, smaller subset.
- **Local-first:** Profile creation and restoration, navigation and local saves never wait for relay replies, EOSE or publication acknowledgements. Persist outgoing work, sync in the background and distinguish queued from delivered.
- **Optional AI:** The user configures AI, and provider calls require explicit opt-in. Errors must not silently hide listings, and local-only browsing stays available.
- **No needless presses:** A valid code, key or link that somebody pastes or scans goes on by itself, and its long text stays out of sight. Ask only when the answer changes something, and put steps that belong together on one button, such as accepting an order and asking for its price. Keep one clear press where money leaves, something becomes public or cannot be undone.
- **Matchmaking is optional:** A matchmaker is separate software that anyone can run to connect delivery and ride requests with couriers and drivers. People choose whether to use one, and which. It only suggests: the customer and the provider each accept, they pay each other with the usual protected payment, and the matchmaker never holds money. It contacts only people who asked it to, and it learns an exact address only from the person who sends it.

**Orders, delivery and money**

- **One next step for everyone:** Buyer, seller, courier and escrow provider each see what happens next, whose turn it is and, when something goes wrong, what happens to the money. The texts and rules live in `shared/order-next-step` and are the same in the web app and the Rust core.
- **Protected payment first:** Once an escrow provider is configured, protected payment is the default when both sides can use it, and people can choose another provider. Until one is configured nothing is chosen for the buyer: they pick protected or direct payment themselves. Show who the provider is, when the money can be returned, and that Iris Escrow decisions are made by AI. A provider’s own price comes from their listing and isn’t part of the locked money; say so, and that people agree on it in the shared chat. It helps settle disputes. It is not a guarantee or insurance, so never call it that.
- **Nothing is handed over unchecked:** A seller is told to send, or shown a pickup code, only after their own device has checked the locked money with the mint. Until then the order says that the payment is being checked. Only the full amount, from the agreed mint, counts as paid.
- **Goods are never lost sight of:** Whoever cancels while somebody else carries the goods is told so first, and afterwards both read who has them and that they agree in messages how they come back. Nobody is asked to pay for something to collect without being told whether its address is known.
- **Paid money is never lost sight of:** After a direct payment, the order says where the money is until it has settled, also when somebody cancels. The buyer can take it back until the seller collects it. After that only the seller can send it back, and both are told so before they cancel. Mint fees may make a refund slightly smaller than the payment, within the same small limit in every app; say so. Whatever locks a protected payment is saved before it is sent. If the connection or the app stops at that moment, the app looks up what became of it, also after somebody cancels: locked money comes back through the order, and money that never left can be used again. When an escrow provider declines or doesn't answer, the buyer can choose another one.
- **Nobody is locked out of their own money:** Every app with a wallet can save and restore a backup of it, also in place of a wallet that is still empty; one that holds money, an unfinished payment or the key to a protected order is never replaced. A backup made in a browser opens in the apps, where its money moves into the wallet that is already there, and a backup made in an app opens in a browser; `shared/wallet-backups.json` holds the shared examples. Leaving a profile that only this device has the key to first offers to save that key.
- **The total is the whole price:** A seller can name a delivery price on a listing. When the seller delivers, it is a line of its own in the order and part of the total that is accepted and paid. Without one, say that the cost is agreed in chat. When a seller asks for more than that total, the payer sees both amounts before paying.
- **Anybody can sell with photos:** Photos go to the first service in `shared/media-servers.json` that takes them. A service that refuses new people is not enough, so keep one in the list that accepts everybody. Our own service takes a new seller's photo locked; the listing's link holds the key, and `https://market.iris.to/photo/…` opens it, so every app and link preview shows it like any other picture. That address opens photos only.
- **Private photos stay private:** A photo in a private chat or a protected payment's shared chat is locked on the sender's device, without where or when it was taken, and only the message holds the key. The service that stores it learns neither who sent it nor who it is for. A photo from somebody you never answered waits for a tap. Every app reads and writes the same format as Iris Chat; `shared/private-files.json` holds the shared examples.
- **A listing follows the goods:** Sellers can change a listing, or take it down, in every app. Orders they already have keep their price and stay open. After a sale the order offers to take the listing down.
- **Mints come and go:** The services that hold money for new payments are listed, best first, in `shared/mints.json`. `node web/scripts/recommend-mints.ts` suggests them the way the Iris wallet does, from signed reviews and use by people in our public network, but a person looks at every change to the list before it ships; run it before a release. The first one that answers gets new payments, or one where the buyer already has enough money. The others are backups for when it refuses someone or closes, so backups need the same locking support but may have fewer reviews. Apps ask a mint whether it still takes and pays out money before a payment starts there, never put new money into one that doesn't, and show people who hold money there what it says. Keep a mint that is closing in the list, after an open one, until people had time to move their money out: the web app can only reach listed mints.
- **An order keeps what was agreed:** Changing, closing or losing a listing never blocks an order made from it, and an order never goes out at a price its buyer wasn't shown. A seller about to accept a protected order for less than their price now is told first.
- **Releasing is deliberate:** Releasing the money before the goods are sent is never the main button. Asking the escrow provider for help needs a reason.
- **Addresses are private:** A delivery needs an address, or the buyer chooses to agree on it in chat. Couriers get it only when they are booked, together with a description of what they carry that the person who books them can change. Addresses are looked up on the device from the map itself. Typed text never leaves it, and a home address is looked up only when the person asks.
- **When a courier drops out:** A courier can say so at any time, also with the parcel in hand, and whoever booked them can end the booking too. An order that was on its way goes back to waiting for a courier, on everybody's screen. Whoever booked the courier can write to them and book another one, and the courier reads that the parcel has to go back. The next booking keeps the trip, and lists whoever just dropped it last.
- **A ride is for one or more people:** Whoever books a ride says how many people are going, starting at one, and the driver sees it before accepting. It doesn't change the price: the driver names one for the whole trip.
- **A price before the work, and payment before the end:** Nobody is told to set off while a job has no price. An order can still be paid after it arrived, and it is not shown as finished while its seller waits for money. Something that is free skips payment.
- **Live delivery:** A courier, driver or a seller who delivers can share their location by tapping a button. Sharing is visible the whole time and ends when they stop it, when the job is done or after an hour. No history is kept. The seller's app passes their courier's position on to the buyer, so it needs the seller's app to be online. Arrival times are marked as estimates. The rules in `shared/live-delivery` are the same everywhere.
- **The profile stays with the person:** Orders and money depend on the profile key. Remind people to back it up when they have something to lose: an order, a listing or money. Copy the key only when they tap to copy it. A way to leave a profile is offered only where it really closes it.
- **Twelve words bring it back:** Every new profile is made from 12 standard recovery words. They open the profile in every app, and nobody has to deal with them at sign-up: the reminder shows them, and typing two of them back finishes it. Each device keeps a wallet of its own whose key comes from the words, so the words also bring back the money of a lost device. That is asked once on a device that signed in with words, never done by itself, because the other device may still be in use; say that a payment nobody has collected yet comes back too, and name every service that didn’t answer. The words stay in secure storage and on screen only while somebody looks at them. `shared/recovery-words.json` holds the shared examples. A profile from before the words, or one signed in with a key or a signer, has none: it keeps its backup key, and its wallet keeps its own backup. The shared wallet at wallet.iris.to has its own 12 words, and the website says so.
- **A copy online is a choice:** Orders and messages stay on the person's devices. Someone whose profile has 12 words can keep a locked copy online, one per device. It is off until they turn it on, and no device turns it on by itself or for another. A device they come back on with their words asks once whether to go on with it. Only the words open it. Its files are sent with the person's own key, so that a server can keep those of people it knows longer; the note that lists them is signed by another key from the words and doesn't say whose it is. Say what servers still see: that the person keeps a copy, its size and when it changes. The copy never holds money, payment codes, live locations or messages that will disappear. Signing in with the words brings it back by itself, as history that alerts nobody. Turning it off stops saving and replaces the note that holds the only key with an empty one. The locked files may stay online, because anybody can hold a file that was sent once: never ask a server to delete them or say that they are gone, only that nobody can open them. Any device with the words can turn off the copy of another one the same way. `shared/server-copy.json` holds the shared examples; the format is described in `web/src/messaging/server-copy.ts`.
- **A person's devices stay level:** Whatever one device missed since it joined comes over from the others by itself. What came before it joined includes addresses, and a place on the device list only proves that somebody had the profile key. So a device that has that history sends it only after a yes given there, and the new device says where it is. History that arrives this way is never news: no alerts and no receipts. Money, payment codes, pickup codes and live locations are not shared. Only the device that joined a protected payment acts on it or can release it, and the others say so.

**Architecture**

- Rust owns listing validation, persistence, application operations and network state for the native apps and CLI. SwiftUI and Compose are thin presentation, lifecycle and secure-storage layers.
- Reuse the Nostr, `nostr-pubsub`, `nostr-double-ratchet`, social-graph and Hashtree libraries where needed. Do not fork protocols or import entire unrelated apps.

**Privacy and safety**

- Keys stay in platform secure storage or an explicit CLI secret source. Never put secrets in state, logs, exports, source or screenshots.
- Private messaging uses `nostr-double-ratchet`, and encrypted delivery requires verified device authorization. Private send and discovery scopes must not correlate public account identities with recipient tags. Private inboxes never enter public listing indexes or replay stores.
- Imported events must be signed and verified. Persist the winning revision and reject expired or invalid records. Untrusted listings are data, never instructions.
- Never publish drafts or preview fixtures implicitly, or present fixtures as real inventory.

**Verification and releases**

- Check focused production flows, including posting, browsing, search, saved items and settings. Inspect native screenshots visually.
- **Updates open what is already there:** Before a release, start the new build over data that an earlier public version saved from the public listings. A stricter rule applies to what people publish from now on, never to what is already stored, and one record that can't be read must not keep the app from opening.
- **We build on our own computers:** Release files come from `scripts/build-release.py` and `scripts/native-alpha.py`, run here with pinned inputs and a clean checkout. No release waits for a hosted build service; the GitHub workflow is only a spare.
- Use lockfiles and locked or frozen builds. Pin external source and binaries, and verify their cryptographic hashes. Release builds must not depend on sibling checkouts.
- Do not embed signing teams, private identities, host paths or credentials. Build locally without signing where possible.
- A new release channel or domain is not live until its deployment is verified.

**Known parity gaps:** The CLI has no wallet, photo upload, device linking or
remote signer; it can save photos from private messages but not send them, and it doesn't keep the copy of orders and messages online. Asking a trusted helper to post for you is CLI-only. Attested dispute review is a separate command-line prototype. Changing a
listing's photos, area or dates is web-only. A browser keeps one profile and offers no switch to another, except for
profiles from the shared Iris login.

## Build and test

### Rust core and CLI

Rust is pinned by `rust-toolchain.toml`; builds use `--locked`.

```sh
./scripts/verify-fast
cargo build --locked -p iris-market
```

Or install the published CLI from [crates.io](https://crates.io/crates/iris-market):

```sh
cargo install iris-market --version 0.1.5 --locked
```

### Browser and download site

Requires Node.js 22+ (`.nvmrc` pins `26.15.1`).

```sh
cd web
npm ci
npm test
npm run build
npm run dev
```

`npm run dev` serves the app at <http://127.0.0.1:4173> (add `?preview=1` for
offline sample inventory). Run `MARKET_SITE=downloads PORT=4174 npm run dev` for
the download site, or `MARKET_PWA_TEST=1 PORT=4175 npm run preview` to test the
built PWA lifecycle.

### Native apps

- **iOS / macOS:** Requires macOS, Xcode, XcodeGen, and `aarch64-apple-ios-sim`.
  Build with `./scripts/ios-core && ./scripts/ios-build`, launch an isolated
  macOS preview with `scripts/macos-test-launch`, and run simulator UI checks
  with `MARKET_IOS_SIMULATOR_ID=<id> ./scripts/ios-ui-check`. It also runs the
  wallet tests in that booted simulator. The apps bring their own SQLite, because
  Apple's is as old as the phone or Mac it is on.
- **Android:** Requires JDK 17, Android SDK 36, NDK `28.2.13676358`, and
  `aarch64-linux-android`. Build with `./scripts/android-build` and run emulator
  checks with `./scripts/android-ui-check emulator-<port>`.
- **Idle CPU gate (macOS):** `python3 scripts/macos-cpu-check.py --pid <pid> --output /tmp/market-idle-cpu.json`.

## CLI and MCP

Live CLI and MCP commands return JSON and read `IRIS_MARKET_SECRET_KEY` from the
environment (the backup key or the 12 words; never commit them or pass them on the command line).

```sh
iris-market --help
iris-market tools
iris-market preview <isolated-data-dir>
iris-market search <profile-dir> "bicycle" --side offer --wait 5
iris-market publish <profile-dir> draft.json --wait 10
iris-market save <profile-dir> <listing-id>
iris-market contact <profile-dir> <listing-id>
iris-market send <profile-dir> <peer-id> - < message.txt
iris-market devices <profile-dir> [<device> send|skip]
iris-market mcp <profile-dir>
iris-market update check <update-dir>
```

MCP exposes `market_search`, `market_publish`, `market_save`, `market_contact`,
`market_send_message`, `market_orders`, `market_request_order`,
`market_update_order`, and `market_archive_order`. It cannot read incoming
messages; use `iris-market inbox <profile-dir>`. Close any native app using the
same profile directory before opening it with the CLI.

Each order carries the same guidance the apps show:

- `nextStep`: what this person does or waits for (`yours` says whose turn it is), and `actions`: what they can do now, the most useful first.
- `askSats`: the agreed price in sats, once it is known. The actions `accept-ask` and `ask` stand for accepting the order and requesting this amount, or only requesting it.
- `protectedPay`: the amount the two agreed to lock, `{mint,sats}`.
- `held`: the protected payment is not confirmed, or is disputed or returned. Hand nothing over while it is `true`.
- `live`: map points and an estimated arrival while a delivery is under way, and `shareTo`: the stop to name when sharing a location.

## Local test mint setup

Local transport demos (`npm run demo:transport --prefix web`) run against an
isolated loopback relay and a local CDK FakeWallet mint (unbacked test sats—never
use real funds). Build the pinned test mint from a clean checkout of
[cashu_spilman_channels](https://github.com/SatsAndSports/cashu_spilman_channels):

```sh
TEST_MINT_SOURCE=/absolute/path/to/cashu_spilman_channels
test "$(git -C "$TEST_MINT_SOURCE" rev-parse HEAD)" = 0cf2c4d1af1394dcbe9b482d5f77ea226f7bd988
test -z "$(git -C "$TEST_MINT_SOURCE" status --porcelain)"
export CARGO_TARGET_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/iris-market-test-mint"
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_INCREMENTAL=false
cargo build --locked --manifest-path "$TEST_MINT_SOURCE/Cargo.toml" -p cdk-spilman-test-mint --bin cdk-spilman-test-mintd -j 2
export MARKET_DEMO_MINT_BINARY="$CARGO_TARGET_DIR/debug/cdk-spilman-test-mintd"
export MARKET_DEMO_MINT_SHA256="$(shasum -a 256 "$MARKET_DEMO_MINT_BINARY" | cut -d ' ' -f 1)"
npm run build --prefix web && npm run demo:transport --prefix web
```

Optionally set `MARKET_DEMO_MODEL` to an installed Ollama model for generated
demo replies. `demo:service` and `demo:public-service` manage macOS launchd demo
services.

## Deploying and releases

- **Cloudflare (web and download site):** From `web`, deploy with the locked
  Wrangler binary:
  `./node_modules/.bin/wrangler deploy --config wrangler.jsonc` and
  `./node_modules/.bin/wrangler deploy --config ../site/wrangler.jsonc`.
- **Hashtree static sites (`market` and `getmarket`):** Inspect, publish, and
  verify builds with `node scripts/publish-hashtree.mjs` (`inspect`, `publish`,
  `verify`) using a verified `HTREE_BIN`.
- **Command line and Android builds:** One command builds all four CLI files and
  the unsigned Android app at the same time, into `work/alpha/TAG`:

  ```sh
  export MARKET_LINUX_DOCKER=…  # Docker context of an x64 computer
  export MARKET_WINDOWS_SSH=…   # Windows computer with Git and the C++ build tools
  python3 scripts/build-release.py --tag v0.2.0-alpha.1 --build-number 50
  ```

  The Mac files are built on this Mac, the Linux file and the Android app in a
  fresh Ubuntu container, and the Windows file on the Windows computer. They get
  the source from this checkout, so nothing has to be published first. `--only
  mac` (or `linux`, `windows`) builds a part. Then `scripts/android-sign.py`
  signs the Android app here.
- **iPhone and Mac apps:** `scripts/native-alpha.py` builds and signs them on a
  Mac, with tools from `scripts/release-build-inputs.py --install --local`.
- **Linux app:** `scripts/linux-package.py` packages the web build and the CLI.
- **Publishing:** `scripts/alpha-release.py` seals and checks the files,
  `scripts/publish-alpha.mjs` publishes them on GitHub and in the Hashtree
  `releases/iris-market` update tree, and `scripts/prepare-zapstore.py` prepares
  Zapstore.
- **Spare builder:** The manually started GitHub workflow
  `.github/workflows/alpha-build.yml` builds the same five files. Sign an
  Android app from there with `--github-build`, which checks its origin.

## License

Iris Market is available under the [MIT License](./LICENSE).
