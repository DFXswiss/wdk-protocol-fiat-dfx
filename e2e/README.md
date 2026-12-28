# Probes under `e2e/`

The directory name `e2e/` is historical. `real-sell.mjs` and `real-buy.mjs` are real runs without a wallet user interface (hybrid). `live-matrix.mjs` calls the live DFX API and sends no on-chain transaction. `wallet-ui/` is the run in which a wallet user interface confirms the transaction.

Run `npm ci` in the repository root for `signature-diff.mjs` and `bare-smoke.mjs`, which import through the root. Install the runner dependencies from this directory. `e2e/.npmrc` sets `install-links=true` so this module and `@tetherto/wdk` share one `@tetherto/wdk-wallet` copy. A second copy makes registration fail.

```sh
npm ci
```

Node.js 22 or newer. Browser flows and evidence capture require Chromium. Install it from this directory with `npx playwright install chromium`. Do not print a seed. A seed file must be a non-empty regular file owned by the current user with mode `0600` or `0400`, and not a symlink. Every script opens it without blocking and without following a symlink and checks the type before reading, so a FIFO or device fails at once instead of hanging.

`DFX_ENV=production` selects production for `live-matrix.mjs` and `native-quotes.mjs`. Anything else, including an unset variable, selects the sandbox. Sandbox sign-in (`POST /v1/auth`) can create a DFX user. Production sign-in uses the same call on `api.dfx.swiss`.

## Shared account lock

Before moving money, the wallet-UI runner, `real-sell.mjs`, `real-buy.mjs`, `bundler-send.mjs` and `safe-rescue.mjs` use the same lock file per chain ID and lowercase account address under `~/.wdk-protocol-fiat-dfx/locks` in the operating-system user's home directory, independent of `HOME`. A blocked acquisition exits 3 and reports the lock path and, when available, the previous run's PID, start time, script and host. A send or purchase by that run may still be pending. Confirm the run has stopped, check the account's pending transactions and, for a smart account, the bundler's pending user operations. Check the DFX purchase status and bank transfer for a pending purchase. Once the operation is resolved, run `node e2e/account-lock.mjs --remove --chain-id <id> --account <address> --owner-pid <pid> --owner-started <iso> --confirm-stopped` from the repository root. The command still checks the owner's PID and start time. If the record shows a pending purchase, also pass `--purchase-resolved <external-id>` with the exact ID from the held-lock message after confirming that the purchase and bank transfer are resolved. By passing `--confirm-stopped`, you confirm that you performed those checks.

A send that may have started keeps its account locks on exit until its outcome is known. Wallet-UI, hybrid sale and Safe rescue EOA sends bind the transaction receipt to the sender and the nonce read before sending. Bound receipts with status 0 or 1 are final. A user operation is final once the runner decodes the `UserOperationEvent` for its exact hash from a successful bundling receipt, whether the event reports success or failure. A reverted bundle leaves the locks held. The runner reports retained lock paths, any known transaction and user-operation hashes, and the removal commands. A purchase retains its lock on timeout, error or signal once the hybrid script starts writing the validated buy URL or the wallet runner starts the flow that opens the purchase link. The runner atomically saves the external transaction ID as `pendingPurchase` in the account lock before writing the buy URL or starting the wallet flow. Subsequent acquisition attempts report that ID even after the original process stops. The runner clears the pending field after a passing purchase.

Purchase updates, release and removal share the `<lockPath>.guard` file. If a crash leaves the guard in place, remove the guard by hand only after confirming that no run, release or removal is active. If the owner record cannot be read or the lock path holds a non-regular entry such as an older lock directory, inspect the entry and remove it by hand after the same checks for active runs and pending transactions or user operations.

## live-matrix.mjs

Live matrix for ethereum, polygon, arbitrum, base, optimism, bsc, sepolia, polygon-4337, base-4337, tron, solana, bitcoin and spark. Each case registers WDK and then signs in: `getTransactionDetail` of an unknown id must throw `NoSuchElementError` after auth. Sign-in runs for every listed address, including on chains with no tradable asset. The script loads `GET /v1/asset` once without auth. Supply `--seed-file` for existing test accounts and `--addresses-file` containing a JSON map such as `{"sandbox":["<address>"],"production":["<address>"]}`. Both files must be regular files owned by the current user with mode `0600` or `0400` and no symlink at the file itself. A missing or unusable file exits 2 before any network request. The runner compares each derived address with the selected environment's list before that chain's first DFX request. EVM addresses are compared without regard to case, and all others must match exactly. It reports an unlisted chain as skipped. The catalog, profile and version reads each have a 20-second timeout and an 8 MiB limit on the response body. The session check compares full addresses from the profile's active address and address list. For each case it takes rows whose `blockchain` lowercases to that case's network and whose `buyable` or `sellable` flag is true. Each of those assets must appear in `getSupportedCryptoAssets()` for that network. A gap is a failed step named `catalog: <Blockchain>/<name> tradable in the API but missing in the module`. Buy steps use the preferred buyable asset and sell steps the preferred sellable asset, in this order: USDT, USDC, EURC, ZCHF, ETH, POL, SOL, TRX, BTC, BNB, otherwise the first asset in that direction. Sell amounts are 50 units. One direction with no asset is one skip, `buy: no buyable asset on <network> in the API catalog` or `sell: no sellable asset on <network> in the API catalog`. When the preferred buy asset is not sellable, `quoteSell` of that asset must throw `ValueError` with message `Unsupported sell asset or network: <code>`. When the preferred sell asset is not buyable, `quoteBuy` must throw `Unsupported buy asset or network: <code>`. Those rejections count as passed steps. The script sends no on-chain transaction.

Output is `out/matrix-results-sandbox.json` or `out/matrix-results-production.json`. The first object is `meta`: `env`, `head` (`git rev-parse HEAD` of this module), `dirty` (true when `git status --porcelain` is non-empty or Git index flags hide tracked files), `apiVersionStart`, `apiVersionEnd` (the 40-hex backend commit from `GET /version` at the start and the end), `startedAt` and `finishedAt`. A version that changes during the run is a failed step. Session URLs, the seed and JWTs are redacted. The summary line is `SUMMARY: <ok>/<ok+fail> steps ok, <skip> skipped`, then each failure and each skip. Exit 0 only when no step failed. Exit 2 is invalid arguments or an unusable input file. Any failed step exits 1.

```sh
node live-matrix.mjs --seed-file /path/to/seed.txt --addresses-file /path/to/addresses.json
node live-matrix.mjs --seed-file /path/to/seed.txt --addresses-file /path/to/addresses.json base
DFX_ENV=production node live-matrix.mjs --seed-file /path/to/seed.txt --addresses-file /path/to/addresses.json
```

An optional argument limits the run to one `chain` value from the script.

Before network access, the installed module copy is compared with the working tree; a mismatch exits 1 and requires `npm ci` in `e2e`.

Recorded production on 2026-11-24 at `f9cacbc`, command `DFX_ENV=production node live-matrix.mjs`: exit 1, `172/176 steps ok, 7 skipped`. That historical run used a random seed. With the supplied seed, sign-in fails if its Solana address is classified by the DFX API as Bitcoin. See [TESTING.md](../TESTING.md#current-state--measured).

## native-quotes.mjs

Read-only probe of Bitcoin, Lightning, Arkade and Firo. It sends no on-chain transaction. A listed asset must quote for buy and for sell (`cryptoAmount` is a bigint). These four keys are in the native decimals table, so a null or absent API `decimals` uses 8 and an API value wins. An unlisted asset is rejected as unsupported (`Unsupported buy asset or network` or `Unsupported sell asset or network`), not with `Missing decimals`. Exit code 1 on a mismatch. The probe does not cover `BitcoinTestnet4/BTC`.

Before network access, the installed module copy is compared with the working tree; a mismatch exits 1 and requires `npm ci` in `e2e`.

```sh
node native-quotes.mjs
DFX_ENV=production node native-quotes.mjs
```

## signature-diff.mjs

Compares signature normalization with `bs58` (20,000 Solana signatures) and `@noble/curves` (5,000 Spark signatures). No network. Exit code 1 if any mismatch is printed. A recorded run, including a re-run on 2026-11-05, reported 0 mismatches (`commit not recorded`; the same row is in [TESTING.md](../TESTING.md)).

```sh
node signature-diff.mjs
```

## bare-smoke.mjs

Loads `../bare.js` and signs in through a stubbed `fetch`. The current smoke test fails on unexpected requests and checks the detail 404's error class and message. No network and no DFX API. Recorded result: 4/4 on 2026-10-20 and on 2026-11-05 (`commit not recorded`; the same rows are in [TESTING.md](../TESTING.md)). `bare@1.34.1` resolved Bare runtime v1.35.0 on 2026-10-20 and v1.36.0 on 2026-11-05.

```sh
npx --yes bare@1.34.1 bare-smoke.mjs
```

## real-sell.mjs

Real Sepolia sell against `dev.api.dfx.swiss`. WDK signs and sends from this script. No wallet user interface confirms the transaction, so a rejected wallet prompt is not covered.

Without `--send` the script quotes and opens the widget, and sends nothing. `--send` and `--confirm` are both required to send, and then `--follow` (1–240 minutes), `--screenshots` (directory mode `0700`) and `--record <file>` are required. `--asset` is `USDT`, `ETH` or `all` (default `all`). `--account` is `eoa`, `smart` or `all` (default `all`). `--rpc` defaults to a public Sepolia endpoint. `--bundler` defaults to the public Candide Sepolia bundler. `--lock <dir>` takes an additional exclusive lock in the shared lock directory, using the last path component as its name.

`--seed-file` is required. `--out <file>` optionally writes the log to a new file with owner-only permissions; an error ends the log with a line containing `step: error` and `exitCode`. `--explorer <origin>` defaults to `https://eth-sepolia.blockscout.com` and must be an HTTP or HTTPS origin without credentials. `--follow` defaults to 0 and accepts integers from 0 to 240; a send requires at least 1. A send also takes the shared account lock for the EOA and, when selected, the Safe, in addition to any `--lock`.

Every account mode needs `--addresses-file <path>` in the same format as for the live matrix. For `--account smart` or `--account all`, also pass `--safe-index <n>` as a non-negative safe integer. Before any sign-in, every address the run uses must match an entry in the `sandbox` array, ignoring case: the EOA in every mode (it signs in for an EOA sale and funds the Safe), and the derived Safe for `smart` and `all`. This also applies without `--send`. An invalid allowlist file exits 2 and an unlisted EOA or Safe exits 3 before either selected account signs in.

The deposit-address balance in the receipt block must exceed the balance in the previous block by the amount sent, for an EOA and for a Safe. A mismatch exits 1. The sandbox list must contain one Sepolia row for that deposit hash. A Safe USDT transfer must fall in the identified operation's log range. The EntryPoint must emit BeforeExecution before the first UserOperationEvent, with boundary log indices strictly increasing. The confirmed payment information must quote EUR before sending. At `PayoutInProgress` or `Completed`, the payout must be positive EUR with at most two decimal places. The input amount is checked in token base units. If module detail or the booking page reaches Completed first, the script requires the same backend row to confirm the transition. The follow deadline also covers booking verification.

All selected asset and account pairs obtain and check the DFX quote and payment information before a Safe is funded. Before opening the sell widget, the script reads the sellable Sepolia asset's ID from the DFX catalog using that case's session. Both the widget's payment information request and the corresponding response must carry that ID. The script observes the widget's own `PUT /v1/sell/paymentInfos` response. Before reading the body it requires a decimal `content-length` of at most 8 MiB and absent or `identity` content encoding. It also checks the actual body size before decoding. The bundler quotes of a fresh Safe need its funded balance, so the prefund check runs after funding and uses each sale's actual DFX deposit address; if it fails, the funds stay in the Safe, whose address and account index the `safe-preflight` line names. No script in this tree returns them: `safe-rescue.mjs` covers index 0 on Base only.

Exit 2 is usage. Exit 3 means the run did not start: an unusable seed file, duplicate `@tetherto/wdk-wallet` copies, a module copy that differs from this tree (the digest differs, the file list differs, the installed copy is missing, or a symlink is rejected), an unreachable RPC, a preflight `/version` that is unreachable or without a usable answer, an unreachable bundler, a balance too small to send, or an unavailable fixed account lock. Any other failure exits 1, including a bundler HTTP status, a bundler that answers with the wrong chain or EntryPoint, a wrong chain id, a dirty tree, an unavailable optional lock, a git failure, an unavailable DFX protocol, a Safe that already has code, and any other exception. Exit 130 or 143 means SIGINT or SIGTERM. The script releases the optional lock and retains the account locks if a send may still be pending. The record is written in one synchronous step, so a signal leaves either no record or a complete one. A signal cannot recall a transaction that was already sent.

`--record` must not exist yet, must not be the seed file, and must not be `--out`. The file is created with owner-only permissions only after a passing send with a clean tree. Schema `dfx-real-run/v1`. Besides the lock entries in `~/.wdk-protocol-fiat-dfx/locks`, the script writes only the paths given with `--out`, `--screenshots` and `--record`, including temporary staging inside the screenshot directory. It does not check whether those paths are inside the git directory.

```sh
node real-sell.mjs --seed-file /path/to/seed.txt --addresses-file /path/to/addresses.json --asset USDT --account eoa
node real-sell.mjs --seed-file /path/to/seed.txt --safe-index 0 --addresses-file /path/to/addresses.json \
  --send --confirm --follow 30 \
  --screenshots /path/to/shots --record /path/to/run.json --lock /path/to/lock
```

## real-buy.mjs

Real Base purchase against production. The script quotes, and with `--confirm` writes a buy URL to `--url-file` and waits for the payout. The bank transfer is manual. No wallet user interface confirms the transaction. `--confirm` also requires `--screenshots` and `--record <file>`. `--lock <dir>` is optional and uses the last path component as the name in the shared lock directory. `--account` is `smart` or `eoa` (default `smart`). Only USDC. `--rpc` defaults to `https://mainnet.base.org`.

`--screenshots` must be a non-symlink directory owned by the current user with mode `0700`. It is created if missing. Both hybrid scripts require `tesseract` and `zbarimg` when capturing screenshots. They stage each image privately, scan it, and keep it only if it passes. A refusal fails the run. The sale applies a separate vocabulary to each DFX page. The IBAN-shape check retains digit-only parts. It removes exact run values and their renderings, matching run-hex fragments with at least eight normalized characters and either `0x` or a letter from `a` to `f`, and digits followed by a listed lower-case unit such as `24h`. It joins the remaining text without whitespace. The scanner separately checks for known payout IBAN suffixes. The explorer uses the public chain data exception. During a scan, SIGINT or SIGTERM stops the scanner, removes the staged image and exits with status 130 or 143 respectively. See [Evidence images](wallet-ui/README.md#evidence-images).

`--seed-file` is required. `--index` defaults to 0 and accepts integers from 0 to 2147483647; `--asset` defaults to `USDC` and only accepts `USDC`. `--amount` defaults to 15 EUR and must be positive with at most two decimal places. `--wait-minutes` defaults to 240 and accepts integers from 1 to 10080. `--out <file>` optionally writes the log to a new file with owner-only permissions; `--explorer <origin>` defaults to `https://base.blockscout.com` and must be an HTTP or HTTPS origin without credentials. `--url-file` is required with `--confirm`.

For either script, a `--follow` or `--wait-minutes` period that outlasts the widget session ends in failure because the reads do not renew that session.

The file given by `--url-file` must not exist yet, contains the buy URL with a session, is created with owner-only permissions, and should be deleted after the purchase. `--record` must also name a new file and is created with owner-only permissions after a passing run.

The balance after the payout, at the receipt block, must exceed the balance at the previous block by the payout transfer amount. The USDC transfer, in raw units of 6 decimals, rounded with integers to 5 significant digits half up, must equal `outputAmount`.
The buy URL must carry EUR, the asset, Base and the amount. The completed backend record must match the requested EUR cents. Decimal comparisons reject excess fractional places.

Exit 2 is usage. Exit 3 means the run did not start: an unusable seed file, duplicate `@tetherto/wdk-wallet` copies, a module copy that differs from this tree (the digest differs, the file list differs, the installed copy is missing, or a symlink is rejected), an unreachable RPC, a preflight `/version` that is unreachable or without a usable answer, headless Chromium cannot be launched and closed before requesting a purchase, the shared account lock is unavailable, or a `--url-file` cannot be created. An unavailable optional lock, a dirty tree, a chain id that is not Base, an unavailable DFX protocol, a git failure, and any other exception exit 1. Exit 130 or 143 means SIGINT or SIGTERM: the script exits and retains the account lock if it started writing the validated buy URL and the purchase is still unverified. The record is written in one synchronous step, so a signal leaves either no record or a complete one.

No purchase with this script is recorded in [TESTING.md](../TESTING.md). The record schema is the same `dfx-real-run/v1`. Deposit-address fields are omitted because this script does not observe a deposit address. The two backend snapshots keep only `id`, `uid`, `type`, `state`, `inputAsset`, `inputAmount`, `outputAsset`, `outputAmount`, `outputBlockchain`, `outputTxId` (only when it is a transaction hash) and `externalTransactionId`; the payer's bank account and the payment references of the authenticated detail response are not recorded. `sandboxSwitches` is empty. The file is created only after a passing run with a clean tree.

```sh
node real-buy.mjs --seed-file /path/to/seed.txt --amount 15
node real-buy.mjs --seed-file /path/to/seed.txt --confirm --screenshots /path/to/shots \
  --url-file /path/to/url.txt --record /path/to/run.json --lock /path/to/lock
```

## bundler-send.mjs

Sends a Base ERC-4337 user operation through a bundler when `--send` is set. Without `--send` it prints a dry run and sends nothing. `--rpc <url>` is required. `--seed-file <path>` or `WALLET_SIM_SEED_FILE` is required. There is no default RPC and no default seed file. `--bundler`, `--to`, and `--amount` (or `--native --all`) are required. `--send` requires `--confirm` equal to the Safe address. A missing `--rpc` or seed exits 2 and the message does not include the path or URL. Other failures exit 1. An unavailable account lock or a non-loopback RPC or bundler with `--fork-fund` exits 3.

`--account` defaults to 0 and accepts decimal integers without leading zeroes through 2147483647. `--token` defaults to Base USDC and accepts a valid EVM address; `--native` selects ETH and cannot be combined with `--token`. `--all` is only for `--native` and cannot be combined with `--amount`; otherwise `--amount` is a decimal asset amount. `--max-fee` is an optional positive decimal ETH amount. `--fork-fund` is an optional positive decimal asset amount for a local RPC only, and supports only Base USDC when using a token. `--to` must be a valid nonzero address and, for tokens, must differ from the token contract. A confirmed send takes the shared account locks for the Safe and its EOA. With `--fork-fund`, both the RPC and bundler must use `127.0.0.1` or `localhost`.

The ETH that leaves the Safe and its EntryPoint deposit together must equal the amount sent in ETH plus `actualGasCost` of the `UserOperationEvent`, exactly; a mismatch exits 1. Each bundler preflight call (`eth_chainId`, `eth_supportedEntryPoints`) has a 30-second deadline that covers the response body, and the body is read as a stream of at most 8 MiB.

```sh
node bundler-send.mjs --rpc https://mainnet.base.org --bundler https://example.invalid \
  --to 0x0000000000000000000000000000000000000001 --amount 1 --seed-file /path/to/seed.txt
```

## safe-rescue.mjs

Moves the full token or ETH balance of a Base Safe to `--to` when `--send` is set. Without `--send` it prints a dry run. `--rpc <url>` is required. `--seed-file <path>` or `WALLET_SIM_SEED_FILE` is required. There is no default RPC and no default seed file. `--send` requires `--confirm` equal to the Safe address. A missing `--rpc` or seed exits 2 without echoing the value. Other failures exit 1, except an unavailable account lock (exit 3) or an unresolved receipt deadline (exit 4).

`--token` defaults to Base USDC and accepts a valid EVM address; `--native` selects ETH and cannot be combined with `--token`. `--fork-fund` is an optional positive decimal asset amount for a local RPC only, and supports only Base USDC when using a token. `--priority-fee-gwei` is optional and defaults to the RPC estimate. Both the supplied value and the estimate must be greater than 0 and at most 1 gwei. `--to` must be a valid nonzero address and, for tokens, must differ from the token contract. A confirmed send takes the shared account locks for the Safe and its EOA. Each accepted deployment or transfer hash is printed immediately. The runner waits up to ten minutes per receipt, or the positive number of minutes set by `--receipt-timeout-minutes`. That one absolute deadline covers both receipt reads of a transaction, the confirmation and the fee receipt. On timeout it names the unresolved hash and leaves the account locks for recovery. Fee measurement requires a Base receipt with effective gas price, gas used and L1 fee. Its transaction hash, block hash, block number and status must agree with the confirmed receipt.

The script reads two non-public WDK values (`_ownerAccount` and `_getInitCodeOverrides`) to check the owner and the predicted Safe. Those calls are not part of the module's public API.

```sh
node safe-rescue.mjs --rpc https://mainnet.base.org --to 0x0000000000000000000000000000000000000001 \
  --seed-file /path/to/seed.txt
```

## wallet-ui/

`wallet-ui/` drives the patched WDK starter wallet on the iOS simulator. On Sepolia a confirmed run sells 1 USDT or 0.0001 ETH for EUR, and the sandbox must book that hash to `PayoutInProgress` or `Completed`; since the DFX API lists Sepolia USDT and ETH with `sellable: false`, that target now ends as not run at preflight. On `production-polygon` the runner buys USDT or POL paid by bank transfer, sells USDT or POL from the sponsored smart account, and a confirmed sale must reach `Completed` within `--follow`. Booked sales need a positive `outputAmount` with at most two decimal places and `outputAsset` EUR. A rejected run, on either target, leaves the review screen: no confirm tap, nonces and balances unchanged, and no new sale of that asset.

It is the sale confirmed in a wallet user interface. The other scripts do not ask a wallet user interface to confirm. Stand-ins for that run are declared in [docs/test-reality/](../docs/test-reality/).

Build and command: [wallet-ui/README.md](wallet-ui/README.md).

## Record

`real-sell.mjs` and `real-buy.mjs` write `dfx-real-run/v1` only after a passing run whose working tree is still clean and whose Git index has no skip-worktree or assume-unchanged flags. Backend amounts are recorded as decimal text. Keys are English. `wallets` is an array of `{ name, version }`, one entry for each wallet package that sent a transaction in the run. `real-buy.mjs` records the one package registered for the receiving account. A funding entry has no deposit, backend or booking fields by definition. `userInterface` is false. `clientReportedHash` is false. `readRetries` and `explorerReloads` are the counts the script measured. Screenshots are stored per transaction with a SHA-256 of the file.
