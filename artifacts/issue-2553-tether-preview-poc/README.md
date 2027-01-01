# Tether Linux SwiftUI Preview PoC record

This is a preliminary record of the local Linux PoC. It is not an iOS acceptance result, a product dependency proposal, or permission to redistribute Tether-derived output.

## What was exercised

- Codexia's existing `LibraryView`, `AccountScreen`, debug writing fixture, `AuthoringView`, and `EditorState` were loaded through an isolated local preview target.
- A Playwright browser drove the library, account sheet, debug project, outline, writing view, reference menu, reading sheet, and an unprotected-draft guard state.
- The app target used deterministic local state. It did not connect to Codexia's API, perform OAuth, or use the native editor.
- `TextEditor` accepted text and updated `EditorState`, but long-text line spacing differed from the UIKit/TextKit editor. IME, selection, undo, caret, and native scrolling remain unverified.

The prior images were captured as full Tether Preview pages. They show Tether's logo, toolbar, device chrome, and inspector panels around the Codexia canvas. They are not copied into this branch; rights review is required before any further publication. They also lack an exact recorded Codexia source SHA, so they do not satisfy the issue's source-pinned evidence requirement.

The prior capture used a 1440×960 browser viewport in Light appearance. The exported iPhone canvas reported a 402×874 backing size and about 362×787 CSS pixels inside that viewport. Those measurements were inspected after the fact; they were not stored with the previous image files. The current local browser tools report Playwright 1.62.1 and Chromium 156.0.8078.79, also not recorded with the previous images.

## Toolchain and provenance observed locally

| Component | Source / revision | Observed license or integrity | Notes |
| --- | --- | --- | --- |
| Tether | `https://github.com/ldakhoa/tether`, checkout `c6fbe8a486f7596d0089a28f7fd2910c197703d7` | GPL-3.0 | Tether source and generated bundles stay outside Codexia. The revision used at the time of the previous screenshots was not recorded in their manifest. |
| SwiftUIWeb | `https://github.com/iamcgn/swiftui-web.git`, `04671a9fe09b4c8df5e0d6b5aba94c4ef45bb279` | Apache-2.0 | Tether's `build.py` clones this exact revision into its cache. |
| Swift Linux toolchain | `download.swift.org`, Swift 6.4.4 | Detached signature checked against Swift's published keys by `setup-linux.sh` | Linux toolchain, not an Apple SDK. |
| Swift WASM SDK | `download.swift.org`, Swift 6.4.4 WASI artifact | SHA-256 `01e9c7af493f398d545050d5279901fff0fd9f3d0bd2fb345fd5ea862063a734` | Declared in Tether's `Tools/tether-preview/swiftui/build.py`. |
| SwiftPM pins in the cached SwiftUIWeb resolution | JavaScriptKit 0.58.0 (`cadafdcf9a1946ed60dfd22407e7e8dd189920e8`); swift-syntax 601.0.1 (`f99ae8aa18f0cf0d53481901f88a0991dc3bd4a2`); swift-toolchain-sqlite 1.0.13 (`d9b11cb79071d5ab992ff47dfd2e8d6e19418d97`) | Package license terms not individually audited here | The exact versions were read from the local `Package.resolved`. |

The inspected Linux setup downloads the Swift toolchain, the Swift WASI SDK, the pinned SwiftUIWeb checkout, and npm packages from Tether's lockfile. The inspected README says the preview substitutes Lucide icons for SF Symbols and does not ship Apple fonts. No Apple Xcode/iOS/macOS SDK, Simulator runtime, Apple font, or SF Symbols asset was observed in that path. This is a path-level observation, not a complete license review of every transitive npm/SwiftPM dependency or generated artifact.

The exported page includes Tether's browser shell and third-party web UI assets. The app canvas is rendered by SwiftUIWeb/WASM and is not native SwiftUI. Independent local execution does not itself approve combining or redistributing those outputs.

## Compatibility and timing observations

| Area | Result |
| --- | --- |
| `NavigationStack`, `List`, `Section`, `NavigationLink` | Library and debug-fixture navigation rendered and responded to browser input. |
| `.sheet`, `Menu`, `ScrollView`, `Text` | Account sheet, reference menu, and reading sheet rendered. |
| `TextEditor` | Text entry and state updates worked; long-text line spacing differed from native UIKit/TextKit. |
| `AuthenticationServices` | Direct app build stopped with `no such module 'AuthenticationServices'`. |
| UIKit / TextKit / `UIViewRepresentable` | Not available through this WASM target; the local PoC used an external, isolated adapter. That adapter is deliberately not included here. |
| API, OAuth, Keychain, offline persistence and failure states | Not exercised. |

| Measurement recorded in the PoC | Elapsed time | Result |
| --- | ---: | --- |
| Swift 6.4.4 download and signature verification | 53 s | Passed |
| Direct build of the original app entry point | 428 s | Failed at `AuthenticationServices` |
| First isolated Codexia preview build | 415 s | Passed; SwiftPM reported 381.37 s compilation |
| One preview-source edit | 38 s | Passed; SwiftPM reported 11.58 s compilation |
| Library/account incremental build | 44 s | Passed; SwiftPM reported 15.33 s compilation |

These are single observed runs in the existing cloud environment, not a clean-machine benchmark. The PoC adapter and build caches are outside the repository, so a third party cannot reproduce the full target from this branch yet.

## Local capture helper

`capture-codexia-preview.cjs` is a standalone Playwright browser driver for an already-running local preview. It writes app-canvas crops and a manifest outside the repository. It does not build Tether, install dependencies, modify Codexia sources, or connect to Codexia services. The external preview adapter used by the original PoC is not supplied.

Example prerequisites, installed outside the Codexia repository:

```sh
TOOLS_DIR=/tmp/codexia-preview-tools
npm install --prefix "$TOOLS_DIR" playwright@1.62.1
```

After starting an authorized local preview server, set these values to the exact checkouts that produced the page, then run:

```sh
PLAYWRIGHT_MODULE="$TOOLS_DIR/node_modules/playwright" \
PLAYWRIGHT_CHROMIUM_PATH=/usr/bin/chromium \
TETHER_PREVIEW_URL=http://127.0.0.1:3047/ \
CODEXIA_SOURCE_SHA="${CODEXIA_SOURCE_SHA:?export the exact 40-character Codexia source SHA}" \
TETHER_REVISION="${TETHER_REVISION:?export the exact 40-character Tether SHA}" \
SWIFTUIWEB_REVISION="${SWIFTUIWEB_REVISION:?export the exact 40-character SwiftUIWeb SHA}" \
PREVIEW_CAPTURE_DIR=/tmp/codexia-preview-captures \
node artifacts/issue-2553-tether-preview-poc/capture-codexia-preview.cjs
```

The helper requires a loopback URL, checks the expected state text after each action, waits for the device canvas to become pixel-stable with a timeout, and fails on page errors. It captures `#screen` only, not Tether's surrounding controls. The output still comes from Tether's renderer; do not publish those images until their contents and rights are reviewed.

The helper has only passed a Node syntax check. It has not been run end-to-end against a source-pinned clean preview in this branch.

## Acceptance gaps

- No source-pinned, clean-Linux bootstrap for the Codexia preview adapter is included.
- The prior screenshots lack exact source/tool/fixture metadata and include Tether UI around the app canvas.
- Before/after comparison at a fixed Codexia SHA has not been produced.
- Loading, empty, error/retry, offline, authenticated list, dark appearance, keyboard/IME, and native text behavior have not been verified.
- The SwiftUIWeb transitive license inventory and the exact licenses of all bundled page assets still need a complete review.

Do not treat the screenshots or this PoC as native iOS acceptance evidence. No Tether source, adapter source, runtime, WASM build, page bundle, or screenshot is included in this branch.
