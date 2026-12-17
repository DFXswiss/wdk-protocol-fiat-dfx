# Wallet interface sale

A Sepolia sale of 1 USDT or 0.0001 ETH for EUR, or the same transfer left on the review screen. The patched WDK starter wallet, installed on the iOS simulator, confirms the send or goes back. A confirmed run requires the sandbox to recognize that hash by itself and book the sale through `PayoutInProgress` or `Completed`. At that state `outputAmount` must be positive with at most two decimal places and `outputAsset` must be EUR. Before that state `outputAmount` may be absent.

The default Sepolia target does not cover a smart account or a purchase, the production target sells from a sponsored smart account and has a purchase mode, and neither target covers the bank payout. The wallet runs in a simulator, not on a device, and Maestro taps the controls. It does not cover an unpatched or released wallet. A confirmed run saves `sell-widget-open`, `send-review`, and `send-success`. A rejected run saves `sell-widget-open`, `send-review`, and `send-rejected`. The payment-information step is not captured, because that page prints the payout IBAN next to the deposit address. After a confirmed sale is booked, the runner saves the block explorer page and the booking page. A rejected run has no transaction, so it saves neither. The booking can stay in `Processing` on the sandbox; a confirmed run is then red and is recorded as red.

The starter is not upstream. `build.sh` checks out commit `031e210` and applies `starter.patch`. `ethereum` is switched from the gasless wallet package to the plain EVM wallet (`@tetherto/wdk-wallet-evm`) so a Sepolia account can sign the transfer. Arbitrum and Polygon stay gasless. The confirmation logic is unchanged: `sendAsset` and `onConfirm` still send the amount from the route, and `disabled` at `src/app/send/review.tsx:220` in the starter is unchanged. An Ethereum token fee is display-only and is not added to the token total. A native ETH fee is in ETH and is included in the total.

`starter.patch` changes these files:

- `package.json` adds `@tetherto/wdk-wallet-evm` 1.0.0-beta.17 and `@dfx.swiss/wdk-protocol-fiat-dfx` via `file:../../..`.
- `wdk.config.js` points `ethereum` at `@tetherto/wdk-wallet-evm`, registers protocol `dfx`, and limits that protocol's fiat methods on `ethereum` and `polygon` to `quoteSell`, `sell`, and `buy`.
- `src/wdk/networks.ts` builds Ethereum as a plain account (provider only), sets Sepolia USDT to `0xaa8e23fb1079ea71e0a56f48a2aa51851d8433d0` with 6 decimals, adds native ETH (`id` `eth-ethereum`, 18 decimals, no contract address) before that USDT row for the DFX ETH sale, and leaves Polygon gasless with asset id `usdt-polygon`. `DFX_BINDING` follows `EXPO_PUBLIC_DFX_TARGET`: unset or `sandbox-sepolia` binds wallet key `ethereum`, network `Sepolia`, and environment `sandbox`; `production-polygon` binds wallet key `polygon`, network `Polygon`, and environment `production`. The indexer still has no token type `eth`, so ETH does not appear in Activity.
- `src/wdk/useSend.ts` quotes an Ethereum token fee with `extension().quoteTransfer` and a native fee with `estimateFee` on the hook return. For native ETH that call is `quoteSendTransaction({ to, value })` and the fee is wei, already in the asset unit. `sendAsset` is unchanged.
- `src/components/Button.tsx` forwards `testID` to the pressable.
- `src/components/SeedWordInputGrid.tsx` adds a `testID` on the first word field, the field that already distributes a pasted phrase.
- `src/app/(onboarding)/import.tsx` adds `import-seed` and `import-submit`.
- `src/app/(onboarding)/password.tsx` adds `password-input`, `password-confirm`, and `password-submit`.
- `src/app/_layout.tsx` presents `sell` and `buy` as full-screen modals, the same way send is presented.
- `src/app/buy/_layout.tsx` uses the same stack-plus-toast shell as the other modal routes.
- `src/app/buy/index.tsx` reads `amount` as EUR cents (a positive safe integer; `1100` is 11.00 EUR) and calls `buy` of USDT paid in EUR on `DFX_BINDING.network`. The returned page is shown in a web view. The page URL is not rendered as text and is not logged.
- `src/app/sell/_layout.tsx` uses the same stack-plus-toast shell as the other modal routes.
- `src/app/sell/index.tsx` reads `asset` and an optional `amount`. `amount`, when present, is the crypto amount in base units (a positive safe integer). Without an amount, `ETH` sells 0.0001 ETH (`100000000000000` wei), and an omitted asset or `USDT` sells 1 USDT (`1000000` base units). Both sell for EUR on `DFX_BINDING.network` (`Sepolia` or `Polygon`). Any other asset value, including repeated parameters, shows `Unsupported asset` before calling `sell`. `ETH` on the production target shows `No native ETH sale on Polygon` and does not call `sell`. The returned page is shown in a web view. The page URL is not rendered as text and is not logged.
- `src/app/(app)/(tabs)/wallet.tsx` adds `send-entry` and `sell-entry` (1 USDT). On that row, `wallet-buy` is labeled `Buy` and opens `/buy?amount=1100`, and `sell-eth-entry` is labeled `Sell ETH` and opens `/sell?asset=ETH`. The original Buy button on the first row stays disabled.
- `src/app/send/index.tsx` adds `send-asset-usdt-ethereum` on the Sepolia USDT row, `send-asset-eth-ethereum` on the Sepolia ETH row, and `send-asset-usdt-polygon` on the Polygon USDT row. Other rows have no send test id.
- `src/app/send/amount.tsx` adds `send-recipient`, `send-amount`, and `send-continue`.
- `src/app/send/review.tsx` adds `send-confirm`. A token fee line does not change the amount that is sent. A native ETH fee is included in the total. `onConfirm` and `disabled` are unchanged. Back is the header control labeled `Go back`.
- `src/app/send/success.tsx` adds `send-success-hash` and sets `accessibilityLabel` to the full hash, because the visible text is shortened.

`.npmrc` is not part of the patch. `build.sh` writes `install-links=true` into the starter checkout because the `file:` dependency needs one shared package copy.

## Prerequisites

Xcode, CocoaPods, the iOS 26.5 simulator runtime (the only permitted runtime), Maestro 2.10, a JDK on `PATH`, and Node.js 22 or newer. Install the module probes once with `npm ci` in `e2e/` before `run-sale.mjs`. The app aborts at launch on iOS 27.0. CocoaPods is required by `npx expo prebuild --platform ios`.

`STARTER_COMMIT` defaults to `031e210e8d7ef322a9c3100f5aed3f4b7c6e34e6`, the full hash of `031e210`. An override must be that same hash. The script stops if the checkout is any other commit. That hash is not in the patch. Leave `STARTER_WORKSPACE` and `STARTER_SCHEME` empty to use the single non-Pods workspace and the single shared scheme under `ios/`. Set them when that discovery is not unique.

The module working tree must be clean. `build.sh` stops if `e2e/wallet-ui/.starter` already exists. A failed build leaves that directory; delete it before running the script again. The script does not overwrite it.

## Build

From `e2e/wallet-ui/`:

```sh
./build.sh <simulator-udid>
```

The script clones the starter, checks out `STARTER_COMMIT`, applies `starter.patch`, copies `.env.example` to `.env`, writes `.npmrc`, and installs. The starter does not commit `ios/`. The script then runs `npx expo prebuild --clean --platform ios`, which creates that directory and needs CocoaPods, and only then looks up the workspace and scheme. It builds a Release simulator app with `IPHONEOS_DEPLOYMENT_TARGET=17.0`, terminates and uninstalls any copy already on the simulator, and installs the new app. The script checks the Ethereum provider in `.env` for the Sepolia chain id and does not print `.env`. When `PIMLICO_API_KEY_FILE` is set, the script reads the Pimlico key from that private file and replaces every `YOUR_PIMLICO_KEY` in the starter `.env`. The file must be a regular non-symlink file owned by the current user with mode `0600` or `0400`. The key is never printed. The build uses `umask 077` and keeps the checkout, build output and app bundle in directories with mode `0700`. It checks for skip-worktree and assume-unchanged flags before and after the build. The script then writes `out/build.json` with the module head, the starter commit, the patch digest, the digest of `main.jsbundle` in the installed app, the build target, and `pimlicoKey` (`file` or `placeholder`).

`DFX_TARGET` selects the build. Unset or `sandbox-sepolia` keeps the Sepolia sandbox binding on the plain Ethereum account. `production-polygon` appends `EXPO_PUBLIC_DFX_TARGET=production-polygon` to the starter `.env` and requires `EXPO_PUBLIC_EVM_POLYGON_PROVIDER` to report chain id `0x89`. Any other value exits 2 before cloning. The production build needs `PIMLICO_API_KEY_FILE`, a path to a private file with the Pimlico key. The key is never printed. After the rewrite, the Polygon bundler and paymaster lines must not still contain `YOUR_PIMLICO_KEY`. The sandbox target is unchanged when `PIMLICO_API_KEY_FILE` is unset. Preflight checks the Polygon bundler. It does not check the Pimlico account balance: on Polygon mainnet the paymaster sponsors only from a funded Pimlico account, and at 0 USD `pm_getPaymasterData` refuses, the starter shows no hash after Confirm, and the run ends red at the hash check with nothing sent. That production build binds DFX to `environment: 'production'` and the starter's Polygon gasless wallet, and both builds open Buy for 11.00 EUR beside Sell. `out/build.json` records `target` and `pimlicoKey`.

## Run

From `e2e/`:

```sh
node wallet-ui/run-sale.mjs --seed-file <path> --udid <simulator-udid>
```

That is the preflight. It does not paste the seed, does not start Maestro against the app, does not send, and writes no record. It requires the booted simulator to use iOS 26.5 and Maestro 2.10. Install headless Chromium with `npx playwright install chromium` from `e2e/`. Preflight launches and closes Chromium before any wallet or payment step. Install the screenshot scanners with `brew install tesseract zbar`. Exit 0 means the tree, the installed sale build, the simulator, Maestro, the sandbox version, and the account balance are ready. `--asset` is `usdt` (default) or `eth`. Preflight for the Sepolia target ends as not run when the DFX API asset list does not show the asset with `sellable: true` on Sepolia. Preflight for `usdt` requires at least 1 USDT and 0.0002 ETH. Preflight for `eth` requires at least 0.0001 ETH plus 0.0002 ETH, and does not also require 1 USDT. The same balance gate applies to a rejected run of that asset. The build checks that the starter's configured Ethereum provider reports the Sepolia chain ID before building. Preflight checks for skip-worktree and assume-unchanged flags across the Git index. It compares the bytes of the runner, writer, build script, starter patch, flows, shared account lock and dependency manifests with the corresponding Git objects at HEAD. It also compares the installed module with the working tree. The runner records the backend commit from `upstreams.backend.commit` of `/version` and requires `upstreams.backend.status` to be `up`; it reads `commit` only when `/version` has no `upstreams`, and a value that is not a hexadecimal commit fails.

```sh
node wallet-ui/run-sale.mjs --seed-file <path> --udid <simulator-udid> \
  --send --confirm --follow <minutes> --screenshots <dir> --record <file>
```

```sh
node wallet-ui/run-sale.mjs --seed-file <path> --udid <simulator-udid> \
  --asset eth --send --confirm --follow <minutes> --screenshots <dir> --record <file>
```

```sh
node wallet-ui/run-sale.mjs --seed-file <path> --udid <simulator-udid> \
  --asset usdt --send --reject --follow <minutes> --screenshots <dir> --record <file>
```

`--send` needs exactly one of `--confirm` or `--reject`. Neither flag is accepted without `--send`, and the two flags are not accepted together. `--reject` has the same `--follow`, `--screenshots` and `--record` requirements as a sale. `--follow` is 1 to 240 minutes: the booking wait for a sale, and the observation window for a rejection. `--screenshots` must be a directory owned by the current user with mode `0700`. A sale must not already find `sell-widget-open.png`, `send-review.png`, or `send-success.png` there. A rejection must not already find `sell-widget-open.png`, `send-review.png`, or `send-rejected.png`. `--record` must not exist yet, must not be the seed file, and must not be inside the `--screenshots` directory. `--rpc` defaults to `https://ethereum-sepolia-rpc.publicnode.com`. A sale record has `mode` `sale` and `asset` `USDT` or `ETH`. A rejection record has `mode` `rejected`, `walletConfirmations` 0, and no hash, block, gas used, fee, module status, or explorer reload count.

A send holds `wdk-wallet-ui-run.lock` through cleanup. The builder takes the same lock before building for or changing the simulator. Preflight also takes the shared account lock file before balance checks, keyed by chain ID and lowercase account address. Both locks live under `~/.wdk-protocol-fiat-dfx/locks`. If the simulator lock is held, the builder exits 1 and the runner exits 3. If the account lock is held, the runner exits 3 and reports the lock path and any readable owner details. A send by the previous run may still be pending. Confirm the run has stopped, check the account's pending transactions and, for a smart account, the bundler's pending user operations. Once none are pending, run `node e2e/account-lock.mjs --remove --chain-id <id> --account <address> --owner-pid <pid> --owner-started <iso> --confirm-stopped` from the repository root. The command removes the lock only if its PID and start time still match the owner named in the held-lock message.

If a send may have started, the runner retains the account lock until it reads a matching EOA receipt with status 0 or 1, or decodes the `UserOperationEvent` for the exact user-operation hash from a successful bundling receipt. Either event outcome is final. A reverted bundle leaves the account lock held. The runner prints the retained path, any known transaction or user-operation hashes, and the removal command.

Release and removal share the `<lockPath>.guard` file. If a crash leaves the guard in place, remove the guard by hand only after confirming that no run, release or removal is active. If the owner record cannot be read or the account lock path holds a non-regular entry such as an older lock directory, inspect the entry and remove it by hand after the same checks for active runs and pending transactions or user operations. An orphaned simulator lock also needs manual inspection and removal.

Exit 0 is a pass. Exit 1 is a failed check; the record file then holds one JSONL line with `result` `fail` and `failedCheck`, unless the record cannot be written. A failed flow records the first failed Maestro step as `failedStep` with the IBAN masked; it is also printed when the flow failure stops the run. Exit 2 is usage. Exit 3 means the run did not start: the reason is printed and no record is written; this includes an occupied or uncreatable lock. The runner starts each flow once and never restarts a flow or a step, so `maestroStepRetries` is always 0; it states how the runner works and is not a measurement of what Maestro does inside one step. On a sale, the Sepolia transaction receipt is read for up to 60 seconds and the production user-operation receipt is read for up to 180 seconds, fixed-block balance reads are repeated when a node is lagging, the backend record is read every 20 seconds until `--follow` ends. At `PayoutInProgress` or `Completed`, `outputAmount` must be positive with at most two decimal places and `outputAsset` must be EUR. Either may be absent while the sale is still open. The explorer page is reloaded for up to five minutes until it shows the hash and Success. A USDT receipt must have one matching token Transfer log. On production the log must fall inside the sponsored operation's log range, and the decoded UserOperationEvent sender must match the wallet. An ETH receipt must have the one EIP-7708 system Transfer log measured on Sepolia. On a rejection, the runner waits `--follow` minutes and then checks that the nonce is unchanged, that the balances are unchanged (three for USDT: account USDT, account ETH and deposit USDT; two for ETH: account ETH and deposit ETH), and that the transaction list has no new sale of that asset. The record counts backend reads in `backendReads` and RPC read retries in `rpcReadRetries`. A sale record also counts explorer reloads in `explorerReloads`. A second Maestro process on the machine makes the preflight exit 3, and makes the gap between the two flows exit 1 with `nothing sent`. The runner and the patched wallet leave hash detection to DFX. After sending, the runner reads the transaction list by `inputTxId` and records the backend hash and `detection` `self`. If the module or booking page advances to Completed, the runner requires the same backend row by hash to confirm the transition from PayoutInProgress. A rejection does not look up a hash. It compares the transaction list with the ids read after flow 1.

Exit 130 or 143 means the run was interrupted by SIGINT or SIGTERM. The runner then starts no further send flow, stops the running Maestro process unless the cleanup flow is running, clears the clipboard and the wallet state, writes a record with `failedCheck` `interrupted` when flow 1 had started, `--record` is set and no record was written yet, and releases the simulator lock. The account lock is retained if a send may still be pending. A signal before flow 1 starts writes no record. If a record write is already in progress, it is allowed to finish and may record the earlier result instead. Cleanup errors are reported and can leave state behind. A termination that cannot be caught (SIGKILL, power loss), or a second signal during that cleanup, can leave the seed in the simulator; erase the simulator before the next run.

Preflight reads and validates the seed file once. The import receives the original bytes from memory through the simulator clipboard, and the runner zeroes the byte buffer after feeding the clipboard. On the default target the IBAN is a new Swiss IBAN for that run (clearing `00000`). Each default-target run therefore adds one bank account to the test account, and the flow scrolls past all of them to reach the IBAN field; it allows three minutes for that. After flow 1, the runner reads `GET /v1/sell` with its DFX session. Exactly one active route must match the blockchain, the normalized payout IBAN and the checksum-normalized clipboard address. The runner rejects a zero or self recipient and stops at `deposit-binding` if it cannot establish the match. The record keeps the route ID and matching API address. Flow 2 enters the checked address, and the wallet review still checks the displayed beginning and end of the shortened address. Flow 1 requires the IBAN of the run to be visible on the Payment Information screen. The default-target record stores `CH 00000 (invented per run)` and does not store the IBAN. `--target production-polygon` uses the account holder's saved bank account and never an invented IBAN. Before a record is written, the runner tries up to three times to clear the clipboard. The record reports the result in `clipboardCleared`. If clearing fails, the run exits 1 and the clipboard must be cleared by hand; an earlier failed check remains in the record. Once flow 1 has started, `flow/cleanup.yaml` clears the app state and keychain, waits for the import entry and stops the app. The record reports `walletStateCleared`; cleanup failure makes a passing run fail and preserves any earlier failure.

The runner stages the Maestro and browser screenshots privately. Before copying any evidence, it checks the full set with `tesseract` and `zbarimg`. It exits at `screenshots` and keeps no images in the evidence directory if a scanner is unavailable or fails, OCR finds an IBAN-shaped string or the full payout IBAN or its last eight characters after removing whitespace, or a barcode is decoded. Decoded text stays out of logs and records. OCR and barcode reading can miss text or symbols.

## Production sale

A production sale is `node wallet-ui/run-sale.mjs --target production-polygon --amount <USDT>`. Flow 1 is `flow/sell-1-widget-saved-iban.yaml`. The flow opens the sale screen by link with the amount. Flow 1 scrolls to Payment Information because the DFX announcement banner can push it below the screen. The copy tap is limited to elements below Payment Information, because the menu button in the page header also lies to the right of the address. The payout goes to the account holder's single active bank account. That account is never typed, printed, or recorded. The send is an EIP-7702 gasless user operation. There is no rejection run on production. The widget preselects that saved account, so the flow continues when the account is already selected and taps `Add or select your IBAN` only when that step is shown; it does not take `sell-widget-open`, and the recorded production shots are the review and success screens, the explorer page and the masked app transaction page. The production build needs `PIMLICO_API_KEY_FILE`, a path to a private file with the Pimlico key. The key is never printed. Preflight checks the Polygon bundler with `eth_supportedEntryPoints` and ends as not run when the bundler does not answer. The bundler URL and the response are not printed or recorded; the record keeps only the host. The runner compares the exact backend input amount to the sale amount after rounding to five significant digits, half up, and records backend amounts as decimal text. The deposit address's USDT balance must increase by the exact amount between the previous block and the receipt block. Both balances are recorded.

## Production purchase

The flow is `flow/buy-1-widget.yaml`. The run opens the purchase by link with an amount in EUR cents and a per-run external id, takes one screenshot of the top of the purchase page and clears the simulator clipboard as soon as the flow returns. A clipboard clear failure stops the run and tells the account holder to make no payment and clear the clipboard by hand. The runner then waits for the account holder's bank transfer and matches the DFX record by the external ID. USDT and POL are read at the block before the payout and at the payout block from the archive RPC `https://polygon.gateway.tenderly.co` and compared with the preflight balances. The record stores the preflight balance as before and the latest balance as after.

## Traps

The send and cleanup flows are `flow/sell-1-widget.yaml`, `flow/sell-2-send.yaml`, `flow/sell-2-reject.yaml`, and `flow/cleanup.yaml`. The production sale uses `flow/sell-1-widget-saved-iban.yaml` in place of `flow/sell-1-widget.yaml`. Sepolia flow 1 taps `${SELL_ENTRY}` (`sell-entry` or `sell-eth-entry`). Production flow 1 opens the sale deep link with the requested amount. Flow 2 taps the asset row, types the verified recipient and amount, and opens review. `sell-2-send.yaml` taps `send-confirm` once. `sell-2-reject.yaml` taps `Go back` and does not tap `send-confirm`.

The flows are inputs of `run-sale.mjs` and are not meant to be started on their own. A flow started directly with Maestro can send without the runner's switches, lock, checks, cleanup and record; such a run proves nothing and is not recorded.

Only one Maestro run can use the machine. Two runs share one driver port.

The app aborts at launch on the iOS 27.0 runtime. Use the iOS 26.5 runtime.

Tapping Paste while the clipboard is empty crashes the app. That crash is upstream and is not fixed here.

`npm install` inside the starter follows `file:../../..` into this module. If that install changes the module tree, `build.sh` stops without a build record.

## Recorded runs

Each row holds for the module head it names. The runner, the build script, the patch and the flows changed between the rows; `git log` on this directory lists the changes.

| Date | Module head | Starter | Hash | Block | Backend | Result |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-11-12 | `97f9e71` | `031e210` | [`0xee18075a60…`](https://eth-sepolia.blockscout.com/tx/0xee18075a60e268b19551da59cc800592ba2c1cb01e69dfe75bef1ab7131b6912) | 12119546 | `b71f7eb`, id 10047, `PayoutInProgress` | pass, exit 0 |
| 2026-11-12 | `2feecb3` | `031e210` | [`0x60036918ad…`](https://eth-sepolia.blockscout.com/tx/0x60036918ad68fffb1cfa69044650ae54e1f97d62c3b8d938ff3099fadb00e7a9) | 12120895 | `7ae9b19`, id 10063, `PayoutInProgress` | pass, exit 0 |
| 2026-11-16 | `9375cd1` | `031e210` | none (`--reject`, USDT) | none | `a46bd01`, no new sale | pass, exit 0; nonce 346 before and after |
| 2026-11-16 | `6150990` | `031e210` | [`0x3696c735fa…`](https://eth-sepolia.blockscout.com/tx/0x3696c735faa428928dccfc3933dbe3a96fe407ff0ceeaf7346e330bcc7ee639d) | 12148221 | `a46bd01`, id 10089, `PayoutInProgress` | pass, exit 0; 0.0001 ETH |
| 2026-11-16 | `6150990` | `031e210` | none (`--reject`, USDT) | none | `a46bd01`, no new sale | pass, exit 0; nonce 347 before and after |
| 2026-11-16 | `6150990` | `031e210` | [`0xd0228f4b7f…`](https://eth-sepolia.blockscout.com/tx/0xd0228f4b7f7236fd52214bb91cac177d056ec198612b3bd1cb2d0d72fe871138) | 12148277 | `a46bd01`, id 10090, `PayoutInProgress` | pass, exit 0; 1 USDT |

The records are in [../evidence/2026-11-12-wallet-ui-sale.jsonl](../evidence/2026-11-12-wallet-ui-sale.jsonl). On the same day each of fifteen checks in `run-sale.mjs` was changed once to a plausible wrong version and the run repeated: 15/15 runs exited 1 at the changed check (12 at `2feecb3`; 3 at `bb00b51`; 14 of them sent 1 USDT first; the record of one of the 14 has no hash because its changed check failed before the hash was stored), see [../evidence/2026-11-12-wallet-ui-sale-mutations.jsonl](../evidence/2026-11-12-wallet-ui-sale-mutations.jsonl). Two further runs ended red for other reasons, see [../evidence/2026-11-12-wallet-ui-sale-red.jsonl](../evidence/2026-11-12-wallet-ui-sale-red.jsonl).

The 2026-11-16 records are in [../evidence/2026-11-16-wallet-ui-runs.jsonl](../evidence/2026-11-16-wallet-ui-runs.jsonl). At `6150990` each of nineteen checks added for the ETH sale and for `--reject` was changed once to a plausible wrong version and the run repeated: 19/19 runs exited 1 at the changed check. The twelve ETH-sale mutants each sent 0.0001 ETH first; the seven `--reject` mutants sent nothing. See [../evidence/2026-11-16-wallet-ui-mutations.jsonl](../evidence/2026-11-16-wallet-ui-mutations.jsonl). Two runs ended red for other reasons: the ETH sale at `9375cd1`, whose check required a receipt without logs (0.0001 ETH sent), and a first run of mutant `e06` in which the sell page did not show the bank step (nothing sent). See [../evidence/2026-11-16-wallet-ui-red.jsonl](../evidence/2026-11-16-wallet-ui-red.jsonl).

## Run protocol

From `e2e/`:

```sh
node wallet-ui/write-protocol.mjs --purchase-record <file> --purchase-screenshots <dir> \
  --sale-record <file> --sale-screenshots <dir> \
  [--purchase-bundle <file> --sale-bundle <file>]
```

The script reads the one-line records of a passing production purchase and a passing production sale. Both must have passed on a clean tree with the same account, starter build and backend commit. The sale head must be `HEAD`. The purchase must precede the sale both by record time and by Polygon block and transaction index. The purchase USDT balance after must be the sale USDT balance before. The purchase may come from an earlier head only if it is a full commit id and an ancestor of the sale head. Only the sell flows, `write-protocol.mjs` and this README may have changed since, with renames counted on both sides. The purchase run does not execute those files. The protocol records the sale and purchase heads as `head` and `purchase_head`. The sale must be one paymaster-sponsored confirmation, with an unchanged POL balance, booked to `PayoutInProgress` or `Completed`. The purchase must be `Completed`. The record holds `moduleStatus.byExternalId` and `moduleStatus.byUid`, each USDT / EUR / `completed`, and the writer requires both. The writer refuses rehearsal records. It re-reads `https://api.dfx.swiss/version`, the two Polygon receipts and the sale recipient's USDT balances at both blocks. It checks each screenshot's file type, PNG signature and SHA-256. Any mismatch prints the check name and exits 1 with nothing written. Both records must name the patched starter wallet interface. The writer also checks the backend purchase `outputTxId` and sale `inputTxId` against the respective chain hashes. The sale transfer must be inside the sponsored operation's log range. The script does not sign in and does not send a transaction.

The bundle digests must be equal. When the purchase comes from an earlier head, they may differ because the WDK worklet bundler writes the build time into every build. The writer then needs `--purchase-bundle` and `--sale-bundle` and checks each file against its record. It requires the files to be byte-equal except for the Hermes source hash, the Hermes footer, the worklet manifest id and the build timestamp. The footer is verified as SHA-1 of the preceding bytes. The source hash and worklet id are not recomputed. The protocol records the comparison as `bundle`. Bundle files are not copied. The writer checks the recorded `--fiat-cents` against the purchase record and the recorded `--amount` against the on-chain sale transfer. It builds `befehl` from those arguments, purchase first, with placeholders for sensitive paths and any custom RPC URL. The protocol records money-moving step retries in `wiederholungen` and RPC read retries per leg in `lese_wiederholungen`.

On success it copies the screenshots to `e2e/wallet-ui/out/evidence/<sale head>/purchase/` and `.../sale/` (mode `0700`; refused if that directory exists) and writes `echter-lauf.json` version 2 to the path from `git rev-parse --git-path echter-lauf.json` (mode `0600`; refused if the file exists).

## Evidence rehearsal

A rehearsal is a read-only replay of the checks after sending. It checks an existing production purchase by DFX id, or an existing production sale by user operation hash. It creates no order and sends nothing. The seed signs the account in, and the runner derives the account address from it; the seed is not pasted into a wallet. A sale rehearsal reads the Polygon bundler URL from the built starter and uses the starter for nothing else. A purchase rehearsal does not read the built starter. USDT and POL balances are read at block-1 and at the receipt block from the archive RPC `https://polygon.gateway.tenderly.co`. The written record has `rehearsal` `true` and `result` `rehearsal-pass` or `rehearsal-fail`. `write-protocol.mjs` refuses that record.

From `e2e/`:

```sh
node wallet-ui/run-sale.mjs --target production-polygon --buy --rehearse \
  --rehearse-id <DFX id> --seed-file <path> --screenshots <dir> --record <file>
```

```sh
node wallet-ui/run-sale.mjs --target production-polygon --rehearse \
  --rehearse-user-op <user operation hash> --seed-file <path> --screenshots <dir> --record <file>
```

The `--record` file name must contain `rehearsal`. A sale record lists what the rehearsal does not run in `notRehearsed`: `module-copy`, `build-record`, `maestro`, `simulator`, `preflight-balance`, `sell-quote`, `bundler-entry-points`, `wallet-lock`, `clipboard`, `deposit-binding`, `wallet-ui-flow`, `send-review-screenshot`, `send-success-screenshot`, `wallet-confirmation-count`, `backend-wait`, `installed-bundle`, `wallet-state`. A purchase whose recorded buy has no `externalTransactionId` lists `external-id-match` and `module-status-by-external-id`. A purchase whose buy has an external ID lists `external-id-match` because the rehearsal has no independent ID to compare against.
