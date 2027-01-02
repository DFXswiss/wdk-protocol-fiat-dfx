// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

// Sepolia sale of 1 USDT or 0.0001 ETH for EUR, or the same transfer rejected on the review screen.
// --target production-polygon sells a given USDT amount on Polygon mainnet against the production API.
// --target production-polygon --buy buys USDT on Polygon for EUR cents. The account holder pays by bank transfer.
// --buy --rehearse replays the purchase checks against an existing buy. It does not pay and it does not open an order.
// --rehearse replays the production sale checks against an existing sponsored sale. It does not send and it does not open an order.
// The WDK starter wallet on the iOS simulator confirms the send, or leaves the review screen.
// Without --send, only the preflight runs and the app is not driven.
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { closeSync, constants, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import DfxProtocol from '@dfx.swiss/wdk-protocol-fiat-dfx'
import WDK from '@tetherto/wdk'
import WalletManagerEvm from '@tetherto/wdk-wallet-evm'
import { Contract, Interface, JsonRpcProvider, ZeroAddress, getAddress, id, isAddress, parseUnits, toQuantity } from 'ethers'
import { chromium } from 'playwright'
import { FAILED_STATES } from '../../src/constants.js'
import { numberText, parseNumbers } from '../../src/json.js'
import { acquireAccountLock, acquireSimulatorLock, AccountLockError, parseUserOperationCount, trackSend } from '../account-lock.mjs'
import {
  amountRenderings, assertEvidenceImage, isAllowedAddress, isTransactionHash, MAX_HASH_BOX_HEIGHT, MAX_HASH_BOX_WIDTH,
  operationStart, postJsonRpc, readAllowedAddresses,
  readDfxJson, readDfxText, readPrivateBytes, shortenedTx, stopEvidenceScans
} from '../dfx-live-io.mjs'
import { CheckError, NotRunError, ReadDeadlineError, isLagging, readBeforeDeadline, retryRead as repeatRead } from '../read-retry.mjs'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const flowDir = fileURLToPath(new URL('./flow', import.meta.url))
const buildPath = fileURLToPath(new URL('./out/build.json', import.meta.url))
const patchPath = fileURLToPath(new URL('./starter.patch', import.meta.url))
const API = 'https://dev.api.dfx.swiss'
const PRODUCTION_API = 'https://api.dfx.swiss'
const APP = 'https://dev.app.dfx.swiss'
const PRODUCTION_APP = 'https://app.dfx.swiss'
const EXPLORER = 'https://eth-sepolia.blockscout.com'
const PRODUCTION_EXPLORER = 'https://polygon.blockscout.com'
const DEFAULT_RPC = 'https://ethereum-sepolia-rpc.publicnode.com'
const PRODUCTION_RPC = 'https://polygon-bor-rpc.publicnode.com'
// The default Polygon RPC refuses historical state. A purchase and a rehearsal read those blocks here.
const ARCHIVE_RPC = 'https://polygon.gateway.tenderly.co'
const BASELINE_SOURCE = 'archive block-1 via polygon.gateway.tenderly.co'
const PURCHASE_BASELINE_SOURCE = 'preflight latest; archive block-1 and block via polygon.gateway.tenderly.co'
const BUNDLE_ID = 'io.tether.wdk.starter.reactnative'
// The patched starter counts every sponsored user operation it signs and submits in this file
// under Documents in its data container (src/wdk/userOperationCount.ts in starter.patch).
const USER_OPERATION_COUNT_FILE = 'wdk-e2e-user-operations.json'
const USER_OPERATION_COUNT_MAX_BYTES = 4096
const send = trackSend()
const CHAIN_ID = 11155111n
const PRODUCTION_CHAIN_ID = 137n
const USDT = getAddress('0xaa8e23fb1079ea71e0a56f48a2aa51851d8433d0')
const PRODUCTION_USDT = getAddress('0xc2132D05D31c914a87C6611C10748AEb04B58e8F')
// EntryPoint v0.8, the default of the Polygon account in @tetherto/wdk-wallet-evm-7702-gasless 1.0.0-beta.5.
const ENTRY_POINT = getAddress('0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108')
// EIP-7702 delegation designator and the starter's Simple7702Account implementation.
const POLYGON_DELEGATION = '0xef0100e6cae83bde06e4c305530e199d7217f42808555b'
const USER_OP_EVENT_ABI = 'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)'
const BEFORE_EXECUTION_TOPIC = id('BeforeExecution()')
const USDT_AMOUNT = 1000000n
const ETH_AMOUNT = 100000000000000n
const ETH_FEE = parseUnits('0.0002', 18)
const ASSET_TABLE = {
  usdt: {
    symbol: 'USDT',
    decimals: 6,
    baseUnits: USDT_AMOUNT,
    token: USDT,
    sellEntry: 'sell-entry',
    assetTestId: 'send-asset-usdt-ethereum',
    amountText: '1',
    reviewAmount: '^1 USDT$'
  },
  eth: {
    symbol: 'ETH',
    decimals: 18,
    baseUnits: ETH_AMOUNT,
    token: null,
    sellEntry: 'sell-eth-entry',
    assetTestId: 'send-asset-eth-ethereum',
    amountText: '0.0001',
    reviewAmount: '^0[.]0001 ETH$'
  }
}
// Production assets on Polygon. POL is native (DFX asset id 242, 18 decimals, no contract).
const PRODUCTION_ASSETS = {
  usdt: { symbol: 'USDT', decimals: 6, token: PRODUCTION_USDT, assetTestId: 'send-asset-usdt-polygon' },
  pol: { symbol: 'POL', decimals: 18, token: null, assetTestId: 'send-asset-pol-polygon' }
}
const ENTRY_POINT_NONCE_ABI = ['function getNonce(address sender, uint192 key) view returns (uint256 nonce)']
// Polygon PoS emits LogTransfer from this system contract for every native POL value transfer,
// internal calls of a user operation included. Measured on the public receipt
// 0xcd9696a9f8b5c2cc871790bc81d8c8cc2580476a03e590544e17f37bc5bae4e3 (block 99437324): a sponsored
// EntryPoint v0.8 operation (paymaster 0x888888888888Ec68A58AB8094Cc1AD20Ba3D2402) sent POL from its
// sender; BeforeExecution is log 137, one LogTransfer from the sender is log 138, the UserOperationEvent
// is log 164, and the EntryPoint refund LogTransfer to the beneficiary is log 165, outside the range.
// topics: [LogTransfer, token (0x…1010), from, to]; data starts with the amount.
const POL_SYSTEM_ADDRESS = getAddress('0x0000000000000000000000000000000000001010')
const LOG_TRANSFER_TOPIC = id('LogTransfer(address,address,address,uint256,uint256,uint256,uint256,uint256)')
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
// EIP-7708 system address. It emits the one Transfer log of a native ETH send.
const NATIVE_TRANSFER_ADDRESS = getAddress('0xfffffffffffffffffffffffffffffffffffffffe')
const ERC20_ABI = ['function balanceOf(address) view returns (uint256)']
const WALLET_INTERFACE = 'wdk-starter-react-native in the iOS simulator, driven by Maestro'
const IBAN_LABEL = 'CH 00000 (invented per run)'
const PRODUCTION_IBAN_LABEL = 'account holder\'s active bank account (not recorded)'
const FLOW_SHOTS = ['sell-widget-open.png', 'send-review.png', 'send-success.png']
const REJECT_FLOW_SHOTS = ['sell-widget-open.png', 'send-review.png', 'send-rejected.png']
const BUY_FLOW_SHOTS = ['buy-widget-open.png']
const HELPER_TIMEOUT = 60_000
const PROOF_READ_TIMEOUT = 5 * 60_000
const POST_BOOKING_ALLOWANCE = 30 * 60_000
const FLOW_TIMEOUTS = {
  'buy-1-widget.yaml': 450_000,
  'sell-1-widget.yaml': 720_000,
  'sell-1-widget-saved-iban.yaml': 720_000,
  'sell-2-review.yaml': 180_000,
  'sell-2-send.yaml': 360_000,
  'sell-2-reject.yaml': 210_000,
  'cleanup.yaml': 120_000
}
// Short transaction id in explorer-<hash>.png: 10 hex digits, no 0x prefix.
const HASH_SHORT = 10
const SALE_RECORD_FIELDS = [
  'date', 'moduleHead', 'dirty', 'starterCommit', 'patchSha256', 'mainJsbundleSha256',
  'maestroVersion', 'simulatorRuntime', 'walletInterface', 'backendCommitStart', 'backendCommitEnd',
  'account', 'depositAddress', 'apiDepositAddress', 'sellRouteId', 'ibanCountryAndClearing', 'asset', 'mode', 'hash', 'block', 'gasUsed', 'fee',
  'balances', 'walletConfirmations', 'backend', 'moduleStatus', 'backendReads', 'backendReadRetries', 'rpcReadRetries', 'explorerReloads', 'bookingReloads', 'maestroStepRetries', 'clipboardCleared', 'walletStateCleared',
  'screenshots'
]
const PRODUCTION_RECORD_FIELDS = [
  'date', 'moduleHead', 'dirty', 'starterCommit', 'patchSha256', 'mainJsbundleSha256',
  'maestroVersion', 'simulatorRuntime', 'walletInterface', 'backendCommitStart', 'backendCommitEnd',
  'account', 'depositAddress', 'apiDepositAddress', 'sellRouteId', 'ibanCountryAndClearing', 'asset', 'mode',
  'userOperationHash', 'hash', 'block', 'paymaster', 'actualGasCost', 'actualGasUsed', 'feePaidBy', 'bundlerHost', 'polBalance',
  'balances', 'walletConfirmations', 'userOperations', 'backend', 'moduleStatus', 'backendReads', 'backendReadRetries', 'rpcReadRetries', 'explorerReloads', 'bookingReloads', 'maestroStepRetries', 'clipboardCleared', 'walletStateCleared',
  'screenshots'
]
const PURCHASE_RECORD_FIELDS = [
  'date', 'moduleHead', 'dirty', 'starterCommit', 'patchSha256', 'mainJsbundleSha256',
  'maestroVersion', 'simulatorRuntime', 'walletInterface', 'backendCommitStart', 'backendCommitEnd',
  'account', 'ibanCountryAndClearing', 'asset', 'mode', 'fiatCents', 'externalTransactionId', 'quote',
  'hash', 'block', 'payoutFrom', 'value', 'balances', 'backend', 'moduleStatus', 'humanStep', 'waitedSeconds',
  'backendReads', 'backendReadRetries', 'rpcReadRetries', 'explorerReloads', 'bookingReloads', 'maestroStepRetries', 'clipboardCleared', 'walletStateCleared',
  'baselineSource', 'screenshots'
]
// Purchase fields that a read-only rehearsal can fill, plus the fields a later sale rehearsal reuses.
const REHEARSAL_RECORD_FIELDS = [
  'date', 'moduleHead', 'dirty', 'backendCommitStart', 'backendCommitEnd',
  'account', 'ibanCountryAndClearing', 'asset', 'mode', 'fiatCents', 'externalTransactionId',
  'hash', 'block', 'payoutFrom', 'value', 'balances', 'backend', 'moduleStatus',
  'backendReads', 'backendReadRetries', 'rpcReadRetries', 'explorerReloads', 'bookingReloads',
  'rehearsal', 'rehearsedTransaction', 'notRehearsed', 'baselineSource',
  'screenshots'
]
// Production-sale fields a read-only rehearsal can fill. The wallet, the build and the preflight balance are not among them.
const SALE_REHEARSAL_RECORD_FIELDS = [
  'date', 'moduleHead', 'dirty', 'backendCommitStart', 'backendCommitEnd',
  'account', 'depositAddress', 'ibanCountryAndClearing', 'asset', 'mode',
  'userOperationHash', 'hash', 'block', 'paymaster', 'actualGasCost', 'actualGasUsed', 'feePaidBy', 'bundlerHost',
  'balances', 'backend', 'moduleStatus', 'backendReads', 'backendReadRetries', 'rpcReadRetries', 'explorerReloads', 'bookingReloads',
  'rehearsal', 'rehearsedTransaction', 'notRehearsed', 'amountSource', 'baselineSource',
  'screenshots'
]
// Steps of a production sale that this rehearsal does not run.
const SALE_NOT_REHEARSED = [
  'module-copy',
  'build-record',
  'maestro',
  'simulator',
  'preflight-balance',
  'sell-quote',
  'bundler-entry-points',
  'gas-sponsorship',
  'wallet-lock',
  'clipboard',
  'deposit-binding',
  'wallet-ui-flow',
  'send-review-screenshot',
  'send-success-screenshot',
  'wallet-confirmation-count',
  'wallet-user-operation-count',
  'backend-wait',
  'installed-bundle',
  'wallet-state'
]
const REJECT_RECORD_FIELDS = [
  'date', 'moduleHead', 'dirty', 'starterCommit', 'patchSha256', 'mainJsbundleSha256',
  'maestroVersion', 'simulatorRuntime', 'walletInterface', 'backendCommitStart', 'backendCommitEnd',
  'account', 'depositAddress', 'apiDepositAddress', 'sellRouteId', 'ibanCountryAndClearing', 'asset', 'mode', 'observation', 'nonce',
  'balances', 'walletConfirmations', 'backend', 'backendReads', 'backendReadRetries', 'rpcReadRetries', 'maestroStepRetries', 'clipboardCleared', 'walletStateCleared',
  'screenshots'
]
const REJECT_ABSENT = ['hash', 'block', 'gasUsed', 'fee', 'moduleStatus', 'explorerReloads']

class UsageError extends Error {}

function assertModuleCopy () {
  const mismatch = () => new NotRunError('not run: installed module differs from the working tree; run npm ci in e2e')
  const installed = resolve(repoRoot, 'e2e/node_modules/@dfx.swiss/wdk-protocol-fiat-dfx')
  try {
    const collect = base => {
      const files = []
      const visit = relative => {
        const path = resolve(base, relative)
        let current = resolve('/')
        for (const part of path.split('/').filter(Boolean)) {
          current = resolve(current, part)
          if (lstatSync(current).isSymbolicLink()) throw mismatch()
        }
        const stat = lstatSync(path)
        if (stat.isDirectory()) {
          for (const name of readdirSync(path)) visit(`${relative}/${name}`)
        } else if (stat.isFile()) files.push(relative)
        else throw mismatch()
      }
      for (const name of ['package.json', 'index.js', 'bare.js']) {
        if (!lstatSync(resolve(base, name)).isFile()) throw mismatch()
        visit(name)
      }
      for (const name of ['src', 'types']) {
        if (!lstatSync(resolve(base, name)).isDirectory()) throw mismatch()
        visit(name)
      }
      return files.sort()
    }
    const source = collect(repoRoot)
    const copy = collect(installed)
    if (source.length !== copy.length || source.some((file, i) => file !== copy[i])) throw mismatch()
    const digest = path => {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try { return createHash('sha256').update(readFileSync(fd)).digest('hex') } finally { closeSync(fd) }
    }
    for (const file of source) {
      if (digest(resolve(repoRoot, file)) !== digest(resolve(installed, file))) throw mismatch()
    }
  } catch (error) {
    if (error instanceof NotRunError) throw error
    throw mismatch()
  }
}

const state = {
  clipboard: false,
  clipboardClearAttempted: false,
  clipboardPromise: null,
  simulatorLock: null,
  accountLock: null,
  polWidgetCents: null,
  seedBytes: null,
  udid: '',
  provider: null,
  wdk: null,
  options: null,
  recordWritten: false,
  backendReads: 0,
  backendReadRetries: 0,
  proofStarted: false,
  sessionRenewed: false,
  openSession: null,
  moduleRead: null,
  rpcReadRetries: 0,
  explorerReloads: 0,
  bookingReloads: 0,
  browser: null,
  fiat: null,
  session: '',
  saleIban: '',
  purchasePending: false,
  flow1Started: false,
  cleanupAttempted: false,
  cleanupPromise: null,
  releasePromise: null,
  children: new Set(),
  runDeadline: Infinity,
  interrupted: false,
  captureWait: new AbortController(),
  signalExitCode: null,
  signalPromise: null,
  forceExitPromise: null,
  recordPromise: null,
  failurePromise: null,
  failedStep: undefined,
  screenshots: [],
  shotDir: '',
  shotSources: new Map(),
  flowOutputs: [],
  copiedShots: new Set(),
  scannedShots: new Map(),
  refusedShots: new Set(),
  evidence: {},
  secrets: [],
  ibanPatterns: [],
  // Bank references of fiat payouts (outputTxId of a row whose output is not crypto). DFX treats
  // them as private: they stay out of rows, records and logs and must not appear on a screenshot.
  privateReferences: new Set()
}

function redact (value) {
  let text = String(value ?? 'Unknown error')
  const ordered = state.secrets.filter(Boolean).sort((a, b) => b.length - a.length)
  for (const secret of ordered) text = text.split(secret).join('[REDACTED]')
  for (const pattern of state.ibanPatterns) {
    pattern.lastIndex = 0
    text = text.replace(pattern, '[REDACTED]')
  }
  return text
    .replace(/([?&]session=)[^&\s"'<>]+/g, '$1[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/https?:\/\/\S+/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
}

function rememberSecret (value) {
  if (typeof value === 'string' && value !== '') state.secrets.push(value)
}

function compact (value) {
  return String(value ?? '').replace(/[\s\u00a0]/g, '')
}

function rememberIban (iban) {
  rememberSecret(iban)
  rememberSecret(compact(iban))
  const raw = compact(iban)
  const spaced = raw.replace(/(.{4})(?=.)/g, '$1 ')
  rememberSecret(spaced)
  rememberSecret(spaced.replace(/ /g, '\u00a0'))
  const body = [...raw].map(char => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\u00a0?]*')
  state.ibanPatterns.push(new RegExp(body, 'g'))
}

function inventedIban () {
  const bban = '00000' + Array.from({ length: 12 }, () => String(randomInt(10))).join('')
  const remainder = [...`${bban}121700`].reduce((n, digit) => (n * 10 + Number(digit)) % 97, 0)
  return `CH${String(98 - remainder).padStart(2, '0')}${bban}`
}

function git (args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function assertVisibleIndex () {
  const entries = git(['ls-files', '-v', '-z']).split('\0')
  const hidden = entries.find(entry => /^[Sa-z] /.test(entry))
  if (hidden) throw new NotRunError(`not run: Git index hides ${hidden.slice(2)}`)
}

function assertTrackedInputs (head) {
  assertVisibleIndex()
  let flowEntries
  try {
    flowEntries = readdirSync(flowDir, { recursive: true, withFileTypes: true })
  } catch {
    throw new NotRunError('not run: e2e/wallet-ui/flow differs from HEAD')
  }
  const inputs = new Set([
    'e2e/wallet-ui/run-sale.mjs', 'e2e/wallet-ui/write-protocol.mjs', 'e2e/wallet-ui/build.sh',
    'e2e/wallet-ui/starter.patch', 'e2e/account-lock.mjs', 'e2e/dfx-live-io.mjs', 'e2e/read-retry.mjs',
    'e2e/wallet-ui/ocr-allowlist.json', 'e2e/package.json', 'e2e/package-lock.json',
    ...git(['ls-tree', '-r', '--name-only', '-z', head, '--', 'e2e/wallet-ui/flow']).split('\0').filter(Boolean),
    ...flowEntries
      .filter(entry => !entry.isDirectory()).map(entry => relative(repoRoot, join(entry.parentPath, entry.name)))
  ])
  for (const file of inputs) {
    try {
      if (lstatSync(join(repoRoot, file)).isFile() &&
        git(['hash-object', '--no-filters', '--', file]) === git(['rev-parse', `${head}:${file}`])) continue
    } catch {}
    throw new NotRunError(`not run: ${file} differs from HEAD`)
  }
}

function runCapture (command, args, stdinMode, { env, outDir, timeout = HELPER_TIMEOUT, deadline = state.runDeadline } = {}) {
  if (state.forceExitPromise) return Promise.reject(new CheckError('interrupted', 'interrupted during cleanup'))
  const stopAt = Math.min(Date.now() + timeout, deadline)
  const remaining = stopAt - Date.now()
  const timeoutError = () => new CheckError('helper-timeout', `${command} exceeded its process deadline`)
  if (remaining <= 0) return Promise.reject(timeoutError())
  const stdin = stdinMode === 'empty' || Buffer.isBuffer(stdinMode) ? 'pipe' : 'ignore'
  return new Promise((resolve, reject) => {
    let child
    try {
      const options = { stdio: [stdin, 'pipe', 'pipe'], detached: true }
      if (env) options.env = env
      child = spawn(command, args, options)
    } catch (error) {
      reject(error)
      return
    }
    const subprocess = { child, outDir }
    state.children.add(subprocess)
    let expired = false
    let failure
    const expire = async () => {
      expired = true
      try {
        signalGroup(child, 'SIGTERM')
        await delay(5_000)
        const pending = state.children.has(subprocess) ? new Set([subprocess]) : new Set()
        if (pending.size) {
          warnUnclosedChildren(await signalChildrenAndWait(pending, 'SIGKILL', 5_000))
        } else {
          signalGroup(child, 'SIGKILL')
        }
      } finally {
        child.stdin?.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
        child.unref()
        state.children.delete(subprocess)
        reject(timeoutError())
      }
    }
    const timer = setTimeout(expire, Math.max(0, stopAt - Date.now()))
    if (stdin === 'pipe') {
      child.stdin.on('error', error => { failure = error })
      child.stdin.end(stdinMode === 'empty' ? undefined : stdinMode)
    }
    const out = []
    child.stdout.on('data', chunk => out.push(chunk))
    child.stderr.on('data', () => {})
    child.on('error', error => { failure = error })
    child.on('close', code => {
      state.children.delete(subprocess)
      if (expired) return
      clearTimeout(timer)
      if (Date.now() >= stopAt) void expire()
      else if (failure) reject(failure)
      else resolve({ code, stdout: Buffer.concat(out).toString('utf8') })
    })
  })
}

function captureSync (command, args) {
  try {
    return {
      code: 0,
      stdout: execFileSync(command, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: HELPER_TIMEOUT,
        killSignal: 'SIGKILL',
        maxBuffer: 16 * 1024 * 1024
      })
    }
  } catch (error) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout : ''
    if (typeof error?.status === 'number') return { code: error.status, stdout }
    const wrapped = new Error('command failed')
    wrapped.code = error?.code
    throw wrapped
  }
}

function sha256File (path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return createHash('sha256').update(readFileSync(fd)).digest('hex')
  } finally {
    closeSync(fd)
  }
}

function lookupAsset (name) {
  if (name === 'pol') return { ...PRODUCTION_ASSETS.pol, baseUnits: null }
  const asset = ASSET_TABLE[name]
  if (!asset) throw new UsageError('--asset must be usdt, eth or pol')
  const scale = 10n ** BigInt(asset.decimals)
  const expected = asset.symbol === 'ETH' ? scale / 10000n : scale
  if (asset.baseUnits !== expected) throw new UsageError('asset table is inconsistent')
  return asset
}

function productionTarget (options = state.options) {
  return options?.target === 'production-polygon'
}

function purchaseMode (options = state.options) {
  return options?.buy === true
}

function rehearsalMode (options = state.options) {
  return options?.rehearse === true
}

function displayAmount (text) {
  if (!text.includes('.')) return text
  return text.replace(/0+$/, '').replace(/\.$/, '')
}

function selectedAsset () {
  const asset = lookupAsset(state.options.asset)
  if (!productionTarget()) return asset
  const production = PRODUCTION_ASSETS[state.options.asset]
  const amountText = state.options.amount
  // A sale rehearsal learns the amount from the chain and has no --amount text.
  const reviewAmount = typeof amountText === 'string'
    ? `^${displayAmount(amountText).replace(/\./g, '[.]')} ${production.symbol}$`
    : ''
  return {
    ...asset,
    ...production,
    baseUnits: state.options.amountBase,
    sellEntry: 'sell-entry',
    amountText,
    reviewAmount
  }
}

function recordFields () {
  if (rehearsalMode()) return purchaseMode() ? REHEARSAL_RECORD_FIELDS : SALE_REHEARSAL_RECORD_FIELDS
  if (state.options && state.options.reject) return REJECT_RECORD_FIELDS
  if (purchaseMode()) return PURCHASE_RECORD_FIELDS
  if (productionTarget()) return PRODUCTION_RECORD_FIELDS
  return SALE_RECORD_FIELDS
}

function parseSaleAmount (text, { symbol, decimals }) {
  const message = `--amount must be a ${symbol} decimal with at most ${decimals} decimal places`
  if (typeof text !== 'string' || !new RegExp(`^(?:0|[1-9]\\d*)(?:\\.\\d{1,${decimals}})?$`).test(text)) {
    throw new UsageError(message)
  }
  let parsed
  try {
    parsed = parseUnits(text, decimals)
  } catch {
    throw new UsageError(message)
  }
  if (parsed === 0n) throw new UsageError(message)
  return parsed
}

function apiOrigin () {
  return productionTarget() ? PRODUCTION_API : API
}

function appOrigin () {
  return productionTarget() ? PRODUCTION_APP : APP
}

function explorerOrigin () {
  return productionTarget() ? PRODUCTION_EXPLORER : EXPLORER
}

function amountInUnits (value, decimals) {
  const text = numberText(value)
  const match = typeof text === 'string' && /^(\d+)(?:\.(\d+))?(?![\s\S])/.exec(text)
  if (!match || (match[2]?.length ?? 0) > decimals) return null
  return parseUnits(text, decimals)
}

// Backend Util.roundReadable → roundByPrecision(amount, 5), ROUND_HALF_UP, for every asset:
// the base-unit amount is rounded to five significant digits, half up, at the asset's decimals.
function roundedSaleBase (base, decimals = 6) {
  let scale = decimals
  let coeff = base
  while (coeff > 0n && coeff % 10n === 0n) {
    coeff /= 10n
    scale -= 1
  }
  const digits = coeff.toString()
  if (digits.length <= 5) return base
  let kept = BigInt(digits.slice(0, 5))
  if (digits[5] >= '5') kept += 1n
  const exponent = digits.length - 5 - scale + decimals
  return kept * (10n ** BigInt(exponent))
}

function amountCents (value) {
  const cents = amountInUnits(value, 2)
  return cents !== null && cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null
}

function assertRehearseUsage (options) {
  // --rehearse is shared. --buy selects the purchase rehearsal; without it, the sale rehearsal.
  if (!options.rehearse) {
    if (options.rehearseId != null) throw new UsageError('--rehearse-id requires --buy --rehearse')
    throw new UsageError('--rehearse-user-op requires --rehearse')
  }
  if (options.send) throw new UsageError('--rehearse cannot be combined with --send')
  if (options.confirm) throw new UsageError('--rehearse cannot be combined with --confirm')
  if (options.reject) throw new UsageError('--rehearse cannot be combined with --reject')
  if (options.amount != null) throw new UsageError('--rehearse cannot be combined with --amount')
  if (options.fiatCents != null) throw new UsageError('--rehearse cannot be combined with --fiat-cents')
  if (options.follow != null) throw new UsageError('--rehearse cannot be combined with --follow')
  if (options.udid) throw new UsageError('--rehearse cannot be combined with --udid')
  if (options.asset !== 'usdt') throw new UsageError(`--asset ${options.asset} is not valid with --rehearse`)
  if (options.addressesFile != null) throw new UsageError('--addresses-file is only valid for --target sandbox-sepolia')
  if (options.target !== 'production-polygon') throw new UsageError('--rehearse is only valid for --target production-polygon')
  if (options.buy) {
    if (options.rehearseUserOp != null) throw new UsageError('--rehearse-user-op cannot be combined with --buy')
    if (options.rehearseId == null) throw new UsageError('Required argument missing: --rehearse-id <DFX id>')
    if (!/^[1-9]\d*$/.test(options.rehearseId) || !Number.isSafeInteger(Number(options.rehearseId))) {
      throw new UsageError('--rehearse-id must be a positive integer')
    }
    options.rehearseId = Number(options.rehearseId)
  } else {
    if (options.rehearseId != null) throw new UsageError('--rehearse-id requires --buy --rehearse')
    if (options.rehearseUserOp == null) throw new UsageError('Required argument missing: --rehearse-user-op <hash>')
    if (!/^0x[0-9a-fA-F]{64}$/.test(options.rehearseUserOp)) {
      throw new UsageError('--rehearse-user-op must be a 32-byte hex hash')
    }
    options.rehearseUserOp = options.rehearseUserOp.toLowerCase()
  }
  if (!options.screenshots) throw new UsageError('Required argument missing: --screenshots <dir>')
  if (!options.record) throw new UsageError('Required argument missing: --record <file>')
  if (!basename(options.record).includes('rehearsal')) throw new UsageError('--record file name must contain rehearsal')
}

function parseArgs (args) {
  const options = { rpc: DEFAULT_RPC, send: false, confirm: false, reject: false, buy: false, rehearse: false, asset: 'usdt', target: 'sandbox-sepolia' }
  const valued = new Map([
    ['--seed-file', 'seedFile'],
    ['--udid', 'udid'],
    ['--record', 'record'],
    ['--screenshots', 'screenshots'],
    ['--follow', 'follow'],
    ['--rpc', 'rpc'],
    ['--asset', 'asset'],
    ['--target', 'target'],
    ['--amount', 'amount'],
    ['--fiat-cents', 'fiatCents'],
    ['--rehearse-id', 'rehearseId'],
    ['--rehearse-user-op', 'rehearseUserOp'],
    ['--addresses-file', 'addressesFile']
  ])
  const seen = new Set()
  for (let i = 0; i < args.length; i++) {
    const name = args[i]
    if (name === '--send' || name === '--confirm' || name === '--reject' || name === '--buy' || name === '--rehearse') {
      if (seen.has(name)) throw new UsageError(`Duplicate argument: ${name}`)
      seen.add(name)
      options[name.slice(2)] = true
    } else if (valued.has(name)) {
      if (seen.has(name)) throw new UsageError(`Duplicate argument: ${name}`)
      seen.add(name)
      const value = args[++i]
      if (!value || value.startsWith('--')) throw new UsageError(`Missing value for ${name}`)
      options[valued.get(name)] = value
    } else {
      throw new UsageError('Unknown argument')
    }
  }
  if (!options.seedFile) throw new UsageError('Required argument missing: --seed-file <path>')
  if (options.rehearse || options.rehearseId != null || options.rehearseUserOp != null) assertRehearseUsage(options)
  else if (!options.udid) throw new UsageError('Required argument missing: --udid <id>')
  lookupAsset(options.asset)
  if (options.target !== 'sandbox-sepolia' && options.target !== 'production-polygon') {
    throw new UsageError('--target must be sandbox-sepolia or production-polygon')
  }
  if (options.asset === 'pol' && options.target !== 'production-polygon') {
    throw new UsageError('--asset pol is only valid for --target production-polygon')
  }
  if (options.buy) {
    if (options.target !== 'production-polygon') throw new UsageError('--buy is only valid for --target production-polygon')
    if (options.asset === 'eth') throw new UsageError('--asset eth is not valid with --buy')
    if (options.reject) throw new UsageError('--buy and --reject cannot be combined')
    if (options.amount != null) throw new UsageError('--buy and --amount cannot be combined')
    if (!options.rehearse) {
      if (options.fiatCents == null) throw new UsageError('Required argument missing: --fiat-cents <int>')
      const cents = Number(options.fiatCents)
      if (!/^[1-9]\d*$/.test(options.fiatCents) || !Number.isSafeInteger(cents) || String(cents) !== options.fiatCents) {
        throw new UsageError('--fiat-cents must be a positive integer of EUR cents')
      }
      options.fiatCents = cents
    }
  } else if (options.fiatCents != null) {
    throw new UsageError('--fiat-cents requires --buy')
  }
  if (options.target === 'production-polygon') {
    if (options.asset === 'eth') throw new UsageError('--asset eth is not valid for --target production-polygon')
    if (options.addressesFile != null) throw new UsageError('--addresses-file is only valid for --target sandbox-sepolia')
    if (!options.buy && !options.rehearse) {
      const production = PRODUCTION_ASSETS[options.asset]
      if (options.amount == null) throw new UsageError(`Required argument missing: --amount <${production.symbol}>`)
      options.amountBase = parseSaleAmount(options.amount, production)
    }
    if (!seen.has('--rpc')) options.rpc = PRODUCTION_RPC
  } else {
    if (options.amount != null) throw new UsageError('--amount is only valid for --target production-polygon')
    // Every address the Sepolia target uses, the wallet interface of --reject included, must be a listed sandbox test account.
    if (options.addressesFile == null) throw new UsageError('Required argument missing: --addresses-file <path>')
  }
  if (options.confirm && options.reject) throw new UsageError('--confirm and --reject cannot be combined')
  if (options.send && options.confirm === options.reject) throw new UsageError('--send needs exactly one of --confirm or --reject')
  if (!options.send && (options.confirm || options.reject)) throw new UsageError('--confirm and --reject require --send')
  if (options.follow != null) {
    if (!/^(?:[1-9]\d*)$/.test(options.follow) || Number(options.follow) > 240) {
      throw new UsageError('--follow must be an integer from 1 to 240')
    }
    options.follow = Number(options.follow)
  }
  let protocol
  try {
    protocol = new URL(options.rpc).protocol
  } catch {
    throw new UsageError('--rpc must use HTTP or HTTPS')
  }
  if (protocol !== 'http:' && protocol !== 'https:') throw new UsageError('--rpc must use HTTP or HTTPS')
  if (options.send) {
    if (!options.follow) throw new UsageError('--send requires --follow <minutes>')
    if (!options.screenshots) throw new UsageError('--send requires --screenshots <dir>')
    if (!options.record) throw new UsageError('--send requires --record <file>')
  }
  return options
}

function prepareScreenshots (dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new UsageError(`--screenshots cannot be created (${error.code || 'failed'})`)
  }
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw new UsageError('--screenshots must be a non-symlink directory owned by the current user with mode 0700')
  }
}

function assertRecordPath (path, seedFile, screenshots) {
  let recordPath
  let seedPath
  let screenshotsPath
  try {
    recordPath = resolve(realpathSync(dirname(resolve(path))), basename(path))
    seedPath = resolve(realpathSync(dirname(resolve(seedFile))), basename(seedFile))
    screenshotsPath = realpathSync(resolve(screenshots))
  } catch (error) {
    throw new UsageError(`--record or --seed-file parent or --screenshots cannot be resolved (${error.code || 'failed'})`)
  }
  if (recordPath === seedPath) throw new UsageError('--record must not name the seed file')
  const rel = relative(screenshotsPath, recordPath)
  if (rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new UsageError('--record must not be inside --screenshots')
  try {
    lstatSync(path)
    throw new UsageError('--record must name a file that does not exist yet')
  } catch (error) {
    if (error instanceof UsageError) throw error
    if (error.code !== 'ENOENT') throw new UsageError(`--record cannot be checked (${error.code || 'failed'})`)
  }
}

// The shared reader opens without blocking and checks the type before reading, so a FIFO fails at once.
async function readPrivateFile (path) {
  try {
    state.seedBytes = await readPrivateBytes(path, '--seed-file')
  } catch {
    throw new NotRunError('not run: --seed-file must be a non-empty regular file owned by the current user with mode 0600 or 0400, and must not be a symlink.')
  }
  return state.seedBytes.toString('utf8').trim()
}

function takeSimulatorLock () {
  try {
    state.simulatorLock = acquireSimulatorLock({ script: 'run-sale.mjs' })
  } catch (error) {
    if (error instanceof AccountLockError) throw new NotRunError(error.message)
    throw new NotRunError(`not run: cannot take the simulator lock (${error?.code || 'failed'})`)
  }
}

function releaseSimulatorLock () {
  const lock = state.simulatorLock
  if (!lock) return
  state.simulatorLock = null
  lock.release()
}

function proofDeadline () {
  return Math.min(state.runDeadline, Date.now() + PROOF_READ_TIMEOUT)
}

function retryRead (read, options) {
  const counter = options.rpc ? 'rpcReadRetries' : 'backendReadRetries'
  return repeatRead(read, {
    ...options,
    deadline: Math.min(options.deadline ?? proofDeadline(), state.runDeadline),
    onRetry: () => { state[counter]++ },
    noteError: error => send.noteError(error),
    renew: state.sessionRenewed ? undefined : options.renew
  })
}

async function readAtBlock (blockNumber, read, check, message = 'balance read failed') {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) throw new Error('A fixed block number is required')
  if (state.proofStarted) return retryRead(read, { rpc: true, check, message })
  const deadline = Date.now() + 60_000
  while (true) {
    try {
      return await readBeforeDeadline(deadline, read)
    } catch (error) {
      if (!isLagging(error) || Date.now() + 2_000 >= deadline) throw error
      await delay(2_000)
      state.rpcReadRetries++
    }
  }
}

function quantity (value, failedCheck) {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  if (typeof value === 'string' && /^(?:0x[0-9a-fA-F]+|\d+)$/.test(value)) return BigInt(value)
  throw new CheckError(failedCheck, 'value was not a quantity')
}

function bootedRuntime (udid) {
  const listed = captureSync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'])
  if (listed.code !== 0) throw new NotRunError('not run: simulator list failed')
  let body
  try {
    body = JSON.parse(listed.stdout)
  } catch {
    throw new NotRunError('not run: simulator list was not JSON')
  }
  let runtime = null
  const devices = body && typeof body.devices === 'object' ? body.devices : {}
  for (const [key, list] of Object.entries(devices)) {
    if (!Array.isArray(list)) continue
    for (const device of list) {
      if (!device || String(device.udid).toLowerCase() !== udid.toLowerCase() || device.state !== 'Booted') continue
      if (runtime) throw new NotRunError('not run: simulator udid is listed twice')
      runtime = key
    }
  }
  if (!runtime) throw new NotRunError('not run: simulator is not booted')
  if (runtime !== 'com.apple.CoreSimulator.SimRuntime.iOS-26-5') throw new NotRunError(`not run: the simulator runtime is ${runtime}; this run needs iOS 26.5`)
  return runtime
}

function foreignMaestro () {
  let text
  try {
    text = execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 8 * 1024 * 1024
    })
  } catch {
    throw new NotRunError('not run: process list unavailable')
  }
  const rows = []
  for (const line of text.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    if (!match) continue
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] })
  }
  const own = new Set([process.pid])
  let grew = true
  while (grew) {
    grew = false
    for (const row of rows) {
      if (own.has(row.ppid) && !own.has(row.pid)) {
        own.add(row.pid)
        grew = true
      }
    }
  }
  return rows.some(row => !own.has(row.pid) && (/(^|\/|\s)maestro(\s|$)/.test(row.command) || /(^|\s)maestro\.cli\.AppKt(\s|$)/.test(row.command)))
}

function assertNoForeignMaestro (duringSend) {
  let busy
  try {
    busy = foreignMaestro()
  } catch (error) {
    if (duringSend) throw new CheckError('maestro-busy', 'nothing sent')
    throw error
  }
  if (!busy) return
  if (duringSend) throw new CheckError('maestro-busy', 'nothing sent')
  throw new NotRunError('not run: another Maestro process is running')
}

function readBuild () {
  let text
  try {
    text = readFileSync(buildPath, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') throw new NotRunError('not run: out/build.json is missing')
    throw new NotRunError('not run: out/build.json cannot be read')
  }
  let build
  try {
    build = JSON.parse(text)
  } catch {
    throw new NotRunError('not run: out/build.json is not JSON')
  }
  if (!build || typeof build !== 'object') throw new NotRunError('not run: out/build.json is not an object')
  if (build.moduleDirty !== false) throw new NotRunError('not run: out/build.json does not record a clean module tree')
  if (typeof build.moduleHead !== 'string' || !/^[0-9a-f]{40,64}$/.test(build.moduleHead)) {
    throw new NotRunError('not run: out/build.json has no moduleHead')
  }
  if (typeof build.starterCommit !== 'string' || !/^[0-9a-f]{40}$/.test(build.starterCommit)) {
    throw new NotRunError('not run: out/build.json has no starterCommit')
  }
  for (const key of ['patchSha256', 'mainJsbundleSha256']) {
    if (typeof build[key] !== 'string' || !/^[0-9a-f]{64}$/.test(build[key])) {
      throw new NotRunError(`not run: out/build.json has no ${key}`)
    }
  }
  return build
}

function installedBundleSha (udid) {
  const listed = captureSync('xcrun', ['simctl', 'get_app_container', udid, BUNDLE_ID, 'app'])
  if (listed.code !== 0) throw new NotRunError('not run: starter app is not installed')
  const container = listed.stdout.trim()
  if (container === '' || container.includes('\n')) throw new NotRunError('not run: app container path is not a single line')
  try {
    return sha256File(join(container, 'main.jsbundle'))
  } catch (error) {
    send.noteError(error)
    throw new NotRunError('not run: installed app has no readable main.jsbundle')
  }
}

function httpFailure (status) {
  const error = new Error('HTTP read failed')
  error.status = status
  return error
}

// Complete the bounded body inside the attempt. Parsing and business checks stay outside it.
async function backendText (url, options, { timeout = 30_000, ...step }) {
  return retryRead(async stop => {
    const signal = AbortSignal.timeout(Math.min(timeout, Math.max(1, stop - Date.now())))
    const response = await fetch(url, { ...options(), redirect: 'error', signal })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw httpFailure(response.status)
    }
    return readDfxText(response)
  }, step)
}

async function readVersion (preflight) {
  const fail = message => {
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new CheckError('backend-commit', message)
  }
  let body
  try {
    if (preflight || !state.proofStarted) {
      const response = await fetch(`${apiOrigin()}/version`, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
      if (!response.ok) fail(`version returned HTTP ${response.status}`)
      body = await readDfxJson(response)
    } else {
      let authenticated = state.sessionRenewed
      const options = () => authenticated ? { headers: { authorization: `Bearer ${state.session}` } } : {}
      body = JSON.parse(await backendText(`${apiOrigin()}/version`, options, {
        check: 'backend-commit',
        message: 'version unreachable',
        timeout: 20_000,
        renew: async stop => {
          await renewSession(stop)
          authenticated = true
        }
      }))
    }
  } catch (error) {
    if (error instanceof CheckError || error instanceof NotRunError) throw error
    send.noteError(error)
    fail(error instanceof SyntaxError || error?.cause instanceof SyntaxError ? 'version returned no JSON' : 'version unreachable')
  }
  if (body?.upstreams !== undefined) {
    const backend = body.upstreams && typeof body.upstreams === 'object' && !Array.isArray(body.upstreams)
      ? body.upstreams.backend
      : undefined
    if (!backend || typeof backend !== 'object' || Array.isArray(backend) || backend.status !== 'up' ||
      typeof backend.commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(backend.commit)) {
      fail('version has no backend commit')
    }
    return backend.commit
  }
  if (typeof body?.commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(body.commit)) fail('version has no backend commit')
  return body.commit
}

async function deriveAccount (seed, rpc) {
  const key = productionTarget() ? 'polygon' : 'sepolia'
  const wdk = new WDK(seed).registerWallet(key, WalletManagerEvm, { provider: rpc })
  try {
    const account = await wdk.getAccount(key, 0)
    return getAddress(await account.getAddress())
  } finally {
    await wdk.dispose?.()
  }
}

function polygonEndpoint (service) {
  const envPath = fileURLToPath(new URL('./.starter/.env', import.meta.url))
  let text
  try {
    text = readFileSync(envPath, 'utf8')
  } catch {
    throw new NotRunError('not run: starter .env cannot be read')
  }
  const prefix = `EXPO_PUBLIC_EVM_POLYGON_${service.toUpperCase()}_URL=`
  let found = null
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (!line.startsWith(prefix)) continue
    if (found !== null) throw new NotRunError(`not run: starter .env has more than one polygon ${service} url`)
    found = line.slice(prefix.length).trim()
  }
  if (!found) throw new NotRunError(`not run: starter .env has no polygon ${service} url`)
  let parsed
  try {
    parsed = new URL(found)
  } catch {
    throw new NotRunError(`not run: polygon ${service} url is not a url`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new NotRunError(`not run: polygon ${service} url must use HTTP or HTTPS`)
  }
  if (!parsed.host) throw new NotRunError(`not run: polygon ${service} url has no host`)
  rememberSecret(found)
  return found
}

function readPolygonBundler () {
  state.bundlerUrl = polygonEndpoint('bundler')
  return new URL(state.bundlerUrl).host
}

async function assertPolygonBundlerAnswers () {
  let body
  try {
    // 30-second deadline, body included, and at most 8 MiB of response.
    body = await postJsonRpc(state.bundlerUrl, { jsonrpc: '2.0', id: 1, method: 'eth_supportedEntryPoints', params: [] }, { timeout: 30_000 })
  } catch {
    throw new NotRunError('not run: Polygon bundler does not answer')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.error) {
    throw new NotRunError('not run: Polygon bundler does not answer')
  }
  if (!Array.isArray(body.result)) throw new NotRunError('not run: Polygon bundler does not answer')
  const wanted = ENTRY_POINT.toLowerCase()
  const listed = body.result.some(item => typeof item === 'string' && item.trim().toLowerCase() === wanted)
  if (!listed) throw new NotRunError('not run: Polygon bundler does not answer')
}

function sponsorshipRefusal (error) {
  const amounts = /^Insufficient Pimlico balance for sponsorship, please (?:refill|top up) - Balance required: (\d{1,12}(?:\.\d{1,18})?) USD, Balance available: (\d{1,12}(?:\.\d{1,18})?) USD$/
  const balance = error.code === -32603 && amounts.exec(error.message)
  if (!balance) return new NotRunError('not run: the paymaster refuses to sponsor this sale')
  return new NotRunError(`not run: the gas sponsorship balance is too low (required ${balance[1]} USD, available ${balance[2]} USD)`)
}

async function assertGasSponsorship (account, asset, amount, provider) {
  const unavailable = new NotRunError('not run: the paymaster did not answer')
  const paymasterUrl = polygonEndpoint('paymaster')
  let body
  try {
    const code = await provider.getCode(account)
    if (code !== '0x' && code.toLowerCase() !== POLYGON_DELEGATION) {
      throw new NotRunError('not run: Polygon account has a different delegation')
    }
    const entryPoint = new Contract(ENTRY_POINT, ENTRY_POINT_NONCE_ABI, provider)
    const nonce = await entryPoint.getNonce(account, 0)
    const prices = await postJsonRpc(state.bundlerUrl, {
      jsonrpc: '2.0', id: 1, method: 'pimlico_getUserOperationGasPrice', params: []
    }, { timeout: 30_000 })
    const fees = prices?.result?.fast
    if (prices?.jsonrpc !== '2.0' || prices.id !== 1 || prices.error || !fees ||
        ![fees.maxFeePerGas, fees.maxPriorityFeePerGas].every(value => typeof value === 'string' && /^0x[0-9a-f]{1,64}$/i.test(value)) ||
        BigInt(fees.maxFeePerGas) === 0n || BigInt(fees.maxPriorityFeePerGas) > BigInt(fees.maxFeePerGas)) throw unavailable

    // The deposit address is unknown. A zero-value self-transfer also works before the purchase pays out.
    const execute = new Interface(['function execute(address dest, uint256 value, bytes data)'])
    const token = new Interface(['function transfer(address to, uint256 amount)'])
    const callData = asset.token === null
      ? execute.encodeFunctionData('execute', [account, amount, '0x'])
      : execute.encodeFunctionData('execute', [asset.token, 0n, token.encodeFunctionData('transfer', [account, amount])])
    // Deliberately budget above the wallet's estimate so a marginal sponsorship balance fails before confirmation.
    const operation = {
      sender: account,
      nonce: toQuantity(nonce),
      callData,
      callGasLimit: toQuantity(300_000),
      verificationGasLimit: toQuantity(300_000),
      preVerificationGas: toQuantity(225_000),
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      signature: '0x'
    }
    body = await postJsonRpc(paymasterUrl, {
      jsonrpc: '2.0', id: 1, method: 'pm_getPaymasterData', params: [operation, ENTRY_POINT, toQuantity(PRODUCTION_CHAIN_ID), {}]
    }, { timeout: 30_000 })
  } catch (error) {
    if (error instanceof NotRunError) throw error
    throw unavailable
  }
  if (body?.jsonrpc !== '2.0' || body.id !== 1 || Array.isArray(body)) throw unavailable
  if (body.error) {
    if ('result' in body || !Number.isInteger(body.error.code) || typeof body.error.message !== 'string') throw unavailable
    throw sponsorshipRefusal(body.error)
  }
  const data = body.result
  if (typeof data?.paymaster !== 'string' || !isAddress(data.paymaster) || getAddress(data.paymaster) === ZeroAddress ||
      typeof data.paymasterData !== 'string' || !/^0x(?:[\da-f]{2})+$/i.test(data.paymasterData)) throw unavailable
  for (const field of ['paymasterVerificationGasLimit', 'paymasterPostOpGasLimit']) {
    if (!Object.hasOwn(data, field)) continue
    const limit = data[field]
    if (typeof limit !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(limit) ||
        (field === 'paymasterVerificationGasLimit' && limit === '0x0')) throw unavailable
  }
}

async function readActiveIban (session) {
  let response
  try {
    response = await fetch(`${PRODUCTION_API}/v1/bankAccount`, {
      headers: { authorization: `Bearer ${session}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    })
  } catch {
    throw new NotRunError('not run: bank account list unreachable')
  }
  if (!response.ok) throw new NotRunError(`not run: bank account list returned HTTP ${response.status}`)
  let body
  try {
    body = await readDfxJson(response)
  } catch {
    throw new NotRunError('not run: bank account list was not JSON')
  }
  if (!Array.isArray(body)) throw new NotRunError('not run: bank account list was not an array')
  const active = body.filter(row => row && row.active === true)
  if (active.length !== 1) throw new NotRunError(`not run: expected one active bank account, found ${active.length}`)
  if (typeof active[0].iban !== 'string') throw new NotRunError('not run: active bank account has no IBAN')
  const iban = compact(active[0].iban).toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) throw new NotRunError('not run: active bank account has no usable IBAN')
  return iban
}

// The module maps several statuses to INTERNAL_SERVER_ERROR, and even an oversized
// body to NETWORK_ERROR. Classify the original HTTP read before that mapping.
async function moduleFetch (url, options) {
  const step = state.moduleRead
  if (!step) return fetch(url, options)
  const signIn = state.proofStarted && options.method === 'POST' && url === `${apiOrigin()}/v1/auth`
  if (options.method !== 'GET' && !signIn) {
    return fetch(url, { ...options, signal: AbortSignal.any([options.signal, step.signal]) })
  }
  try {
    const authorization = options.headers?.Authorization
    if (authorization && new URL(url).origin !== apiOrigin()) throw new CheckError(step.check, step.message)
    if (step.renewing && authorization) {
      // The detail client exposes its renewed session only on its next authenticated request.
      if (!/^Bearer \S+$/.test(authorization)) throw new CheckError(step.check, step.message)
      state.session = authorization.slice(7)
      rememberSecret(state.session)
      step.renewing = false
      state.backendReadRetries++
    }
    return await retryRead(async stop => {
      const timeout = AbortSignal.timeout(Math.max(1, Math.min(30_000, stop - Date.now())))
      const signal = AbortSignal.any([timeout, step.signal])
      const headers = authorization && state.sessionRenewed
        ? { ...options.headers, Authorization: `Bearer ${state.session}` }
        : options.headers
      const response = await fetch(url, { ...options, headers, signal })
      if (response.redirected || (response.url && new URL(response.url).origin !== new URL(url).origin)) {
        throw new CheckError(step.check, step.message)
      }
      const expiredToken = response.status === 401 && authorization && !state.sessionRenewed
      if (!response.ok && !expiredToken) {
        await response.body?.cancel().catch(() => {})
        throw httpFailure(response.status)
      }
      // The client must still see the original status, URL and bytes.
      try {
        await readDfxText(response.clone())
      } catch (error) {
        response.body?.cancel().catch(() => {})
        throw error
      }
      if (expiredToken) {
        // getTransactionDetail renews its private token and repeats this GET itself.
        state.sessionRenewed = true
        step.renewing = true
      }
      return response
    }, step)
  } catch (error) {
    step.failure ??= error
    throw error
  }
}

// The only repeatable POST exchanges a signed challenge for a session. It creates no order.
async function moduleRead (read, check, message, deadline = proofDeadline()) {
  if (!state.proofStarted) return read()
  const controller = new AbortController()
  const step = { check, message, start: state.backendReadRetries, deadline: Math.min(deadline, state.runDeadline), signal: controller.signal }
  state.moduleRead = step
  try {
    return await readBeforeDeadline(step.deadline, read)
  } catch (error) {
    send.noteError(error)
    if (step.failure instanceof CheckError) throw step.failure
    if (Date.now() >= step.deadline) throw new CheckError(check, `${message} after ${state.backendReadRetries - step.start} repeated reads`)
    throw new CheckError(check, message)
  } finally {
    // The module can read the asset and currency catalogs concurrently.
    controller.abort()
    state.moduleRead = null
  }
}

async function openSession (signIn, target, deadline) {
  state.openSession = signIn
  const { sellUrl, buyUrl } = await moduleRead(signIn, 'backend-auth', `${target} sign-in failed`, deadline)
  const url = sellUrl ?? buyUrl
  rememberSecret(url)
  let session
  try {
    session = new URL(url).searchParams.get('session')
  } catch {
    session = null
  }
  if (!session) throw new CheckError('backend-auth', `${target} sign-in returned no session`)
  rememberSecret(session)
  state.session = session
  return session
}

async function renewSession (deadline) {
  state.sessionRenewed = true
  await openSession(state.openSession, productionTarget() ? 'production' : 'sandbox', deadline)
}

function productionWdk (seed, rpc) {
  return new WDK(seed)
    .registerWallet('polygon', WalletManagerEvm, { provider: rpc })
    .registerProtocol('polygon', 'dfx', DfxProtocol, { environment: 'production', network: 'polygon', fetch: moduleFetch })
}

async function productionQuoteAndIban (seed, rpc, amountBase, asset) {
  const wdk = productionWdk(seed, rpc)
  state.wdk = wdk
  try {
    const account = await wdk.getAccount('polygon', 0)
    const fiat = account.getFiatProtocol('dfx')
    try {
      const quote = await fiat.quoteSell({ cryptoAsset: asset.symbol, fiatCurrency: 'EUR', cryptoAmount: amountBase })
      if (quote.cryptoAmount !== amountBase || typeof quote.fiatAmount !== 'bigint' || quote.fiatAmount <= 0n) {
        throw new NotRunError('not run: sell quote did not match the amount or had no positive payout')
      }
      // The wallet's POL sale screen opens the widget with the quoted EUR cents: a POL amount in wei
      // is not a safe integer for the worklet bridge. The wallet still sends the exact POL amount.
      if (asset.token === null) {
        if (quote.fiatAmount > BigInt(Number.MAX_SAFE_INTEGER)) throw new NotRunError('not run: sell quote payout is not a safe integer of cents')
        state.polWidgetCents = Number(quote.fiatAmount)
      }
    } catch (error) {
      if (error instanceof NotRunError) throw error
      throw new NotRunError(`not run: sell quote is not valid (${redact(error?.message ?? error)})`)
    }
    let sellUrl
    try {
      state.openSession = () => fiat.sell({ cryptoAsset: asset.symbol, fiatCurrency: 'EUR', cryptoAmount: amountBase })
      sellUrl = (await state.openSession()).sellUrl
    } catch {
      throw new NotRunError('not run: production sign-in failed')
    }
    rememberSecret(sellUrl)
    let session
    try {
      session = new URL(sellUrl).searchParams.get('session')
    } catch {
      session = null
    }
    if (!session) throw new NotRunError('not run: production sign-in returned no session')
    rememberSecret(session)
    state.session = session
    state.fiat = fiat
    return await readActiveIban(session)
  } catch (error) {
    if (error instanceof NotRunError) throw error
    throw new NotRunError('not run: production sale preflight failed')
  }
}

// quoteBuy's cryptoAmount is the estimated USDT in base units. A valid quote does not
// report the provider minimum; AmountTooLow puts that limit on the thrown error.
function assetDecimal (base, decimals) {
  const scale = 10n ** BigInt(decimals)
  const whole = base / scale
  const frac = (base % scale).toString().padStart(decimals, '0').replace(/0+$/, '')
  return frac === '' ? whole.toString() : `${whole}.${frac}`
}

function purchaseQuoteRecord (quote, asset) {
  return {
    estimatedCrypto: assetDecimal(quote.cryptoAmount, asset.decimals),
    estimatedCryptoBase: quote.cryptoAmount.toString(),
    fiatAmount: quote.fiatAmount.toString(),
    fee: quote.fee.toString(),
    rate: quote.rate
  }
}

function buyQuoteAccepts (quote, fiatAmount) {
  return Boolean(quote) &&
    typeof quote.cryptoAmount === 'bigint' && quote.cryptoAmount > 0n &&
    quote.fiatAmount === fiatAmount &&
    typeof quote.fee === 'bigint' && quote.fee >= 0n &&
    typeof quote.rate === 'string' && quote.rate !== ''
}

async function purchaseQuoteAndBaseline (seed, rpc, fiatCents, asset) {
  const wdk = productionWdk(seed, rpc)
  try {
    const account = await wdk.getAccount('polygon', 0)
    const fiat = account.getFiatProtocol('dfx')
    const fiatAmount = BigInt(fiatCents)
    let buyUrl
    try {
      ;({ buyUrl } = await fiat.buy({
        cryptoAsset: asset.symbol,
        fiatCurrency: 'EUR',
        fiatAmount,
        config: { network: 'polygon' }
      }))
    } catch {
      throw new NotRunError('not run: production sign-in failed')
    }
    rememberSecret(buyUrl)
    let session
    try {
      session = new URL(buyUrl).searchParams.get('session')
    } catch {
      session = null
    }
    if (!session) throw new NotRunError('not run: production sign-in returned no session')
    rememberSecret(session)
    const iban = await readActiveIban(session)
    let quote
    try {
      quote = await fiat.quoteBuy({
        cryptoAsset: asset.symbol,
        fiatCurrency: 'EUR',
        fiatAmount,
        config: { network: 'polygon' }
      })
    } catch (error) {
      if (error instanceof NotRunError) throw error
      throw new NotRunError(`not run: buy quote is not valid (${redact(error?.message ?? error)})`)
    }
    if (!buyQuoteAccepts(quote, fiatAmount)) throw new NotRunError('not run: buy quote is not valid')
    const rows = await readTransactions(session, true)
    const buyBaseline = new Set()
    for (const row of rows) {
      if (row && row.type === 'Buy' && row.id != null) buyBaseline.add(String(row.id))
    }
    return { iban, quote: purchaseQuoteRecord(quote, asset), buyBaseline }
  } finally {
    await wdk.dispose?.()
  }
}

async function rehearsePreflight (options) {
  let porcelain
  let moduleHead
  try {
    porcelain = git(['status', '--porcelain'])
    moduleHead = git(['rev-parse', 'HEAD'])
  } catch {
    throw new NotRunError('not run: git failed')
  }
  assertTrackedInputs(moduleHead)
  if (porcelain !== '') throw new NotRunError('not run: the module working tree is not clean')
  const backendCommitStart = await readVersion(true)
  const provider = new JsonRpcProvider(options.rpc)
  state.provider = provider
  let network
  try {
    network = await provider.getNetwork()
  } catch {
    throw new NotRunError('not run: RPC unreachable')
  }
  if (network.chainId !== PRODUCTION_CHAIN_ID) throw new NotRunError(`not run: chain id is ${network.chainId}`)
  const seed = await readPrivateFile(options.seedFile)
  rememberSecret(seed)
  let account
  try {
    account = await deriveAccount(seed, options.rpc)
  } catch {
    throw new NotRunError('not run: account could not be derived')
  }
  if (options.buy) {
    // buy() returns a widget URL and does not create an order. The amount is only amount-in on that URL.
    try {
      await purchaseSession(seed, options.rpc, 1)
    } catch (error) {
      if (error instanceof CheckError) throw new NotRunError(`not run: ${error.message}`)
      throw error
    }
  } else {
    // sell() returns a widget URL and does not create an order. The amount is only amount-in on that URL.
    try {
      await saleSession(seed, options.rpc)
    } catch (error) {
      if (error instanceof CheckError) throw new NotRunError(`not run: ${error.message}`)
      throw error
    }
  }
  const iban = await readActiveIban(state.session)
  rememberIban(iban)
  state.saleIban = iban
  if (options.buy) return { seed, moduleHead, backendCommitStart, account, provider, activeIban: iban }
  const bundlerHost = readPolygonBundler()
  const archive = new JsonRpcProvider(ARCHIVE_RPC, 137, { staticNetwork: true })
  state.provider = archive
  try { provider.destroy() } catch { /* closing the chain-id provider is not a chain check */ }
  return {
    seed,
    moduleHead,
    backendCommitStart,
    account,
    provider: archive,
    usdt: new Contract(PRODUCTION_USDT, ERC20_ABI, archive),
    activeIban: iban,
    archive: true,
    bundlerHost
  }
}

async function preflight (options) {
  try {
    const browser = await chromium.launch({ headless: true })
    await browser.close()
  } catch {
    throw new NotRunError('not run: headless Chromium is unavailable')
  }
  if (options.rehearse) return rehearsePreflight(options)
  let porcelain
  let moduleHead
  try {
    porcelain = git(['status', '--porcelain'])
    moduleHead = git(['rev-parse', 'HEAD'])
  } catch {
    throw new NotRunError('not run: git failed')
  }
  assertTrackedInputs(moduleHead)
  if (porcelain !== '') throw new NotRunError('not run: the module working tree is not clean')
  assertModuleCopy()
  const build = readBuild()
  const recordedTarget = build.target === undefined ? 'sandbox-sepolia' : build.target
  if (recordedTarget !== options.target) throw new NotRunError(`not run: out/build.json target is not ${options.target}`)
  if (build.moduleHead !== moduleHead) throw new NotRunError('not run: out/build.json moduleHead is not HEAD')
  let patchSha
  try {
    patchSha = sha256File(patchPath)
  } catch {
    throw new NotRunError('not run: starter.patch cannot be read')
  }
  if (patchSha !== build.patchSha256) throw new NotRunError('not run: starter.patch does not match out/build.json')
  const bundleSha = installedBundleSha(options.udid)
  if (bundleSha !== build.mainJsbundleSha256) throw new NotRunError('not run: installed main.jsbundle does not match out/build.json')
  let maestroVersion
  try {
    const version = captureSync('maestro', ['--version'])
    if (version.code !== 0) throw new Error()
    maestroVersion = version.stdout.trim().split('\n')[0]
  } catch {
    throw new NotRunError('not run: maestro is not callable')
  }
  if (!maestroVersion) throw new NotRunError('not run: maestro did not report a version')
  if (!/^2\.10\.\d+$/.test(maestroVersion)) throw new NotRunError(`not run: maestro 2.10 is required, found ${maestroVersion}`)
  try {
    const simctl = captureSync('xcrun', ['--find', 'simctl'])
    if (simctl.code !== 0 || simctl.stdout.trim() === '') throw new Error()
  } catch {
    throw new NotRunError('not run: xcrun is not callable')
  }
  const simulatorRuntime = bootedRuntime(options.udid)
  assertNoForeignMaestro(false)
  const backendCommitStart = await readVersion(true)
  const provider = new JsonRpcProvider(options.rpc)
  state.provider = provider
  let network
  try {
    network = await provider.getNetwork()
  } catch {
    throw new NotRunError('not run: RPC unreachable')
  }
  const expectedChain = productionTarget(options) ? PRODUCTION_CHAIN_ID : CHAIN_ID
  if (network.chainId !== expectedChain) throw new NotRunError(`not run: chain id is ${network.chainId}`)
  const seed = await readPrivateFile(options.seedFile)
  rememberSecret(seed)
  let account
  try {
    account = await deriveAccount(seed, options.rpc)
  } catch {
    throw new NotRunError('not run: account could not be derived')
  }
  if (!productionTarget(options)) {
    // The Sepolia target signs in to the sandbox later with this one address, for a sale and for --reject.
    let allowed
    try {
      allowed = await readAllowedAddresses(options.addressesFile, 'sandbox')
    } catch (error) {
      throw new UsageError(error.message)
    }
    if (!isAllowedAddress(allowed, account)) throw new NotRunError('not run: wallet account is not listed for sandbox in --addresses-file')
  }
  state.accountLock = await acquireAccountLock({ chainId: network.chainId, account, script: 'run-sale.mjs' })
  const usdt = new Contract(productionTarget(options) ? PRODUCTION_USDT : USDT, ERC20_ABI, provider)
  let usdtBalance
  let ethBalance
  try {
    usdtBalance = BigInt(await usdt.balanceOf(account))
    ethBalance = BigInt(await provider.getBalance(account))
  } catch {
    throw new NotRunError('not run: balance could not be read')
  }
  const asset = lookupAsset(options.asset)
  if (productionTarget(options)) {
    const production = PRODUCTION_ASSETS[options.asset]
    // A purchase has no asset balance requirement. The sale and its rejection share the same gate.
    const held = production.token === null ? ethBalance : usdtBalance
    if (!options.buy && held < options.amountBase) throw new NotRunError(`not run: account has less ${production.symbol} than --amount`)
    const bundlerHost = readPolygonBundler()
    await assertPolygonBundlerAnswers()
    await assertGasSponsorship(account, production, options.buy ? 0n : options.amountBase, provider)
    if (options.buy) {
      const purchase = await purchaseQuoteAndBaseline(seed, options.rpc, options.fiatCents, production)
      rememberIban(purchase.iban)
      state.saleIban = purchase.iban
      return {
        seed, moduleHead, build, maestroVersion, simulatorRuntime, backendCommitStart, account, provider, usdt,
        polBalance: ethBalance, usdtBalance, activeIban: purchase.iban, quote: purchase.quote, buyBaseline: purchase.buyBaseline
      }
    }
    const activeIban = await productionQuoteAndIban(seed, options.rpc, options.amountBase, production)
    rememberIban(activeIban)
    state.saleIban = activeIban
    return {
      seed, moduleHead, build, maestroVersion, simulatorRuntime, backendCommitStart, account, provider, usdt,
      polBalance: ethBalance, activeIban, bundlerHost
    }
  }
  let assetResponse
  try {
    assetResponse = await fetch(`${API}/v1/asset?blockchains=Sepolia`, {
      redirect: 'error',
      signal: AbortSignal.timeout(20_000)
    })
  } catch {
    throw new NotRunError('not run: asset list unreachable')
  }
  if (!assetResponse.ok) throw new NotRunError('not run: asset list unreachable')
  let assetList
  try {
    assetList = await readDfxJson(assetResponse)
  } catch {
    throw new NotRunError('not run: asset list unreachable')
  }
  if (!Array.isArray(assetList)) throw new NotRunError('not run: asset list unreachable')
  const sellableRows = assetList.filter(row => row?.blockchain === 'Sepolia' && row?.name === asset.symbol)
  if (sellableRows.length !== 1) throw new NotRunError(`not run: DFX lists no single Sepolia ${asset.symbol}`)
  if (sellableRows[0].sellable !== true) throw new NotRunError(`not run: DFX does not sell Sepolia ${asset.symbol}`)
  if (asset.symbol === 'USDT') {
    if (usdtBalance < USDT_AMOUNT) throw new NotRunError('not run: account has less than 1 USDT')
    if (ethBalance < ETH_FEE) throw new NotRunError('not run: account has less than 0.0002 ETH')
  } else if (ethBalance < ETH_AMOUNT + ETH_FEE) {
    throw new NotRunError('not run: account has less than 0.0001 ETH plus 0.0002 ETH')
  }
  return { seed, moduleHead, build, maestroVersion, simulatorRuntime, backendCommitStart, account, provider, usdt }
}

function confirmationCount (stdout) {
  return stdout.split(/\r?\n/).filter(line => /send-confirm/.test(line) && /COMPLETED/.test(line) && /Tap on/i.test(line)).length
}

function failedStep (stdout) {
  const line = stripVTControlCharacters(stdout).split(/\r?\n/).find(line => /FAILED\s*$/.test(line))
  if (!line) return 'no failed step line in the Maestro output'
  return redact(line.trim()).replace(/\b[A-Z]{2}[\s\u00a0\u202f]?\d{2}(?:[\s\u00a0\u202f]?[A-Z0-9]){11,30}\b/gi, '[REDACTED]').slice(0, 200)
}

function saleFlowShots () {
  if (purchaseMode()) return BUY_FLOW_SHOTS
  if (productionTarget()) return ['send-review.png', 'send-success.png']
  return FLOW_SHOTS
}

// The production sale or rejection amount as run values: the --amount text, or the amount a sale
// rehearsal read from the chain, in every rendering the wallet and DFX screens use (amountRenderings).
function saleAmountValues () {
  if (purchaseMode() || !productionTarget()) return []
  const { decimals } = selectedAsset()
  const text = typeof state.options.amount === 'string'
    ? state.options.amount
    : typeof state.options.amountBase === 'bigint' ? assetDecimal(state.options.amountBase, decimals) : null
  return text === null ? [] : amountRenderings(text, decimals)
}

async function assertShotRedacted (file, source, deadline = state.runDeadline, verifiedHashBox) {
  const { account, hash, userOperationHash, depositAddress, payoutFrom, paymaster, externalTransactionId, asset, backend } = state.evidence
  const contract = asset === 'USDT' ? (productionTarget() ? PRODUCTION_USDT : USDT) : undefined
  const values = [account, hash, userOperationHash, depositAddress, payoutFrom, paymaster, externalTransactionId, asset, contract,
    backend?.uid, backend?.id, 'EUR', ...(productionTarget() ? ['Polygon', 'POL'] : ['Ethereum', 'Sepolia', 'ETH']), ...saleAmountValues()]
  const scan = (command, args) => {
    if (state.interrupted) throw new CheckError('interrupted', 'run interrupted during screenshot scanning')
    return runCapture(command, args, 'ignore', { deadline })
  }
  await assertEvidenceImage(file, source, values, scan, message => { throw new CheckError('screenshots', message) }, state.saleIban,
    undefined, [...state.privateReferences], verifiedHashBox)
}

function registerShot (file, path, verifiedHashBox) {
  if (state.shotSources.has(file)) throw new CheckError('screenshots', 'duplicate screenshot')
  state.shotSources.set(file, path)
  const item = { file, sha256: sha256File(path) }
  if (verifiedHashBox !== undefined) item.verifiedHashBox = verifiedHashBox
  state.screenshots.push(item)
}

function assertShotUnchanged (item) {
  if (sha256File(state.shotSources.get(item.file)) !== item.sha256) {
    throw new CheckError('screenshots', 'screenshot changed after capture')
  }
}

async function scanShot (item) {
  state.scannedShots.delete(item)
  try {
    await assertShotRedacted(item.file, state.shotSources.get(item.file), state.runDeadline, item.verifiedHashBox)
    assertShotUnchanged(item)
    state.scannedShots.set(item, state.privateReferences.size)
  } catch (error) {
    state.refusedShots.add(item)
    throw error
  }
}

function copyShot (item) {
  if (state.copiedShots.has(item)) return
  prepareScreenshots(state.options.screenshots)
  const dest = join(state.options.screenshots, item.file)
  const source = openSync(state.shotSources.get(item.file), constants.O_RDONLY | constants.O_NOFOLLOW)
  let bytes
  try {
    bytes = readFileSync(source)
  } finally {
    closeSync(source)
  }
  if (createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw new CheckError('screenshots', 'screenshot changed before copy')
  const fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    try {
      writeFileSync(fd, bytes)
    } finally {
      closeSync(fd)
    }
    if (sha256File(dest) !== item.sha256) throw new CheckError('screenshots', 'screenshot changed during the copy')
    state.copiedShots.add(item)
  } catch (error) {
    unlinkSync(dest)
    throw error
  }
}

function discardCopiedShots () {
  if (state.proofStarted) return
  for (const item of state.copiedShots) {
    try { unlinkSync(join(state.options.screenshots, item.file)) } catch (error) { cleanupWarning(error) }
  }
  state.copiedShots.clear()
}

async function keepFailedShots () {
  if (!state.proofStarted) return
  const allowed = new Set(saleFlowShots())
  if (isTransactionHash(state.evidence.hash)) allowed.add(explorerShotName(state.evidence.hash.toLowerCase()))
  for (const item of state.screenshots) {
    if (state.refusedShots.has(item) || state.copiedShots.has(item)) continue
    if (!allowed.has(item.file) && !item.verifiedHashBox) continue
    try {
      if (state.scannedShots.get(item) !== state.privateReferences.size) {
        if (state.interrupted) continue
        await scanShot(item)
      }
      copyShot(item)
    } catch (error) { cleanupWarning(error) }
  }
}

// Screenshots taken before the confirm tap are scanned as soon as they exist, with the same call and
// values as copyShots, so a refusal ends the run before anything is sent. copyShots scans them again.
async function assertPreSendShots (names) {
  for (const name of names) {
    const item = state.screenshots.find(shot => shot.file === name)
    if (!item) throw new CheckError('screenshots', `nothing sent: ${name} is missing`)
    try {
      await scanShot(item)
    } catch (error) {
      if (error instanceof CheckError && error.failedCheck === 'screenshots') throw new CheckError('screenshots', `nothing sent: ${error.message}`)
      throw error
    }
  }
}

async function copyShots () {
  for (const item of state.screenshots) await scanShot(item)
  if (state.interrupted) throw new CheckError('interrupted', 'run interrupted before screenshots were kept')
  try {
    for (const item of state.screenshots) copyShot(item)
  } catch {
    discardCopiedShots()
    throw new CheckError('screenshots', 'screenshot copy failed')
  }
}

function maestroSecretEnv (secrets) {
  const buy = purchaseMode()
  if (!buy && !secrets) return undefined
  const childEnv = { ...process.env }
  if (buy) {
    delete childEnv.IBAN_PATTERN
    delete childEnv.MAESTRO_IBAN_PATTERN
  }
  for (const [name, value] of Object.entries(secrets ?? {})) childEnv[`MAESTRO_${name}`] = value
  return childEnv
}

async function runFlow (file, env, secrets) {
  const outDir = mkdtempSync(join(tmpdir(), 'wallet-ui-out-'))
  state.flowOutputs.push(outDir)
  const debugDir = join(outDir, 'debug')
  const testOutputDir = join(outDir, 'test-output')
  const childEnv = maestroSecretEnv(secrets)
  const args = ['--udid', state.udid, 'test']
  for (const [key, value] of Object.entries(env)) args.push('-e', `${key}=${value}`)
  args.push('--debug-output', debugDir, '--test-output-dir', testOutputDir, file)
  try {
    mkdirSync(debugDir, { mode: 0o700 })
    mkdirSync(testOutputDir, { mode: 0o700 })
    const kind = basename(file)
    const result = await runCapture('maestro', args, 'ignore', {
      env: childEnv,
      outDir,
      timeout: FLOW_TIMEOUTS[kind],
      deadline: kind === 'cleanup.yaml' ? Infinity : state.runDeadline
    })
    if (result.code !== 0) state.failedStep = failedStep(result.stdout)
    const confirmations = confirmationCount(result.stdout)
    try {
      for (const entry of readdirSync(testOutputDir, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name)
        if (entry.isFile() && entry.name.endsWith('.png') && path.includes('takeScreenshot')) registerShot(entry.name, path)
      }
    } catch (error) {
      if (error instanceof CheckError) throw error
      send.noteError(error)
      const step = state.evidence.depositAddress && confirmations === 1 ? undefined : state.failedStep
      const suffix = purchaseMode() || state.evidence.depositAddress ? '' : '; nothing sent'
      throw new CheckError('screenshots', `screenshot could not be staged${suffix}`, step)
    }
    return { code: result.code, confirmations }
  } finally {
    rmSync(debugDir, { recursive: true, force: true })
  }
}

function clearWalletState () {
  if (state.cleanupPromise) return state.cleanupPromise
  if (!state.flow1Started || state.cleanupAttempted) return Promise.resolve()
  state.cleanupPromise = (async () => {
    state.cleanupAttempted = true
    state.evidence.walletStateCleared = false
    const previousStep = state.failedStep
    try {
      const result = await runFlow(join(flowDir, 'cleanup.yaml'), {})
      if (result.code !== 0) throw new Error('cleanup flow failed')
      state.evidence.walletStateCleared = true
    } catch (error) {
      send.noteError(error)
      throw new CheckError('cleanup', 'wallet state could not be cleared')
    } finally {
      state.failedStep = previousStep
    }
  })()
  return state.cleanupPromise
}

function clearClipboard () {
  if (state.clipboardPromise) return state.clipboardPromise
  state.clipboardPromise = (async () => {
    state.clipboardClearAttempted = true
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await runCapture('xcrun', ['simctl', 'pbcopy', state.udid], 'empty', { deadline: Infinity })
        if (result.code === 0) {
          state.clipboard = false
          state.evidence.clipboardCleared = true
          return
        }
      } catch (error) {
        send.noteError(error)
      }
    }
    state.evidence.clipboardCleared = false
    const payment = state.options?.buy ? 'do not make any payment. ' : ''
    throw new CheckError('clipboard', `${payment}the simulator clipboard may still hold the seed and must be cleared by hand`)
  })()
  return state.clipboardPromise
}

async function copySeed () {
  state.clipboard = true
  try {
    const result = await runCapture('xcrun', ['simctl', 'pbcopy', state.udid], state.seedBytes)
    if (result.code !== 0) throw new Error()
  } catch {
    throw new CheckError('clipboard', 'nothing sent')
  } finally {
    state.seedBytes.fill(0)
    state.seedBytes = null
  }
}

function oneLine (text) {
  if (text.endsWith('\n')) return text.slice(0, -1).replace(/\r$/, '')
  return text
}

function labelValues (node) {
  const sources = [node]
  if (node.attributes && typeof node.attributes === 'object') sources.push(node.attributes)
  const values = []
  for (const source of sources) {
    for (const key of ['accessibilityLabel', 'accessibilityText', 'label', 'text']) {
      if (typeof source[key] === 'string') values.push(source[key])
    }
  }
  return values
}

function identifierValues (node) {
  const sources = [node]
  if (node.attributes && typeof node.attributes === 'object') sources.push(node.attributes)
  const values = []
  for (const source of sources) {
    for (const key of ['id', 'identifier', 'resource-id', 'resourceId', 'accessibilityIdentifier']) {
      if (typeof source[key] === 'string') values.push(source[key])
    }
  }
  return values
}

function collectHashes (node, hashes) {
  for (const value of labelValues(node)) {
    const found = value.match(/0x[0-9a-fA-F]{64}\b/g) || []
    for (const hash of found) hashes.add(hash.toLowerCase())
  }
}

function walkHierarchy (node, hashes, matched) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walkHierarchy(item, hashes, matched)
    return
  }
  const identifiers = identifierValues(node)
  if (identifiers.includes('send-error')) {
    const codes = ['PAYMASTER_ERROR', 'BUNDLER_ERROR', 'USER_OPERATION_ERROR']
    const code = labelValues(node).find(value => codes.includes(value))
    throw new CheckError('wallet-send', code ? `the wallet reported a send error (${code})` : 'the wallet reported a send error')
  }
  const matchedHere = matched || identifiers.includes('send-success-hash')
  if (matchedHere) collectHashes(node, hashes)
  const children = Array.isArray(node.children) ? node.children : Array.isArray(node.elements) ? node.elements : []
  for (const child of children) walkHierarchy(child, hashes, matchedHere)
}

async function readSuccessHash () {
  const result = await runCapture('maestro', ['--udid', state.udid, 'hierarchy'], 'ignore')
  if (result.code !== 0) throw new CheckError('hash', 'hierarchy failed')
  const start = result.stdout.indexOf('{')
  const arrayStart = result.stdout.indexOf('[')
  const openAt = start === -1 ? arrayStart : arrayStart === -1 ? start : Math.min(start, arrayStart)
  const endBrace = result.stdout.lastIndexOf('}')
  const endBracket = result.stdout.lastIndexOf(']')
  const closeAt = Math.max(endBrace, endBracket)
  if (openAt < 0 || closeAt < openAt) throw new CheckError('hash', 'hierarchy was not JSON')
  let tree
  try {
    tree = JSON.parse(result.stdout.slice(openAt, closeAt + 1))
  } catch (error) {
    send.noteError(error)
    throw new CheckError('hash', 'hierarchy was not JSON')
  }
  const hashes = new Set()
  walkHierarchy(tree, hashes, false)
  for (const hash of hashes) send.noteHash(hash)
  if (hashes.size !== 1) throw new CheckError('hash', `found ${hashes.size} hashes`)
  return [...hashes][0]
}

async function rpcResult (url, method, hash, deadline, maxTimeout) {
  const endpoint = new URL(url)
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  if (endpoint.username || endpoint.password) {
    const user = decodeURIComponent(endpoint.username)
    const password = decodeURIComponent(endpoint.password)
    headers.authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`
    endpoint.username = ''
    endpoint.password = ''
  }
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new ReadDeadlineError('receipt deadline reached')
  // The deadline covers the body, which is read as a stream of at most 8 MiB.
  const body = await postJsonRpc(endpoint.toString(), { jsonrpc: '2.0', id: 1, method, params: [hash] },
    { timeout: Math.min(remaining, maxTimeout), headers })
  if (Date.now() >= deadline) throw new ReadDeadlineError('receipt deadline reached')
  if (!body || body.jsonrpc !== '2.0' || body.id !== 1 || Array.isArray(body)) throw new Error('Invalid RPC reply')
  if (Object.hasOwn(body, 'error') && !Object.hasOwn(body, 'result') &&
      Number.isInteger(body.error?.code) && typeof body.error.message === 'string') {
    throw new Error('RPC returned no receipt result', { cause: body.error })
  }
  if (Object.hasOwn(body, 'error') || !Object.hasOwn(body, 'result')) throw new Error('Invalid RPC result')
  return body.result
}

async function readReceipt (hash) {
  const rpc = state.options.rehearse && !state.options.buy ? ARCHIVE_RPC : state.options.rpc
  const raw = await retryRead(deadline => rpcResult(rpc, 'eth_getTransactionReceipt', hash, deadline, 30_000), {
    rpc: true, check: 'receipt', message: 'receipt read failed', pending: 'no receipt'
  })
  if (typeof raw?.transactionHash !== 'string' || raw.transactionHash.toLowerCase() !== hash.toLowerCase()) {
    throw new CheckError('receipt', 'transaction hash does not match')
  }
  if (!Array.isArray(raw.logs) || raw.logs.some(log => log?.removed === true)) {
    throw new CheckError('receipt', 'receipt has missing or removed logs')
  }
  return raw
}

async function readUserOperationReceipt (hash) {
  return retryRead(deadline => rpcResult(state.bundlerUrl, 'eth_getUserOperationReceipt', hash, deadline, 20_000), {
    rpc: true, check: 'userop-receipt', message: 'user operation receipt read failed', pending: 'no user operation receipt'
  })
}

function addressFromTopic (topic, failedCheck) {
  if (typeof topic !== 'string' || topic.length < 40) throw new CheckError(failedCheck, 'Transfer topic is not an address')
  return getAddress(`0x${topic.slice(-40)}`)
}

async function bindEoaReceipt (raw, prelude, hash, nonceBefore) {
  let from
  try {
    from = getAddress(raw.from)
  } catch (error) {
    send.noteError(error)
    throw new CheckError('receipt-from', 'from is not an address')
  }
  if (from !== prelude.account) throw new CheckError('receipt-from', 'from is not the account')
  const tx = await readTransaction(hash)
  if (quantity(tx.nonce, 'receipt-nonce') !== nonceBefore) {
    throw new CheckError('receipt-nonce', 'nonce does not match the pending nonce before confirmation')
  }
  const status = quantity(raw.status, 'receipt-status')
  send.finish(status)
  if (status !== 1n) throw new CheckError('receipt-status', `status is ${status}`)
  return tx
}

async function checkChain (prelude, hash, depositAddress, nonceBefore) {
  const raw = await readReceipt(hash)
  await bindEoaReceipt(raw, prelude, hash, nonceBefore)
  let to
  try {
    to = raw.to ? getAddress(raw.to) : null
  } catch {
    to = null
  }
  if (to !== USDT) throw new CheckError('receipt-to', 'to is not the token')
  const logs = Array.isArray(raw.logs)
    ? raw.logs.filter(log => {
      try {
        return getAddress(log.address) === USDT && String(log.topics?.[0] ?? '').toLowerCase() === TRANSFER_TOPIC
      } catch {
        return false
      }
    })
    : []
  if (logs.length !== 1) throw new CheckError('transfer', `found ${logs.length} USDT Transfer logs`)
  const transfer = logs[0]
  const transferFrom = addressFromTopic(transfer.topics?.[1], 'transfer')
  const transferTo = addressFromTopic(transfer.topics?.[2], 'transfer')
  const transferValue = quantity(transfer.data, 'transfer')
  if (transferFrom !== prelude.account || transferTo !== depositAddress || transferValue !== USDT_AMOUNT) {
    throw new CheckError('transfer', 'USDT Transfer is not 1 USDT from the account to the deposit address')
  }
  const block = Number(quantity(raw.blockNumber, 'receipt'))
  if (!Number.isSafeInteger(block) || block < 1) throw new CheckError('receipt', 'block number is not usable')
  const gasUsed = quantity(raw.gasUsed, 'balance-account-eth')
  if (typeof raw.effectiveGasPrice !== 'string' && typeof raw.effectiveGasPrice !== 'number') {
    throw new CheckError('balance-account-eth', 'receipt has no effectiveGasPrice')
  }
  const fee = gasUsed * quantity(raw.effectiveGasPrice, 'balance-account-eth')
  const accountUsdtBefore = await tokenBalanceAt(prelude, prelude.account, block - 1, 'balance-account-usdt')
  const accountUsdtAfter = await tokenBalanceAt(prelude, prelude.account, block, 'balance-account-usdt')
  if (accountUsdtBefore - accountUsdtAfter !== USDT_AMOUNT) {
    throw new CheckError('balance-account-usdt', 'account USDT balance did not fall by 1000000')
  }
  const depositUsdtBefore = await tokenBalanceAt(prelude, depositAddress, block - 1, 'balance-deposit-usdt')
  const depositUsdtAfter = await tokenBalanceAt(prelude, depositAddress, block, 'balance-deposit-usdt')
  if (depositUsdtAfter - depositUsdtBefore !== USDT_AMOUNT) {
    throw new CheckError('balance-deposit-usdt', 'deposit USDT balance did not rise by 1000000')
  }
  const accountEthBefore = await etherBalanceAt(prelude, prelude.account, block - 1, 'balance-account-eth')
  const accountEthAfter = await etherBalanceAt(prelude, prelude.account, block, 'balance-account-eth')
  if (accountEthBefore - accountEthAfter !== fee) {
    throw new CheckError('balance-account-eth', 'account ETH balance did not fall by the effective fee')
  }
  state.evidence.block = block
  state.evidence.gasUsed = gasUsed.toString()
  state.evidence.fee = fee.toString()
  state.evidence.balances = [
    { address: prelude.account, asset: 'USDT', before: accountUsdtBefore.toString(), after: accountUsdtAfter.toString() },
    { address: prelude.account, asset: 'ETH', before: accountEthBefore.toString(), after: accountEthAfter.toString() },
    { address: depositAddress, asset: 'USDT', before: depositUsdtBefore.toString(), after: depositUsdtAfter.toString() }
  ]
}

function userOperationLogs (raw, userOpHash, eventTopic) {
  const logs = Array.isArray(raw.logs) ? raw.logs : []
  const boundaries = logs.filter(log => {
    try {
      const topic = log.topics?.[0]?.toLowerCase()
      return getAddress(log.address) === ENTRY_POINT && (topic === eventTopic || topic === BEFORE_EXECUTION_TOPIC)
    } catch {
      return false
    }
  })
  const matches = boundaries.filter(log => log.topics[0].toLowerCase() === eventTopic &&
    log.topics[1]?.toLowerCase() === userOpHash.toLowerCase())
  if (matches.length !== 1) throw new CheckError('userop-event', `found ${matches.length} UserOperationEvent logs`)
  const eventLog = matches[0]
  const end = quantity(eventLog.logIndex, 'userop-event')
  const start = operationStart(boundaries, eventLog, BEFORE_EXECUTION_TOPIC,
    log => quantity(log.logIndex, 'userop-event'), message => { throw new CheckError('userop-event', message) })
  return { eventLog, logs: logs.filter(log => {
    const index = quantity(log?.logIndex, 'transfer')
    return index > start && index < end
  }) }
}

async function checkSponsoredChain (prelude, userOpHash, depositAddress) {
  const amount = state.options.amountBase
  const userOp = await readUserOperationReceipt(userOpHash)
  const txHashRaw = userOp.receipt && userOp.receipt.transactionHash
  if (typeof txHashRaw !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHashRaw)) {
    throw new CheckError('userop-receipt', 'user operation receipt has no transaction hash')
  }
  const txHash = txHashRaw.toLowerCase()
  send.noteHash(txHash)
  state.evidence.hash = txHash
  const raw = await readReceipt(txHash)
  const status = quantity(raw.status, 'receipt-status')
  if (status !== 1n) throw new CheckError('receipt-status', `status is ${status}`)
  const iface = new Interface([USER_OP_EVENT_ABI])
  const event = iface.getEvent('UserOperationEvent')
  if (!event) throw new CheckError('userop-event', 'UserOperationEvent is not in the interface')
  const { eventLog, logs } = userOperationLogs(raw, userOpHash, event.topicHash.toLowerCase())
  let decoded
  try {
    decoded = iface.parseLog({ topics: eventLog.topics, data: eventLog.data })
  } catch (error) {
    send.noteError(error)
    throw new CheckError('userop-event', 'UserOperationEvent did not decode')
  }
  if (!decoded) throw new CheckError('userop-event', 'UserOperationEvent did not decode')
  if (getAddress(decoded.args.sender) !== prelude.account) {
    throw new CheckError('userop-sender', 'sender is not the account')
  }
  const eventSuccess = decoded.args.success
  send.finish(status)
  let sender
  try {
    sender = getAddress(userOp.sender)
  } catch (error) {
    send.noteError(error)
    throw new CheckError('userop-sender', 'sender is not an address')
  }
  if (sender !== prelude.account) throw new CheckError('userop-sender', 'sender is not the account')
  if (userOp.success !== true) throw new CheckError('userop-success', 'user operation success is not true')
  if (eventSuccess !== true) throw new CheckError('userop-event', 'UserOperationEvent success is not true')
  let paymaster
  try {
    paymaster = getAddress(decoded.args.paymaster)
  } catch {
    throw new CheckError('userop-event', 'paymaster is not an address')
  }
  if (paymaster === getAddress('0x0000000000000000000000000000000000000000')) {
    throw new CheckError('userop-event', 'paymaster is zero')
  }
  if (paymaster === prelude.account) {
    throw new CheckError('userop-event', 'paymaster is the sender or the account')
  }
  const actualGasCost = decoded.args.actualGasCost
  const actualGasUsed = decoded.args.actualGasUsed
  if (typeof actualGasCost !== 'bigint' || typeof actualGasUsed !== 'bigint') {
    throw new CheckError('userop-event', 'gas figures are not quantities')
  }
  assertOperationMovements(logs, prelude.account, depositAddress, amount, selectedAsset().symbol)
  const block = Number(quantity(raw.blockNumber, 'receipt'))
  if (!Number.isSafeInteger(block) || block < 1) throw new CheckError('receipt', 'block number is not usable')
  let paymasterCode
  try {
    // prelude.provider is the archive provider in a rehearsal, and the sale RPC otherwise.
    paymasterCode = await readAtBlock(block, () => prelude.provider.getCode(paymaster, block), 'userop-event', 'paymaster code read failed')
  } catch (error) {
    send.noteError(error)
    if (error instanceof CheckError) throw error
    throw new CheckError('userop-event', 'paymaster code read failed')
  }
  if (typeof paymasterCode !== 'string') throw new CheckError('userop-event', 'paymaster code read failed')
  if (paymasterCode === '0x') throw new CheckError('userop-event', 'paymaster has no code')
  const pol = selectedAsset().token === null
  const accountUsdtBefore = await tokenBalanceAt(prelude, prelude.account, block - 1, 'balance-account-usdt')
  const accountUsdtAfter = await tokenBalanceAt(prelude, prelude.account, block, 'balance-account-usdt')
  const accountPolBefore = await etherBalanceAt(prelude, prelude.account, block - 1, 'balance-account-pol')
  const accountPolAfter = await etherBalanceAt(prelude, prelude.account, block, 'balance-account-pol')
  // The paymaster pays the gas: the sold asset falls by exactly the amount, the other asset does not move.
  if (accountUsdtBefore - accountUsdtAfter !== (pol ? 0n : amount)) {
    throw new CheckError('balance-account-usdt', pol ? 'account USDT balance changed' : 'account USDT balance did not fall by the sale amount')
  }
  if (accountPolBefore - accountPolAfter !== (pol ? amount : 0n)) {
    throw new CheckError('balance-account-pol', pol ? 'account POL balance did not fall by exactly the sale amount; the wallet paid gas or something else moved it' : 'account POL balance changed')
  }
  const depositRead = pol ? etherBalanceAt : tokenBalanceAt
  const depositCheck = pol ? 'balance-deposit-pol' : 'balance-deposit-usdt'
  const depositBefore = await depositRead(prelude, depositAddress, block - 1, depositCheck)
  const depositAfter = await depositRead(prelude, depositAddress, block, depositCheck)
  if (depositAfter - depositBefore !== amount) {
    throw new CheckError(depositCheck, `deposit ${pol ? 'POL' : 'USDT'} balance did not rise by exactly the sale amount between block-1 and the receipt block; something else moved it in that block or the transfer is missing`)
  }
  state.evidence.block = block
  state.evidence.paymaster = paymaster
  state.evidence.actualGasCost = actualGasCost.toString()
  state.evidence.actualGasUsed = actualGasUsed.toString()
  state.evidence.feePaidBy = 'paymaster'
  state.evidence.balances = [
    { address: prelude.account, asset: 'USDT', before: accountUsdtBefore.toString(), after: accountUsdtAfter.toString() },
    { address: prelude.account, asset: 'POL', before: accountPolBefore.toString(), after: accountPolAfter.toString() },
    { address: depositAddress, asset: pol ? 'POL' : 'USDT', before: depositBefore.toString(), after: depositAfter.toString() }
  ]
}

function logAddress (log) {
  try {
    return getAddress(log.address)
  } catch {
    return null
  }
}

// Every movement of the account's USDT and POL inside the user operation's log range: exactly the one
// expected outgoing transfer of the sold asset to the deposit address, and nothing else from or to the
// account. A USDT movement is an ERC-20 Transfer log of the USDT contract; a POL movement is Polygon's
// LogTransfer system log (see POL_SYSTEM_ADDRESS).
function assertOperationMovements (logs, account, depositAddress, amount, symbol) {
  const movements = []
  for (const log of logs) {
    const address = logAddress(log)
    const topic0 = String(log?.topics?.[0] ?? '').toLowerCase()
    if (address === PRODUCTION_USDT && topic0 === TRANSFER_TOPIC) {
      movements.push({ asset: 'USDT', from: addressFromTopic(log.topics?.[1], 'transfer'), to: addressFromTopic(log.topics?.[2], 'transfer'), value: quantity(log.data, 'transfer') })
    } else if (address === POL_SYSTEM_ADDRESS && topic0 === LOG_TRANSFER_TOPIC) {
      if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{64,}$/.test(log.data)) throw new CheckError('transfer', 'LogTransfer data is not an amount')
      movements.push({ asset: 'POL', from: addressFromTopic(log.topics?.[2], 'transfer'), to: addressFromTopic(log.topics?.[3], 'transfer'), value: BigInt(log.data.slice(0, 66)) })
    }
  }
  // A zero-value log moves no balance and is not counted.
  const touching = movements.filter(item => item.value !== 0n && (item.from === account || item.to === account))
  const expected = touching.filter(item => item.asset === symbol && item.from === account && item.to === depositAddress && item.value === amount)
  if (expected.length !== 1 || touching.length !== 1) {
    throw new CheckError('transfer', `found ${touching.length} USDT or POL movements of the account in the user operation, ${expected.length} of them the expected ${symbol} transfer to the deposit address`)
  }
}

async function readTransaction (hash) {
  const tx = await retryRead(deadline => rpcResult(state.options.rpc, 'eth_getTransactionByHash', hash, deadline, 30_000), {
    rpc: true, check: 'transfer-value', message: 'transaction read failed', pending: 'transaction missing'
  })
  if (!isTransactionHash(tx?.hash) || tx.hash.toLowerCase() !== hash.toLowerCase()) {
    throw new CheckError('transfer-value', 'transaction hash does not match')
  }
  return tx
}

async function etherBalanceAt (prelude, address, blockNumber, failedCheck) {
  try {
    const read = () => prelude.provider.getBalance(address, blockNumber)
    // The archive RPC is the only reader that still serves a block from a finished sale.
    if (prelude.archive) return readArchiveQuantity(read, failedCheck)
    const value = await readAtBlock(blockNumber, read, failedCheck)
    return BigInt(value)
  } catch (error) {
    send.noteError(error)
    if (error instanceof CheckError) throw error
    throw new CheckError(failedCheck, 'balance read failed')
  }
}

async function tokenBalanceAt (prelude, address, blockNumber, failedCheck) {
  try {
    const read = () => prelude.usdt.balanceOf(address, { blockTag: blockNumber })
    if (prelude.archive) return readArchiveQuantity(read, failedCheck)
    const value = await readAtBlock(blockNumber, read, failedCheck)
    return BigInt(value)
  } catch (error) {
    send.noteError(error)
    if (error instanceof CheckError) throw error
    throw new CheckError(failedCheck, 'balance read failed')
  }
}

async function checkEthChain (prelude, hash, depositAddress, nonceBefore) {
  const raw = await readReceipt(hash)
  const tx = await bindEoaReceipt(raw, prelude, hash, nonceBefore)
  let to
  try {
    to = raw.to ? getAddress(raw.to) : null
  } catch {
    to = null
  }
  if (to !== depositAddress) throw new CheckError('receipt-to', 'to is not the deposit address')
  const value = quantity(tx.value, 'transfer-value')
  if (value !== ETH_AMOUNT) throw new CheckError('transfer-value', 'value is not 100000000000000')
  // EIP-7708 writes one Transfer log from the system address for a native ETH
  // transfer. Measured on Sepolia: the log address is the system address,
  // topics[0] is the Transfer topic, and data is the value in wei. The
  // deposit address in that receipt had no code.
  const logs = Array.isArray(raw.logs) ? raw.logs : null
  if (!logs || logs.length !== 1) {
    throw new CheckError('receipt-logs', `found ${logs ? logs.length : 'no'} logs`)
  }
  let logAddress = null
  try {
    logAddress = getAddress(logs[0].address)
  } catch {
    logAddress = null
  }
  const topic0 = String(logs[0].topics?.[0] ?? '').toLowerCase()
  if (logAddress !== NATIVE_TRANSFER_ADDRESS || topic0 !== TRANSFER_TOPIC) {
    throw new CheckError('receipt-logs', 'log is not the native transfer')
  }
  const transferFrom = addressFromTopic(logs[0].topics?.[1], 'transfer')
  const transferTo = addressFromTopic(logs[0].topics?.[2], 'transfer')
  const transferValue = quantity(logs[0].data, 'transfer')
  if (transferFrom !== prelude.account || transferTo !== depositAddress || transferValue !== ETH_AMOUNT) {
    throw new CheckError('transfer', 'native Transfer is not 100000000000000 wei from the account to the deposit address')
  }
  const block = Number(quantity(raw.blockNumber, 'receipt'))
  if (!Number.isSafeInteger(block) || block < 1) throw new CheckError('receipt', 'block number is not usable')
  const gasUsed = quantity(raw.gasUsed, 'balance-account-eth')
  if (typeof raw.effectiveGasPrice !== 'string' && typeof raw.effectiveGasPrice !== 'number') {
    throw new CheckError('balance-account-eth', 'receipt has no effectiveGasPrice')
  }
  const fee = gasUsed * quantity(raw.effectiveGasPrice, 'balance-account-eth')
  const accountEthBefore = await etherBalanceAt(prelude, prelude.account, block - 1, 'balance-account-eth')
  const accountEthAfter = await etherBalanceAt(prelude, prelude.account, block, 'balance-account-eth')
  if (accountEthBefore - accountEthAfter !== ETH_AMOUNT + fee) {
    throw new CheckError('balance-account-eth', 'account ETH balance did not fall by the amount plus the effective fee')
  }
  const depositEthBefore = await etherBalanceAt(prelude, depositAddress, block - 1, 'balance-deposit-eth')
  const depositEthAfter = await etherBalanceAt(prelude, depositAddress, block, 'balance-deposit-eth')
  if (depositEthAfter - depositEthBefore !== ETH_AMOUNT) {
    throw new CheckError('balance-deposit-eth', 'deposit ETH balance did not rise by 100000000000000')
  }
  const accountUsdtBefore = await tokenBalanceAt(prelude, prelude.account, block - 1, 'balance-account-usdt')
  const accountUsdtAfter = await tokenBalanceAt(prelude, prelude.account, block, 'balance-account-usdt')
  if (accountUsdtBefore !== accountUsdtAfter) {
    throw new CheckError('balance-account-usdt', 'account USDT balance changed')
  }
  const depositUsdtBefore = await tokenBalanceAt(prelude, depositAddress, block - 1, 'balance-deposit-usdt')
  const depositUsdtAfter = await tokenBalanceAt(prelude, depositAddress, block, 'balance-deposit-usdt')
  if (depositUsdtBefore !== depositUsdtAfter) {
    throw new CheckError('balance-deposit-usdt', 'deposit USDT balance changed')
  }
  state.evidence.block = block
  state.evidence.gasUsed = gasUsed.toString()
  state.evidence.fee = fee.toString()
  state.evidence.balances = [
    { address: prelude.account, asset: 'ETH', before: accountEthBefore.toString(), after: accountEthAfter.toString() },
    { address: depositAddress, asset: 'ETH', before: depositEthBefore.toString(), after: depositEthAfter.toString() },
    { address: prelude.account, asset: 'USDT', before: accountUsdtBefore.toString(), after: accountUsdtAfter.toString() },
    { address: depositAddress, asset: 'USDT', before: depositUsdtBefore.toString(), after: depositUsdtAfter.toString() }
  ]
}

function plain (value, failedCheck) {
  if (typeof value === 'string' || typeof value === 'number') return value
  throw new CheckError(failedCheck, 'backend field is not a plain value')
}

function assertBookedPayout (row) {
  const amount = amountInUnits(row.outputAmount, 2)
  if (amount === null || amount <= 0n) throw new CheckError('backend-payout', 'outputAmount is not a positive EUR amount with at most two decimal places')
  if (row.outputAsset !== 'EUR') throw new CheckError('backend-payout', 'outputAsset is not EUR')
}

function assertSaleShape (row) {
  const asset = selectedAsset()
  if (!row || typeof row !== 'object') throw new CheckError('backend-shape', 'record is not an object')
  if (row.type !== 'Sell') throw new CheckError('backend-shape', 'type is not Sell')
  if (row.inputAsset !== asset.symbol) throw new CheckError('backend-shape', `asset is not ${asset.symbol}`)
  const chainName = productionTarget() ? 'Polygon' : 'Sepolia'
  if (row.inputBlockchain !== chainName) throw new CheckError('backend-shape', `blockchain is not ${chainName}`)
  const expected = productionTarget() ? roundedSaleBase(state.options.amountBase, asset.decimals) : asset.baseUnits
  if (amountInUnits(row.inputAmount, asset.decimals) !== expected) {
    throw new CheckError('backend-shape', 'inputAmount is not the sale amount')
  }
  plain(row.id, 'backend-shape')
  plain(row.uid, 'backend-shape')
  plain(row.state, 'backend-shape')
  if (row.reason != null) plain(row.reason, 'backend-shape')
  if (row.outputAmount != null) plain(row.outputAmount, 'backend-shape')
  if (row.outputAsset != null) plain(row.outputAsset, 'backend-shape')
  if (row.outputDate != null && (typeof row.outputDate !== 'string' || !Number.isFinite(Date.parse(row.outputDate)))) {
    throw new CheckError('backend-shape', 'outputDate is not a date')
  }
}

function backendView (row) {
  return {
    id: plain(row.id, 'backend-shape'),
    uid: plain(row.uid, 'backend-shape'),
    inputTxId: row.inputTxId,
    state: plain(row.state, 'backend-shape'),
    reason: row.reason == null ? null : plain(row.reason, 'backend-shape'),
    inputAmount: row.inputAmount,
    outputAmount: row.outputAmount == null ? null : plain(row.outputAmount, 'backend-shape'),
    outputAsset: row.outputAsset == null ? null : plain(row.outputAsset, 'backend-shape'),
    outputDate: row.outputDate == null ? null : row.outputDate,
    detection: 'self'
  }
}

// Production books a sale to Completed (measured 2026-12-16: sale 355414 reached Completed seven
// minutes after its transaction). Sepolia stops at PayoutInProgress.
function bookedStates () {
  return productionTarget() ? ['Completed'] : ['PayoutInProgress', 'Completed']
}

async function sessionFor (seed, rpc) {
  const production = productionTarget()
  const key = production ? 'polygon' : 'sepolia'
  const wdk = new WDK(seed)
    .registerWallet(key, WalletManagerEvm, { provider: rpc })
    .registerProtocol(key, 'dfx', DfxProtocol, {
      environment: production ? 'production' : 'sandbox',
      network: production ? 'polygon' : 'sepolia',
      fetch: moduleFetch
    })
  state.wdk = wdk
  const target = production ? 'production' : 'sandbox'
  try {
    const account = await wdk.getAccount(key, 0)
    const fiat = account.getFiatProtocol('dfx')
    state.fiat = fiat
    const asset = selectedAsset()
    const cryptoAmount = production ? state.options.amountBase : asset.baseUnits
    return await openSession(() => fiat.sell({ cryptoAsset: asset.symbol, fiatCurrency: 'EUR', cryptoAmount }), target)
  } catch (error) {
    if (error instanceof CheckError) throw error
    throw new CheckError('backend-auth', `${target} sign-in failed`)
  }
}

async function bindDepositAddress (session, iban, clipboardAddress) {
  const blockchain = productionTarget() ? 'Polygon' : 'Sepolia'
  const fail = reason => {
    throw new CheckError('deposit-binding', `nothing sent: ${reason}`)
  }
  let routes
  try {
    const response = await fetch(`${apiOrigin()}/v1/sell`, {
      method: 'GET',
      headers: { authorization: `Bearer ${session}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    })
    if (!response.ok) throw new Error()
    routes = parseNumbers(await readDfxText(response))
    if (!Array.isArray(routes)) throw new Error()
  } catch {
    fail('sell route list not readable')
  }
  const active = routes.filter(route => route?.active === true &&
    isAddress(route.deposit?.address) && getAddress(route.deposit.address) === clipboardAddress)
  if (active.length === 0) fail('no active route with the copied address')
  const matches = active.filter(route => Array.isArray(route.deposit.blockchains) && route.deposit.blockchains.includes(blockchain))
  if (matches.length === 0) fail('chain not served')
  if (matches.length > 1) fail('more than one active route with the copied address on this chain')
  const [route] = matches
  if (typeof route.iban !== 'string' || compact(route.iban).toUpperCase() !== compact(iban).toUpperCase()) fail('payout account differs')
  if ((route.currency ?? route.fiat)?.name !== 'EUR' || (route.fiat != null && route.fiat.name !== 'EUR')) fail('currency is not EUR')
  const routeId = numberText(route.id)
  if (typeof routeId !== 'string' || !/^[1-9]\d*(?![\s\S])/.test(routeId)) fail('route id unusable')
  state.evidence.sellRouteId = routeId
  state.evidence.apiDepositAddress = clipboardAddress
}

// The authenticated transaction list carries, for a sale, the bank remittance reference of the payout
// as outputTxId (DFX's public payload strips it for a non-crypto output). Only a crypto output keeps
// outputTxId and outputTxUrl in the row; any other row drops both, and the reference is kept only
// in state.privateReferences, for the screenshot checks.
function withoutPrivateOutput (row) {
  if (row.outputPaymentMethod === 'Crypto') return row
  const { outputTxId, outputTxUrl, ...rest } = row
  const text = numberText(outputTxId)
  const reference = typeof text === 'string' ? text.trim() : ''
  if (reference !== '') state.privateReferences.add(reference)
  return rest
}

async function readTransactions (session, preflight = false, deadline = proofDeadline()) {
  const fail = (check, message) => {
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new CheckError(check, message)
  }
  let body
  try {
    const text = await backendText(`${apiOrigin()}/v1/transaction`, () => {
      state.backendReads++
      const token = state.sessionRenewed ? state.session : session
      return { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } }
    }, {
      check: 'backend-read',
      deadlineCheck: 'backend-deadline',
      message: 'transaction list unreachable',
      deadline,
      strict: preflight || !state.proofStarted,
      renew: renewSession
    })
    body = parseNumbers(text)
  } catch (error) {
    if (error instanceof CheckError) fail(error.failedCheck, error.message)
    fail('backend-read', 'transaction list was not JSON')
  }
  if (!Array.isArray(body)) fail('backend-shape', 'transaction list was not an array')
  if (!preflight && state.proofStarted && body.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    fail('backend-shape', 'transaction list contains an invalid record')
  }
  const rows = body.map(row => row && typeof row === 'object' && !Array.isArray(row)
    ? {
        ...withoutPrivateOutput(row),
        id: numberText(row.id),
        uid: numberText(row.uid),
        reason: numberText(row.reason),
        inputAmount: numberText(row.inputAmount),
        outputAmount: numberText(row.outputAmount)
      }
    : row)
  if (Date.now() >= deadline) fail('backend-deadline', `transaction list deadline reached after ${state.backendReadRetries} repeated reads`)
  return rows
}

// One pass of the sale follow: the row whose inputTxId is the transaction hash, its shape, and its state.
// A booked row is returned. A failed state is red. Anything else is not booked and is not waited on here.
function inspectSaleRows (rows, hash) {
  if (rows.some(row => row?.inputTxId != null && typeof row.inputTxId !== 'string')) {
    throw new CheckError('backend-shape', 'inputTxId is not a string')
  }
  const hits = rows.filter(row => isTransactionHash(row?.inputTxId) && row.inputTxId.toLowerCase() === hash)
  if (hits.length > 1) throw new CheckError('backend-count', `found ${hits.length} records`)
  if (hits.length !== 1) return { row: null, booked: false }
  const row = hits[0]
  assertSaleShape(row)
  state.evidence.backend = backendView(row)
  if (row.state === 'PayoutInProgress' || row.state === 'Completed') assertBookedPayout(row)
  if (bookedStates().includes(row.state)) return { row, booked: true }
  if (FAILED_STATES.has(row.state)) {
    throw new CheckError('backend-state', `state ${row.state}; reason ${row.reason ?? 'none'}`)
  }
  return { row, booked: false }
}

async function followBackend (session, hash, deadline) {
  let last = null
  const start = state.backendReadRetries
  while (true) {
    const found = inspectSaleRows(await readTransactions(session, false, deadline), hash)
    if (found.row) last = found.row
    if (found.booked && Date.now() < deadline) return found.row
    const remaining = deadline - Date.now()
    if (remaining <= 1_000) {
      const repeats = state.backendReadRetries - start
      if (productionTarget() && last?.state === 'PayoutInProgress') {
        throw new CheckError('booking-incomplete', `the sale was sent and DFX booked it to PayoutInProgress, but it did not reach Completed within --follow after ${repeats} repeated reads`)
      }
      throw new CheckError('backend-deadline', `sale follow deadline reached after ${repeats} repeated reads`)
    }
    await delay(Math.min(20_000, remaining - 1_000))
  }
}

function explorerShotName (hash) {
  if (typeof hash !== 'string' || !/^0x[a-f0-9]{64}$/.test(hash)) {
    throw new CheckError('explorer-capture', 'explorer capture failed')
  }
  return `explorer-${hash.slice(2, 2 + HASH_SHORT)}.png`
}

function bookingShotName (uid, session) {
  const text = typeof uid === 'number' ? String(uid) : uid
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(text)) {
    throw new CheckError('booking-capture', 'booking id is not a file name')
  }
  const name = `booking-${text}.png`
  if (typeof session === 'string' && session !== '' && name.includes(session)) {
    throw new CheckError('booking-capture', 'booking id is not a file name')
  }
  return name
}

function absentShot (name, failedCheck) {
  const filePath = resolve(state.shotDir, name)
  try {
    lstatSync(filePath)
  } catch (error) {
    if (error.code === 'ENOENT') return filePath
    throw new CheckError(failedCheck, 'screenshot path cannot be checked')
  }
  throw new CheckError(failedCheck, 'screenshot already exists')
}

async function maskedScreenshot (page, filePath, ibans, widget, step, keep, failedCheck) {
  const found = await page.evaluate(({ values, keep: evidence }) => {
    const compactText = text => (text || '').replace(/[\s\u00a0]/g, '').toUpperCase()
    const elements = [...globalThis.document.querySelectorAll('body *')]
    for (const el of elements) el.removeAttribute('data-iban-mask')
    const visible = el => {
      const rect = el.getBoundingClientRect()
      const style = globalThis.getComputedStyle(el)
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
    }
    const findIbans = text => {
      const raw = text || ''
      const shaped = raw.match(/(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?:[\s\u00a0]{0,2}[A-Z0-9]){11,30}(?![A-Za-z0-9])/g) || []
      return [...shaped.map(compactText), ...values.filter(value => compactText(raw).includes(value))]
    }
    for (const el of globalThis.document.querySelectorAll('input, textarea')) {
      if (visible(el) && findIbans(el.value.toUpperCase()).length > 0) el.setAttribute('data-iban-mask', 'true')
    }
    const hits = findIbans(globalThis.document.body.innerText)
    const holders = hits.map(value => ({
      value,
      elements: elements.filter(el => visible(el) && compactText(el.innerText).includes(value) &&
        ![...el.children].some(child => visible(child) && compactText(child.innerText).includes(value)))
    }))
    let missing = false
    const occurrences = (text, value) => {
      let count = 0
      for (let index = text.indexOf(value); index !== -1; index = text.indexOf(value, index + 1)) count++
      return count
    }
    for (const { value, elements: holdersFound } of holders) {
      if (holdersFound.length === 0) missing = true
      for (const el of holdersFound) {
        const expected = occurrences(compactText(el.innerText), value)
        if (compactText(el.innerText).length <= value.length + 24) {
          el.setAttribute('data-iban-mask', 'true')
        } else {
          const walker = globalThis.document.createTreeWalker(el, globalThis.NodeFilter.SHOW_TEXT)
          const nodes = []
          while (walker.nextNode()) nodes.push(walker.currentNode)
          const pattern = new RegExp([...value].join('[\\s\\u00a0]*'), 'g')
          for (const node of nodes) {
            if (node.parentElement.closest('[data-iban-mask="true"]')) continue
            const text = node.data.toUpperCase()
            if (text.length !== node.data.length) continue
            const foundText = [...text.matchAll(pattern)]
            for (const match of foundText.reverse()) {
              const range = globalThis.document.createRange()
              range.setStart(node, match.index)
              range.setEnd(node, match.index + match[0].length)
              const span = globalThis.document.createElement('span')
              span.setAttribute('data-iban-mask', 'true')
              range.surroundContents(span)
            }
          }
        }
        const marked = el.matches('[data-iban-mask="true"]')
          ? [el]
          : [...el.querySelectorAll('[data-iban-mask="true"]')].filter(visible)
        if (marked.reduce((count, item) => count + occurrences(compactText(item.innerText), value), 0) < expected) missing = true
      }
    }
    const matches = [...globalThis.document.querySelectorAll('[data-iban-mask="true"]')]
    const outermost = matches.filter(el => !el.parentElement?.closest('[data-iban-mask="true"]'))
    for (const value of hits) {
      const expected = occurrences(compactText(globalThis.document.body.innerText), value)
      if (outermost.reduce((count, el) => count + occurrences(compactText(el.innerText), value), 0) < expected) missing = true
    }
    return {
      text: hits.length > 0,
      count: matches.length,
      missing,
      coversEvidence: matches.some(el => evidence.some(value => compactText(el.innerText).includes(compactText(value))))
    }
  }, { values: ibans.map(iban => compact(iban).toUpperCase()), keep })
  if (found.missing) throw new CheckError(failedCheck, 'IBAN-shaped text has no small element to mask')
  if (widget && found.text && found.count === 0) throw new CheckError(failedCheck, 'IBAN is visible in widget text but no element is masked')
  if (found.coversEvidence) throw new CheckError(failedCheck, `The mask would cover the evidence on ${step}`)
  await page.screenshot({
    path: filePath,
    mask: [page.locator('[data-iban-mask="true"]'), page.locator('input[name="iban"]')],
    maskColor: '#000000'
  })
}

async function capturePages (browser, kind, deadline, capture) {
  const check = `${kind}-capture`
  for (let attempt = 0; attempt < 3 && !state.interrupted && Date.now() < deadline; attempt++) {
    if (attempt) {
      const wait = attempt * 15_000
      if (Date.now() + wait >= deadline) break
      await delay(wait, undefined, { signal: state.captureWait.signal })
      if (state.interrupted || Date.now() >= deadline) break
      state[`${kind}Reloads`]++
    }
    let context
    let page
    try {
      context = await browser.newContext({
        locale: 'en-US',
        viewport: { width: 1440, height: 1100 },
        deviceScaleFactor: kind === 'booking' ? 2 : 1
      })
      page = await readBeforeDeadline(deadline, () => context.newPage())
      await capture(page, attempt)
      return
    } catch (error) {
      send.noteError(error)
      if (error instanceof CheckError) throw error
      const closed = page?.isClosed?.() || /target .*closed|page closed|page crashed/i.test(error.message)
      if (state.interrupted || (!closed && error.name !== 'TimeoutError' && !(error instanceof NavigationError))) break
    } finally {
      if (context) await context.close().catch(() => {})
    }
  }
  throw new CheckError(check, `${kind} capture failed`)
}

class NavigationError extends Error {}

async function navigate (page, url, deadline, waitUntil = 'load') {
  try {
    const response = await page.goto(url, { waitUntil, timeout: Math.max(1, Math.min(30_000, deadline - Date.now())) })
    if (response && !response.ok()) throw new NavigationError()
  } catch (error) {
    send.noteError(error)
    throw new NavigationError()
  }
}

async function captureExplorer (browser, hash) {
  const name = explorerShotName(hash)
  const filePath = absentShot(name, 'explorer-capture')
  const deadline = Math.min(state.runDeadline, Date.now() + 300_000)
  await capturePages(browser, 'explorer', deadline, async (page, attempt) => {
    await navigate(page, `${explorerOrigin()}/tx/${hash}`, deadline, 'domcontentloaded')
    const transactionSucceeded = value => {
      const text = globalThis.document.body?.innerText || ''
      const displayed = /Transaction Hash\s*:?\s*(0x[a-f0-9]{64})\b/i.exec(text)
      if (displayed && displayed[1].toLowerCase() !== value.toLowerCase()) return 'mismatch'
      if (/\bStatus(?:\s+and\s+method)?\s*:?\s*(?:Failed|Reverted)\b/i.test(text)) return 'failed'
      return text.toLowerCase().includes(value.toLowerCase()) && /\bStatus(?:\s+and\s+method)?\b\s*:?\s*Success\b/.test(text)
    }
    const result = await page.waitForFunction(transactionSucceeded, hash, { timeout: Math.max(1, Math.min(attempt === 2 ? Infinity : 5_000, deadline - Date.now())) })
    if (await result.jsonValue() !== true) throw new CheckError('explorer-capture', 'explorer transaction failed')
    await readBeforeDeadline(deadline, () => maskedScreenshot(page, filePath, state.saleIban ? [state.saleIban] : [], false, 'explorer', [hash], 'explorer-capture'))
    if (await readBeforeDeadline(deadline, () => page.evaluate(transactionSucceeded, hash)) !== true) {
      throw new CheckError('explorer-capture', 'explorer transaction changed during capture')
    }
    registerShot(name, filePath)
  })
}

// The page text must not hold a known bank reference of a fiat payout. Compared without whitespace,
// punctuation and symbols: from eight characters on anywhere in the text, a shorter one as a whole word.
async function assertNoPrivateReference (page) {
  const references = [...state.privateReferences]
  if (references.length === 0) return
  const shown = await page.evaluate(values => {
    const text = (globalThis.document.body?.innerText || '').toUpperCase()
    const clean = value => value.replace(/[\s\p{P}\p{S}]/gu, '').toUpperCase()
    const compactText = clean(text)
    const words = text.split(/[\s\p{P}\p{S}]+/u)
    return values.map(clean).some(value => value !== '' && (value.length >= 8 ? compactText.includes(value) : words.includes(value)))
  }, references)
  if (shown) throw new CheckError('booking-capture', 'the booking page shows the private bank reference of the payout')
}

async function verifiedHashBox (page, hash) {
  const box = await page.evaluate(({ value, path }) => {
    const matches = [...globalThis.document.querySelectorAll('body *')].filter(el => {
      const own = [...el.childNodes].filter(node => node.nodeType === globalThis.Node.TEXT_NODE)
        .map(node => node.textContent).join('').trim()
      if (own.toLowerCase() !== value || el.innerText?.trim().toLowerCase() !== value) return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    })
    if (matches.length !== 1 || !matches[0].matches('a[href]') || matches[0].pathname?.toLowerCase() !== path) return null
    const rect = matches[0].getBoundingClientRect()
    const scale = globalThis.devicePixelRatio
    const x = Math.floor(rect.left * scale)
    const y = Math.floor(rect.top * scale)
    return { x, y, width: Math.ceil(rect.right * scale) - x, height: Math.ceil(rect.bottom * scale) - y }
  }, { value: shortenedTx(hash), path: `/tx/${hash.toLowerCase()}` })
  if (!box || box.width <= 0 || box.height <= 0 || box.x < 0 || box.y < 0 ||
      box.width > MAX_HASH_BOX_WIDTH || box.height > MAX_HASH_BOX_HEIGHT || box.x + box.width > 2880 || box.y + box.height > 2200) {
    throw new CheckError('booking-capture', 'expected one visible link to the full transaction hash within the capture bounds')
  }
  return box
}

async function captureBookingPage (browser, session, uid, hash, expected, keep, onCompleted, deadline = state.runDeadline) {
  const name = bookingShotName(uid, session)
  const filePath = absentShot(name, 'booking-capture')
  const stop = Math.min(deadline, state.runDeadline)
  const read = action => readBeforeDeadline(stop, action)
  const stateCheck = expected.find(item => item.label === 'State')
  await capturePages(browser, 'booking', stop, async page => {
    // Without a session the app loads the public transaction by uid (GET /v1/transaction/single?uid=
    // without Authorization), which shows the id, type, state and hashes but not the bank reference
    // of a fiat payout. With a session the page of a completed sale prints that reference.
    await navigate(page, `${appOrigin()}/tx/${encodeURIComponent(String(uid))}?lang=en`, stop)
    const waitForState = async () => {
      const handle = await read(() => page.waitForFunction(({ checks, allowCompleted }) => {
        const lines = (globalThis.document.body?.innerText || '').split('\n').map(line => line.trim()).filter(Boolean)
        const valueFor = label => {
          const indexes = lines.flatMap((line, index) => line === label ? [index] : [])
          return indexes.length === 1 ? lines[indexes[0] + 1] : undefined
        }
        if (checks.some(item => lines.filter(line => line === item.label).length > 1)) return 'mismatch'
        if (checks.some(item => !valueFor(item.label))) return false
        return checks.every(item => {
          const value = valueFor(item.label)
          return (item.lowercase ? value?.toLowerCase() : value) === item.value ||
            (item.label === 'State' && allowCompleted && value === 'Completed')
        }) ? valueFor('State') : 'mismatch'
      }, { checks: expected, allowCompleted: Boolean(onCompleted) }, { timeout: Math.min(60_000, Math.max(1, stop - Date.now())) }))
      const shown = await read(() => handle.jsonValue())
      if (shown === 'mismatch') throw new CheckError('booking-capture', 'booking id, type, hash or state does not match')
      return shown
    }
    let shown = await waitForState()
    while (true) {
      if (shown !== stateCheck.value) {
        await read(onCompleted)
        keep = keep.map(value => value === stateCheck.value ? shown : value)
        stateCheck.value = shown
      }
      await read(() => assertNoPrivateReference(page))
      const box = await read(() => verifiedHashBox(page, hash))
      await read(() => maskedScreenshot(page, filePath, state.saleIban ? [state.saleIban] : [], true, 'booking', keep, 'booking-capture'))
      const after = await waitForState()
      if (after === shown) {
        const current = await read(() => verifiedHashBox(page, hash))
        if (JSON.stringify(current) !== JSON.stringify(box)) throw new CheckError('booking-capture', 'transaction hash moved during capture')
        registerShot(name, filePath, box)
        return
      }
      await assertShotRedacted(name, filePath, stop, box)
      shown = after
    }
  })
}

async function captureBooking (browser, session, hash, sale, deadline) {
  const stateText = sale.state === 'Completed' ? 'Completed' : 'Payout in progress'
  const inputTx = shortenedTx(hash)
  await captureBookingPage(browser, session, sale.uid, hash, [
    { label: 'ID', value: String(sale.id) },
    { label: 'Type', value: 'Sell' },
    { label: 'State', value: stateText },
    { label: 'Input TX', value: inputTx, lowercase: true }
  ], [String(sale.id), 'Sell', stateText, inputTx], sale.state === 'PayoutInProgress'
    ? async () => { await assertModuleStatus(await refreshCompletedSale(session, hash, sale, deadline), session, hash, deadline) }
    : undefined, deadline)
}

async function capturePurchaseBooking (browser, session, hash, row) {
  const outputTx = shortenedTx(hash)
  await captureBookingPage(browser, session, row.uid, hash, [
    { label: 'ID', value: String(row.id) },
    { label: 'Type', value: 'Buy' },
    { label: 'State', value: 'Completed' },
    { label: 'Output TX', value: outputTx, lowercase: true }
  ], [String(row.id), 'Buy', 'Completed', outputTx])
}

async function captureEvidence (session, hash, sale, deadline) {
  let browser
  try {
    try {
      browser = await chromium.launch({ headless: true })
    } catch (error) {
      send.noteError(error)
      throw new CheckError('explorer-capture', 'explorer capture failed')
    }
    state.browser = browser
    await captureBooking(browser, session, hash, sale, deadline)
    await captureExplorer(browser, hash)
  } finally {
    state.browser = null
    if (browser) await browser.close().catch(() => {})
  }
}

async function refreshCompletedSale (session, hash, sale, deadline) {
  const found = inspectSaleRows(await readTransactions(session, false, deadline), hash)
  if (sale.state !== 'PayoutInProgress' || found.row?.state !== 'Completed' ||
    found.row.id !== sale.id || found.row.uid !== sale.uid) {
    throw new CheckError('backend-state', 'backend did not confirm the same sale advancing to Completed')
  }
  return found.row
}

async function assertModuleStatus (sale, session, hash, deadline) {
  if (sale.state !== 'PayoutInProgress' && sale.state !== 'Completed') {
    throw new CheckError('module-status', 'module status does not match the sale')
  }
  const detail = await moduleRead(() => state.fiat.getTransactionDetail(String(sale.uid)),
    'module-status', 'module detail failed', deadline)
  if (sale.state === 'PayoutInProgress' && detail?.status === 'completed') {
    sale = await refreshCompletedSale(session, hash, sale, deadline)
  }
  const expected = sale.state === 'Completed' ? 'completed' : 'in_progress'
  if (detail?.cryptoAsset !== selectedAsset().symbol || detail?.fiatCurrency !== 'EUR' || detail?.status !== expected) {
    throw new CheckError('module-status', 'module status does not match the sale')
  }
  if (deadline !== undefined && Date.now() >= deadline) {
    throw new CheckError('backend-deadline', `sale booking deadline reached after ${state.backendReadRetries} repeated reads`)
  }
  state.evidence.moduleStatus = {
    cryptoAsset: detail.cryptoAsset,
    fiatCurrency: detail.fiatCurrency,
    status: detail.status
  }
  return sale
}

function sendFlowEnv (depositRaw) {
  const asset = selectedAsset()
  return {
    DEP_ADDRESS: depositRaw,
    DEP_HEAD: depositRaw.slice(0, 6),
    DEP_TAIL: depositRaw.slice(-4),
    ASSET_TESTID: asset.assetTestId,
    AMOUNT_TEXT: asset.amountText,
    SYMBOL: asset.symbol,
    REVIEW_AMOUNT: asset.reviewAmount,
    NETWORK_TEXT: productionTarget() ? 'Polygon' : 'Ethereum \\(Sepolia\\)'
  }
}

async function assertClosedBackendAndTree (prelude) {
  const backendCommitEnd = await readVersion(false)
  if (backendCommitEnd !== prelude.backendCommitStart) {
    throw new CheckError('backend-commit', 'backend commit changed during the run')
  }
  state.evidence.backendCommitEnd = backendCommitEnd
  let porcelain
  let head
  try {
    porcelain = git(['status', '--porcelain'])
    head = git(['rev-parse', 'HEAD'])
  } catch (error) {
    send.noteError(error)
    throw new CheckError('git', 'git failed')
  }
  state.evidence.dirty = porcelain !== ''
  state.evidence.moduleHead = head
  if (porcelain !== '' || head !== prelude.moduleHead) {
    throw new CheckError('dirty-tree', 'the module tree changed during the run')
  }
  try {
    assertTrackedInputs(head)
  } catch (error) {
    send.noteError(error)
    state.evidence.dirty = true
    throw new CheckError('dirty-tree', error.message)
  }
}

async function assertClosed (prelude) {
  await assertClosedBackendAndTree(prelude)
  assertInstalledBundle(prelude, 'the run')
}

function assertInstalledBundle (prelude, phase) {
  let bundleSha
  try {
    bundleSha = installedBundleSha(state.options.udid)
  } catch (error) {
    send.noteError(error)
    throw new CheckError('bundle', 'installed main.jsbundle cannot be read')
  }
  if (bundleSha !== prelude.build.mainJsbundleSha256) {
    throw new CheckError('bundle', `installed main.jsbundle changed during ${phase}`)
  }
}

async function confirmedNonce (provider, address, blockNumber) {
  try {
    return BigInt(await readAtBlock(blockNumber, () => provider.getTransactionCount(address, blockNumber), 'nonce', 'nonce read failed'))
  } catch (error) {
    if (error instanceof CheckError) throw error
    throw new CheckError('nonce', 'nonce read failed')
  }
}

async function pendingNonce (provider, address) {
  if (state.proofStarted) {
    return retryRead(async () => BigInt(await provider.getTransactionCount(address, 'pending')), {
      rpc: true, check: 'nonce', message: 'nonce read failed'
    })
  }
  const deadline = Date.now() + 60_000
  while (true) {
    try {
      return BigInt(await readBeforeDeadline(deadline, () => provider.getTransactionCount(address, 'pending')))
    } catch (error) {
      if (!isLagging(error) || Date.now() + 2_000 >= deadline) throw new CheckError('nonce', 'nonce read failed')
      await delay(2_000)
      state.rpcReadRetries++
    }
  }
}

async function observeMinutes (minutes) {
  const deadline = Date.now() + minutes * 60_000
  while (Date.now() < deadline) {
    if (state.interrupted) throw new CheckError('interrupted', 'nothing sent')
    await delay(Math.min(20_000, deadline - Date.now()))
  }
  if (state.interrupted) throw new CheckError('interrupted', 'nothing sent')
}

async function headBlock (provider) {
  let block
  try {
    const read = () => provider.getBlockNumber()
    block = Number(state.proofStarted
      ? await retryRead(read, { rpc: true, check: 'nonce', message: 'block read failed' })
      : await read())
  } catch (error) {
    if (error instanceof CheckError) throw error
    throw new CheckError('nonce', 'block read failed')
  }
  if (!Number.isSafeInteger(block) || block < 0) throw new CheckError('nonce', 'block number is not usable')
  return block
}

async function rejectBalances (prelude, depositAddress, blockNumber) {
  const asset = selectedAsset()
  const accountAsset = asset.token
    ? await tokenBalanceAt(prelude, prelude.account, blockNumber, 'balance-account-asset')
    : await etherBalanceAt(prelude, prelude.account, blockNumber, 'balance-account-asset')
  const accountEth = await etherBalanceAt(prelude, prelude.account, blockNumber, 'balance-account-eth')
  const depositFailed = 'balance-deposit-asset'
  const depositAsset = asset.token
    ? await tokenBalanceAt(prelude, depositAddress, blockNumber, depositFailed)
    : await etherBalanceAt(prelude, depositAddress, blockNumber, depositFailed)
  return { accountAsset, accountEth, depositAsset }
}

function balanceRows (account, depositAddress, before, after) {
  const asset = selectedAsset()
  const rows = [{
    address: account,
    asset: asset.symbol,
    before: before.accountAsset.toString(),
    after: after.accountAsset.toString()
  }]
  if (asset.symbol !== 'ETH') {
    rows.push({
      address: account,
      asset: 'ETH',
      before: before.accountEth.toString(),
      after: after.accountEth.toString()
    })
  }
  rows.push({
    address: depositAddress,
    asset: asset.symbol,
    before: before.depositAsset.toString(),
    after: after.depositAsset.toString()
  })
  return rows
}

function sameBalances (before, after) {
  if (after.accountAsset !== before.accountAsset) throw new CheckError('balance-account-asset', 'account asset balance changed')
  if (after.accountEth !== before.accountEth) throw new CheckError('balance-account-eth', 'account ETH balance changed')
  if (after.depositAsset !== before.depositAsset) throw new CheckError('balance-deposit-asset', 'deposit asset balance changed')
}

function transactionIds (rows) {
  const ids = new Set()
  for (const row of rows) {
    if (row && row.id != null) ids.add(String(row.id))
  }
  return ids
}

async function rejectShotSet (expectedShots) {
  const shots = state.screenshots.map(item => {
    assertShotUnchanged(item)
    return item
  })
  const byName = new Map(shots.map(item => [item.file, item]))
  if (byName.size !== shots.length || expectedShots.some(name => !byName.has(name)) || byName.size !== expectedShots.length) {
    throw new CheckError('screenshots', `found ${shots.map(item => item.file).join(', ') || 'none'}`)
  }
  state.evidence.screenshots = expectedShots.map(name => byName.get(name))
}

// EntryPoint nonce of the account for key 0, the sequence the starter's user operations use.
async function entryPointNonce (prelude, blockNumber) {
  const entryPoint = new Contract(ENTRY_POINT, ENTRY_POINT_NONCE_ABI, prelude.provider)
  try {
    return BigInt(await readAtBlock(blockNumber, () => entryPoint.getNonce(prelude.account, 0, { blockTag: blockNumber }), 'nonce', 'EntryPoint nonce read failed'))
  } catch (error) {
    send.noteError(error)
    if (error instanceof CheckError) throw error
    throw new CheckError('nonce', 'EntryPoint nonce read failed')
  }
}

// Production: account USDT and POL, and the deposit address's balance of the sold asset.
async function productionRejectBalances (prelude, depositAddress, blockNumber) {
  const accountUsdt = await tokenBalanceAt(prelude, prelude.account, blockNumber, 'balance-account-usdt')
  const accountPol = await etherBalanceAt(prelude, prelude.account, blockNumber, 'balance-account-pol')
  const depositAsset = selectedAsset().token === null
    ? await etherBalanceAt(prelude, depositAddress, blockNumber, 'balance-deposit-asset')
    : await tokenBalanceAt(prelude, depositAddress, blockNumber, 'balance-deposit-asset')
  return { accountUsdt, accountPol, depositAsset }
}

function productionRejectRows (account, depositAddress, before, after) {
  return [
    { address: account, asset: 'USDT', before: before.accountUsdt.toString(), after: after.accountUsdt.toString() },
    { address: account, asset: 'POL', before: before.accountPol.toString(), after: after.accountPol.toString() },
    { address: depositAddress, asset: selectedAsset().symbol, before: before.depositAsset.toString(), after: after.depositAsset.toString() }
  ]
}

function sameProductionBalances (before, after) {
  if (after.accountUsdt !== before.accountUsdt) throw new CheckError('balance-account-usdt', 'account USDT balance changed')
  if (after.accountPol !== before.accountPol) throw new CheckError('balance-account-pol', 'account POL balance changed')
  if (after.depositAsset !== before.depositAsset) throw new CheckError('balance-deposit-asset', 'deposit asset balance changed')
}

// The starter's count of the sponsored user operations it signed and submitted for this account,
// read from its data container. Null when the container, the file or its content cannot be read.
async function readUserOperationCount (account) {
  try {
    const container = await runCapture('xcrun', ['simctl', 'get_app_container', state.udid, BUNDLE_ID, 'data'], 'ignore')
    const dir = container.code === 0 ? oneLine(container.stdout) : ''
    if (!isAbsolute(dir)) return null
    const file = await open(join(dir, 'Documents', USER_OPERATION_COUNT_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      // A regular file of at most 4 KiB; the count file of the patched starter is a few dozen bytes.
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > USER_OPERATION_COUNT_MAX_BYTES) return null
      const buffer = Buffer.alloc(USER_OPERATION_COUNT_MAX_BYTES + 1)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      if (bytesRead > USER_OPERATION_COUNT_MAX_BYTES) return null
      return parseUserOperationCount(buffer.subarray(0, bytesRead).toString('utf8'), account)
    } finally {
      await file.close().catch(() => {})
    }
  } catch (error) {
    if (error instanceof CheckError && error.failedCheck === 'interrupted') throw error
    return null
  }
}

// Before flow 2 an unreadable count means the run did not start: nothing was sent.
async function userOperationCountBeforeFlow2 (prelude) {
  const count = await readUserOperationCount(prelude.account)
  if (count === null) throw new NotRunError('not run: the wallet user operation count in the app data container cannot be read; nothing sent')
  return count
}

function rejectFlowShots () {
  // Production flow 1 takes no screenshot: the widget can already show the payout account.
  return productionTarget() ? ['send-review.png', 'send-rejected.png'] : REJECT_FLOW_SHOTS
}

async function rejectTransfer (prelude, depositAddress, depositRaw) {
  const options = state.options
  const asset = selectedAsset()
  const production = productionTarget()
  const baseline = await readTransactions(state.session)
  const baselineIds = transactionIds(baseline)
  const fromBlock = await headBlock(prelude.provider)
  const nonceBefore = await confirmedNonce(prelude.provider, prelude.account, fromBlock)
  const entryNonceBefore = production ? await entryPointNonce(prelude, fromBlock) : undefined
  const before = production
    ? await productionRejectBalances(prelude, depositAddress, fromBlock)
    : await rejectBalances(prelude, depositAddress, fromBlock)
  const userOperationsBefore = production ? await userOperationCountBeforeFlow2(prelude) : undefined
  if (state.interrupted) throw new CheckError('interrupted', 'nothing sent')
  // The rejection drives the same review screen as a send. From here the attempt counts as possibly
  // sent, like the send path: the account lock is kept unless the checks below prove that nothing left.
  send.begin()
  const flow2 = await runFlow(join(flowDir, 'sell-2-reject.yaml'), sendFlowEnv(depositRaw))
  const { confirmations } = flow2
  state.evidence.walletConfirmations = confirmations
  if (confirmations !== 0) {
    throw new CheckError('wallet-confirmations', `completed send-confirm taps: ${confirmations}`, state.failedStep)
  }
  if (flow2.code !== 0) throw new CheckError('flow-2', 'flow 2 failed', state.failedStep)
  state.proofStarted = true
  await observeMinutes(options.follow)
  const toBlock = await headBlock(prelude.provider)
  const nonceAfter = await confirmedNonce(prelude.provider, prelude.account, toBlock)
  const noncePending = await pendingNonce(prelude.provider, prelude.account)
  const entryNonceAfter = production ? await entryPointNonce(prelude, toBlock) : undefined
  // A sponsored user operation that the bundler still holds moves no nonce and no balance by toBlock;
  // the wallet counts every user operation it signs and submits, so that count must be unchanged.
  const userOperationsAfter = production ? await readUserOperationCount(prelude.account) : undefined
  state.evidence.observation = { fromBlock, toBlock, minutes: options.follow }
  state.evidence.nonce = {
    before: nonceBefore.toString(),
    after: nonceAfter.toString(),
    pendingAfter: noncePending.toString(),
    ...(production
      ? {
          entryPointBefore: entryNonceBefore.toString(),
          entryPointAfter: entryNonceAfter.toString(),
          walletUserOperationsBefore: userOperationsBefore,
          walletUserOperationsAfter: userOperationsAfter
        }
      : {})
  }
  if (nonceAfter !== nonceBefore || noncePending !== nonceAfter) throw new CheckError('nonce', 'nonce changed')
  if (production && entryNonceAfter !== entryNonceBefore) throw new CheckError('nonce', 'EntryPoint nonce changed')
  // The user operation count is compared once, by send.settleRejected below, which also decides
  // whether the account lock releases the attempt.
  if (production) {
    const after = await productionRejectBalances(prelude, depositAddress, toBlock)
    state.evidence.balances = productionRejectRows(prelude.account, depositAddress, before, after)
    sameProductionBalances(before, after)
  } else {
    const after = await rejectBalances(prelude, depositAddress, toBlock)
    state.evidence.balances = balanceRows(prelude.account, depositAddress, before, after)
    sameBalances(before, after)
  }
  const rows = await readTransactions(state.session)
  const fresh = rows.filter(row => {
    if (!row || typeof row !== 'object') return false
    const id = row.id == null ? null : String(row.id)
    if (id != null && baselineIds.has(id)) return false
    return row.type === 'Sell' && row.inputAsset === asset.symbol
  })
  state.evidence.backend = { newSaleRows: fresh.length, baselineRows: baseline.length }
  if (fresh.length !== 0) throw new CheckError('backend-no-sale', `found ${fresh.length} new ${asset.symbol} sales`)
  // Nonces, balances, the backend list and, on production, the wallet's user operation count show
  // that nothing was sent: the account lock may be released. settleRejected is the only comparison of
  // the counts: it releases the attempt only for two equal readable counts and keeps it pending otherwise.
  if (production) {
    if (!send.settleRejected(userOperationsBefore, userOperationsAfter)) {
      throw new CheckError('user-operations', userOperationsAfter === null
        ? 'the wallet user operation count cannot be read after the observation window'
        : 'the wallet signed or submitted a user operation during the rejection')
    }
  } else {
    send.settleRejectedPlainAccount()
  }
  await assertClosed(prelude)
  await rejectShotSet(rejectFlowShots())
}

function eurText (cents) {
  const whole = Math.trunc(cents / 100)
  const frac = String(cents % 100).padStart(2, '0')
  return `${whole}.${frac}`
}

function purchaseExternalId (moduleHead) {
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  const id = `wdk-e2e-buy-${moduleHead.slice(0, 8)}-${stamp}-${randomBytes(4).toString('hex')}`
  if (!/^[A-Za-z0-9._:-]{1,256}$/.test(id)) throw new CheckError('record', 'externalTransactionId is not valid')
  return id
}

function assertBuyFlowShots () {
  const shots = state.screenshots.map(item => {
    assertShotUnchanged(item)
    return item
  })
  const byName = new Map(shots.map(item => [item.file, item]))
  if (byName.size !== shots.length || BUY_FLOW_SHOTS.some(name => !byName.has(name)) || byName.size !== BUY_FLOW_SHOTS.length) {
    throw new CheckError('screenshots', `found ${shots.map(item => item.file).join(', ') || 'none'}`)
  }
}

async function saleSession (seed, rpc) {
  const wdk = productionWdk(seed, rpc)
  state.wdk = wdk
  try {
    const account = await wdk.getAccount('polygon', 0)
    const fiat = account.getFiatProtocol('dfx')
    state.fiat = fiat
    // sell() returns a widget URL without creating an order.
    // The amount is only amount-in on that URL. The rehearsed sale amount comes from the chain, later.
    // The session is opened for the selected asset, one unit of it.
    const asset = selectedAsset()
    return await openSession(() => fiat.sell({ cryptoAsset: asset.symbol, fiatCurrency: 'EUR', cryptoAmount: 10n ** BigInt(asset.decimals) }), 'production')
  } catch (error) {
    if (error instanceof CheckError) throw error
    throw new CheckError('backend-auth', 'production sign-in failed')
  }
}

async function purchaseSession (seed, rpc, fiatCents) {
  const wdk = productionWdk(seed, rpc)
  state.wdk = wdk
  try {
    const account = await wdk.getAccount('polygon', 0)
    const fiat = account.getFiatProtocol('dfx')
    state.fiat = fiat
    return await openSession(() => fiat.buy({
      cryptoAsset: selectedAsset().symbol,
      fiatCurrency: 'EUR',
      fiatAmount: BigInt(fiatCents),
      config: { network: 'polygon' }
    }), 'production')
  } catch (error) {
    if (error instanceof CheckError) throw error
    throw new CheckError('backend-auth', 'production sign-in failed')
  }
}

async function followPurchase (session, externalId, baseline, followMinutes) {
  const deadline = Math.min(state.runDeadline, Date.now() + followMinutes * 60_000)
  const started = Date.now()
  const startRetries = state.backendReadRetries
  let last = null
  let unassigned = ''
  try {
    while (true) {
      if (state.interrupted) throw new CheckError('interrupted', 'purchase may still be pending')
      let rows
      try {
        rows = await readTransactions(session, false, deadline)
      } catch (error) {
        if (error.failedCheck === 'backend-deadline') error.message += unassigned
        throw error
      }
      const fresh = rows.filter(row => row.type === 'Buy' && !baseline.has(String(row.id)))
      const waiting = fresh.filter(row => row.externalTransactionId == null)
      const ids = waiting.map(row => /^[1-9]\d{0,15}$/.test(row.id) ? row.id : 'unknown')
      unassigned = waiting.length ? `; new buy with null externalTransactionId (id ${ids.join(', ')})` : ''
      const foreign = fresh.filter(row => row.externalTransactionId != null && row.externalTransactionId !== externalId)
      if (foreign.length > 0) throw new CheckError('backend-match', `found ${foreign.length} new buy records with a different external id`)
      const ours = rows.filter(row => row.externalTransactionId === externalId)
      if (last && (ours.length !== 1 || ours[0].id !== last.id || ours[0].uid !== last.uid)) {
        throw new CheckError('backend-match', 'purchase disappeared or changed id or uid')
      }
      if (ours.length > 1) throw new CheckError('backend-count', `found ${ours.length} records`)
      const row = ours[0]
      if (row) {
        if (baseline.has(String(row.id))) throw new CheckError('backend-match', 'purchase id was already present before the order')
        plain(row.id, 'backend-shape')
        plain(row.uid, 'backend-shape')
        if (!String(row.id).trim() || !String(row.uid).trim()) throw new CheckError('backend-shape', 'purchase identity is empty')
        assertPurchaseOrder(row, state.options.fiatCents, row.state !== 'Completed')
        last = row
        if (FAILED_STATES.has(last.state)) {
          throw new CheckError('backend-state', `state ${last.state}; reason ${last.reason ?? 'none'}`)
        }
        if (last.state === 'Completed') {
          if (!isTransactionHash(last.outputTxId)) throw new CheckError('backend-shape', 'outputTxId is not a 32-byte hash')
          if (waiting.length === 0) return last
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 1_000) {
        throw new CheckError('backend-deadline', `purchase follow deadline reached after ${state.backendReadRetries - startRetries} repeated reads${unassigned}`)
      }
      await delay(Math.min(30_000, remaining - 1_000))
    }
  } finally {
    state.evidence.waitedSeconds = Math.max(0, Math.round((Date.now() - started) / 1000))
  }
}

function assertPurchaseOrder (row, fiatCents, pending) {
  const required = value => !pending || value != null
  if (required(row.type) && row.type !== 'Buy') throw new CheckError('backend-match', 'type is not Buy')
  if (required(row.inputAsset) && row.inputAsset !== 'EUR') throw new CheckError('backend-shape', 'inputAsset is not EUR')
  if (required(row.inputAmount)) {
    const cents = amountCents(row.inputAmount)
    if (cents == null || cents !== fiatCents) throw new CheckError('backend-shape', 'inputAmount is not the fiat amount')
  }
  const asset = selectedAsset()
  if (required(row.outputAsset) && row.outputAsset !== asset.symbol) throw new CheckError('backend-shape', `outputAsset is not ${asset.symbol}`)
  if (required(row.outputBlockchain) && row.outputBlockchain !== 'Polygon') throw new CheckError('backend-shape', 'outputBlockchain is not Polygon')
}

function assertPurchaseShape (row, fiatCents) {
  if (!row || typeof row !== 'object') throw new CheckError('backend-shape', 'record is not an object')
  assertPurchaseOrder(row, fiatCents, false)
  const asset = selectedAsset()
  const output = amountInUnits(row.outputAmount, asset.decimals)
  if (output === null || output <= 0n) {
    throw new CheckError('backend-shape', `outputAmount is not a positive ${asset.symbol} amount with at most ${asset.decimals} decimal places`)
  }
}

function purchaseBackend (row) {
  return purchaseBackendFields(row, plain(row.externalTransactionId, 'backend-shape'))
}

function purchaseBackendFields (row, externalTransactionId) {
  return {
    id: plain(row.id, 'backend-shape'),
    uid: plain(row.uid, 'backend-shape'),
    outputTxId: row.outputTxId,
    state: plain(row.state, 'backend-shape'),
    inputAmount: plain(row.inputAmount, 'backend-shape'),
    outputAmount: plain(row.outputAmount, 'backend-shape'),
    outputAsset: plain(row.outputAsset, 'backend-shape'),
    externalTransactionId
  }
}

async function checkPurchaseChain (prelude, row) {
  if (!isTransactionHash(row.outputTxId)) throw new CheckError('chain', 'outputTxId is not a 32-byte hash')
  const hash = row.outputTxId.toLowerCase()
  let raw
  try {
    raw = await readReceipt(hash)
  } catch (error) {
    send.noteError(error)
    if (error instanceof CheckError) throw new CheckError('chain', error.message)
    throw new CheckError('chain', 'receipt read failed')
  }
  const status = quantity(raw.status, 'chain')
  if (status !== 1n) throw new CheckError('chain', `status is ${status}`)
  const asset = selectedAsset()
  const pol = asset.token === null
  // USDT arrives as one ERC-20 Transfer; POL as one Polygon LogTransfer system log (see POL_SYSTEM_ADDRESS).
  const logs = Array.isArray(raw.logs) ? raw.logs.filter(log => {
    try {
      const address = logAddress(log)
      const topic0 = String(log.topics?.[0] ?? '').toLowerCase()
      if (pol) return address === POL_SYSTEM_ADDRESS && topic0 === LOG_TRANSFER_TOPIC && addressFromTopic(log.topics?.[3], 'chain') === prelude.account
      return address === PRODUCTION_USDT && topic0 === TRANSFER_TOPIC && addressFromTopic(log.topics?.[2], 'chain') === prelude.account
    } catch (error) {
      if (error instanceof CheckError) throw error
      return false
    }
  }) : []
  const label = pol ? 'POL LogTransfer' : 'USDT Transfer'
  if (logs.length !== 1) throw new CheckError('chain', `found ${logs.length} ${label} logs to the wallet`)
  const transfer = logs[0]
  const payoutFrom = addressFromTopic(transfer.topics?.[pol ? 2 : 1], 'chain')
  if (payoutFrom === prelude.account) throw new CheckError('chain', `${label} sender is the wallet`)
  if (pol && (typeof transfer.data !== 'string' || !/^0x[0-9a-fA-F]{64,}$/.test(transfer.data))) throw new CheckError('chain', 'LogTransfer data is not an amount')
  const value = pol ? BigInt(transfer.data.slice(0, 66)) : quantity(transfer.data, 'chain')
  if (value <= 0n) throw new CheckError('chain', `${label} value is not positive`)
  // Same rounding rule for both assets: DFX reports outputAmount rounded to five significant digits, half up.
  const expected = amountInUnits(row.outputAmount, asset.decimals)
  if (expected == null || roundedSaleBase(value, asset.decimals) !== expected) {
    throw new CheckError('chain', `${label} value does not match outputAmount`)
  }
  const block = Number(quantity(raw.blockNumber, 'chain'))
  if (!Number.isSafeInteger(block) || block < 1) throw new CheckError('chain', 'block number is not usable')
  state.evidence.payoutFrom = payoutFrom
  state.evidence.block = block
  state.evidence.value = value.toString()
  state.evidence.hash = hash
  return { hash, block, value }
}

function assertPurchaseBalanceDelta (checks) {
  for (const check of checks) {
    const ok = check.value === undefined ? check.after === check.before : check.after === check.before + check.value
    if (!ok) throw new CheckError('balance', check.message)
  }
}

async function readArchiveQuantity (read, failedCheck) {
  return retryRead(async () => BigInt(await read()), {
    rpc: true,
    check: failedCheck || 'balance',
    message: failedCheck ? 'balance read failed' : 'archive balance read failed'
  })
}

async function archiveBalances (account, block) {
  // A static network stops ethers from probing this node with eth_chainId.
  const archive = new JsonRpcProvider(ARCHIVE_RPC, 137, { staticNetwork: true })
  try {
    const usdt = new Contract(PRODUCTION_USDT, ERC20_ABI, archive)
    const usdtBefore = await readArchiveQuantity(() => usdt.balanceOf(account, { blockTag: block - 1 }))
    const usdtAfter = await readArchiveQuantity(() => usdt.balanceOf(account, { blockTag: block }))
    const polBefore = await readArchiveQuantity(() => archive.getBalance(account, block - 1))
    const polAfter = await readArchiveQuantity(() => archive.getBalance(account, block))
    return { usdtBefore, usdtAfter, polBefore, polAfter }
  } finally {
    try { archive.destroy() } catch { /* closing the provider is not a balance check */ }
  }
}

async function checkPurchaseBalance (prelude, block, value, baselineUsdt, baselinePol) {
  let archived
  let usdtLatest
  let polLatest
  try {
    archived = await archiveBalances(prelude.account, block)
    usdtLatest = await readArchiveQuantity(() => prelude.usdt.balanceOf(prelude.account), 'balance')
    polLatest = await readArchiveQuantity(() => prelude.provider.getBalance(prelude.account), 'balance')
  } catch (error) {
    if (error instanceof CheckError) throw error
    throw new CheckError('balance', 'balance read failed')
  }
  // The bought asset rises by exactly the payout between the block before and the receipt block;
  // the other asset does not move. A POL purchase gets no gas from DFX: the payout is the only change.
  const pol = selectedAsset().token === null
  const usdtValue = pol ? undefined : value
  const polValue = pol ? value : undefined
  assertPurchaseBalanceDelta([
    { before: baselineUsdt, after: archived.usdtBefore, message: 'USDT balance before the payout is not the preflight baseline' },
    { before: baselineUsdt, after: archived.usdtAfter, value: usdtValue, message: pol ? 'USDT balance changed' : 'USDT balance at the receipt block is not the baseline plus the payout' },
    { before: baselineUsdt, after: usdtLatest, value: usdtValue, message: pol ? 'USDT balance changed' : 'USDT balance is not the baseline plus the payout' },
    { before: baselinePol, after: archived.polBefore, message: 'POL balance before the payout is not the preflight baseline' },
    { before: baselinePol, after: archived.polAfter, value: polValue, message: pol ? 'POL balance at the receipt block is not the baseline plus the payout' : 'POL balance at the receipt block is not the preflight baseline' },
    { before: baselinePol, after: polLatest, value: polValue, message: pol ? 'POL balance is not the baseline plus the payout' : 'POL balance changed' }
  ])
  state.evidence.baselineSource = PURCHASE_BASELINE_SOURCE
  state.evidence.balances = [
    { address: prelude.account, asset: 'USDT', before: baselineUsdt.toString(), after: usdtLatest.toString() },
    { address: prelude.account, asset: 'POL', before: baselinePol.toString(), after: polLatest.toString() }
  ]
}

function purchaseDetailIsCompleted (detail) {
  return detail?.cryptoAsset === selectedAsset().symbol && detail?.fiatCurrency === 'EUR' && detail?.status === 'completed'
}

function purchaseDetailView (detail) {
  return {
    cryptoAsset: detail.cryptoAsset,
    fiatCurrency: detail.fiatCurrency,
    status: detail.status
  }
}

async function purchaseDetailByExternalId (externalTransactionId) {
  const detail = await moduleRead(() => state.fiat.getTransactionDetail(externalTransactionId, { idType: 'externalTransactionId' }),
    'module-status', 'module detail failed')
  if (!purchaseDetailIsCompleted(detail)) {
    throw new CheckError('module-status', 'module status does not match the purchase')
  }
  return detail
}

async function purchaseDetailByUid (row) {
  const detail = await moduleRead(() => state.fiat.getTransactionDetail(String(row.uid)),
    'module-status', 'module detail failed')
  if (!purchaseDetailIsCompleted(detail)) {
    throw new CheckError('module-status', 'module status does not match the purchase')
  }
  return detail
}

async function assertPurchaseModuleStatus (row, externalTransactionId) {
  const byExternalId = await purchaseDetailByExternalId(externalTransactionId)
  const byUid = await purchaseDetailByUid(row)
  state.evidence.moduleStatus = {
    byExternalId: purchaseDetailView(byExternalId),
    byUid: purchaseDetailView(byUid)
  }
}

async function capturePurchaseEvidence (session, hash, row) {
  let browser
  try {
    try {
      browser = await chromium.launch({ headless: true })
    } catch (error) {
      send.noteError(error)
      throw new CheckError('explorer-capture', 'explorer capture failed')
    }
    state.browser = browser
    await captureExplorer(browser, hash)
    await capturePurchaseBooking(browser, session, hash, row)
  } finally {
    state.browser = null
    if (browser) await browser.close().catch(() => {})
  }
}

async function buyAndCheck (prelude) {
  const options = state.options
  await copySeed()
  const iban = prelude.activeIban
  state.saleIban = iban
  rememberIban(iban)
  if (state.interrupted) throw new CheckError('interrupted', 'nothing paid')
  const externalId = purchaseExternalId(prelude.moduleHead)
  state.evidence.externalTransactionId = externalId
  send.beginPurchase(externalId, state.accountLock)
  state.purchasePending = true
  state.flow1Started = true
  const flow = await runFlow(join(flowDir, 'buy-1-widget.yaml'), {
    BUY_CENTS: String(options.fiatCents),
    BUY_ASSET: selectedAsset().symbol,
    BUY_EXT: externalId,
    BUY_AMOUNT: eurText(options.fiatCents).replace(/(?:\.00|(?<=\.\d)0)$/, '').replace('.', '[.]')
  })
  if (flow.code !== 0) throw new CheckError('purchase-widget', 'purchase widget checks failed', state.failedStep)
  await clearClipboard()
  if (!state.shotSources.has(BUY_FLOW_SHOTS[0])) {
    throw new CheckError('screenshots', 'purchase widget screenshot is missing')
  }
  assertBuyFlowShots()
  await scanShot(state.screenshots.find(item => item.file === BUY_FLOW_SHOTS[0]))
  if (state.interrupted) throw new CheckError('interrupted', 'purchase flow interrupted')
  state.proofStarted = true
  const session = await purchaseSession(prelude.seed, options.rpc, options.fiatCents)
  if (state.interrupted) throw new CheckError('interrupted', 'purchase flow interrupted')
  process.stdout.write(`wallet-ui buy: waiting up to ${options.follow} minutes for the account holder's bank transfer of ${eurText(options.fiatCents)} EUR` + '\n')
  const row = await followPurchase(session, externalId, prelude.buyBaseline, options.follow)
  state.evidence.backend = purchaseBackend(row)
  assertPurchaseShape(row, options.fiatCents)
  const chain = await checkPurchaseChain(prelude, row)
  await checkPurchaseBalance(prelude, chain.block, chain.value, prelude.usdtBalance, prelude.polBalance)
  await assertPurchaseModuleStatus(row, externalId)
  await capturePurchaseEvidence(session, chain.hash, row)
  await assertClosed(prelude)
  const explorerName = explorerShotName(chain.hash)
  const bookingName = bookingShotName(row.uid, session)
  assertCapturedShots(BUY_FLOW_SHOTS, explorerName, bookingName)
}

function assertCapturedShots (flowShots, explorerName, bookingName) {
  const shots = state.screenshots.map(item => {
    assertShotUnchanged(item)
    return item
  })
  const byName = new Map(shots.map(item => [item.file, item]))
  if (byName.size !== shots.length || flowShots.some(name => !byName.has(name))) {
    throw new CheckError('screenshots', `found ${shots.map(item => item.file).join(', ') || 'none'}`)
  }
  if (!byName.has(explorerName)) throw new CheckError('explorer-capture', 'explorer screenshot missing')
  if (!byName.has(bookingName)) throw new CheckError('booking-capture', 'booking screenshot missing')
  const expectedShots = [...flowShots, explorerName, bookingName]
  if (byName.size !== expectedShots.length) {
    throw new CheckError('screenshots', `found ${shots.map(item => item.file).join(', ') || 'none'}`)
  }
  state.evidence.screenshots = expectedShots.map(name => byName.get(name))
}

function sameTransactionId (value, id) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value === id
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value === String(id)
  return false
}

function selectRehearsalPurchase (rows, id) {
  const hits = rows.filter(row => row && typeof row === 'object' && sameTransactionId(row.id, id))
  if (hits.length !== 1) throw new CheckError('backend-match', `found ${hits.length} records`)
  const row = hits[0]
  if (row.type !== 'Buy') throw new CheckError('backend-match', 'type is not Buy')
  if (row.state !== 'Completed') throw new CheckError('backend-match', 'state is not Completed')
  if (!isTransactionHash(row.outputTxId)) {
    throw new CheckError('backend-match', 'outputTxId is not a 32-byte hash')
  }
  return row
}

async function checkRehearsalBalance (prelude, block, value) {
  const archived = await archiveBalances(prelude.account, block)
  assertPurchaseBalanceDelta([
    { before: archived.usdtBefore, after: archived.usdtAfter, value, message: 'USDT balance at the receipt block is not the baseline plus the payout' },
    { before: archived.polBefore, after: archived.polAfter, message: 'POL balance changed' }
  ])
  state.evidence.baselineSource = BASELINE_SOURCE
  state.evidence.balances = [
    { address: prelude.account, asset: 'USDT', before: archived.usdtBefore.toString(), after: archived.usdtAfter.toString() },
    { address: prelude.account, asset: 'POL', before: archived.polBefore.toString(), after: archived.polAfter.toString() }
  ]
}

async function readSaleTransfer (prelude, userOpHash) {
  const userOp = await readUserOperationReceipt(userOpHash)
  const txHashRaw = userOp.receipt && userOp.receipt.transactionHash
  if (typeof txHashRaw !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHashRaw)) {
    throw new CheckError('userop-receipt', 'user operation receipt has no transaction hash')
  }
  const raw = await readReceipt(txHashRaw.toLowerCase())
  const event = new Interface([USER_OP_EVENT_ABI]).getEvent('UserOperationEvent')
  if (!event) throw new CheckError('userop-event', 'UserOperationEvent is not in the interface')
  const operation = userOperationLogs(raw, userOpHash, event.topicHash.toLowerCase())
  const logs = operation.logs.filter(log => {
    try {
      if (getAddress(log.address) !== PRODUCTION_USDT || String(log.topics?.[0] ?? '').toLowerCase() !== TRANSFER_TOPIC) return false
      return addressFromTopic(log.topics?.[1], 'transfer') === prelude.account
    } catch {
      return false
    }
  })
  if (logs.length !== 1) throw new CheckError('transfer', `found ${logs.length} USDT Transfer logs from the account`)
  return {
    depositAddress: addressFromTopic(logs[0].topics?.[2], 'transfer'),
    amount: quantity(logs[0].data, 'transfer')
  }
}

async function rehearseSale (prelude) {
  const session = state.session
  const userOpHash = state.options.rehearseUserOp
  const transfer = await readSaleTransfer(prelude, userOpHash)
  state.options.amountBase = transfer.amount
  state.evidence.amountSource = 'chain transfer log'
  state.evidence.depositAddress = transfer.depositAddress
  await checkSponsoredChain(prelude, userOpHash, transfer.depositAddress)
  state.evidence.baselineSource = BASELINE_SOURCE
  const found = inspectSaleRows(await readTransactions(session), state.evidence.hash)
  if (!found.booked) {
    if (!found.row) throw new CheckError('backend-count', 'found 0 records')
    throw new CheckError('backend-state', `state ${found.row.state}; reason ${found.row.reason ?? 'none'}`)
  }
  const sale = await assertModuleStatus(found.row, session, state.evidence.hash)
  await captureEvidence(session, state.evidence.hash, sale)
  await assertClosedBackendAndTree(prelude)
  assertCapturedShots([], explorerShotName(state.evidence.hash), bookingShotName(sale.uid, session))
}

async function rehearsePurchase (prelude) {
  const session = state.session
  const rows = await readTransactions(session)
  const row = selectRehearsalPurchase(rows, state.options.rehearseId)
  const externalId = row.externalTransactionId
  if (externalId === null) {
    state.evidence.backend = purchaseBackendFields(row, null)
    state.evidence.externalTransactionId = null
    state.evidence.notRehearsed = ['external-id-match', 'module-status-by-external-id']
  } else if (typeof externalId === 'string') {
    state.evidence.backend = purchaseBackend(row)
    state.evidence.externalTransactionId = state.evidence.backend.externalTransactionId
    state.evidence.notRehearsed = ['external-id-match']
  } else {
    throw new CheckError('backend-match', 'externalTransactionId is not a string or null')
  }
  const fiatCents = amountCents(row.inputAmount)
  state.evidence.fiatCents = fiatCents
  assertPurchaseShape(row, fiatCents)
  const chain = await checkPurchaseChain(prelude, row)
  await checkRehearsalBalance(prelude, chain.block, chain.value)
  if (externalId === null) {
    const byUid = await purchaseDetailByUid(row)
    state.evidence.moduleStatus = { byExternalId: null, byUid: purchaseDetailView(byUid) }
  } else {
    await assertPurchaseModuleStatus(row, externalId)
  }
  await capturePurchaseEvidence(session, chain.hash, row)
  await assertClosedBackendAndTree(prelude)
  assertCapturedShots([], explorerShotName(chain.hash), bookingShotName(row.uid, session))
}

// USDT opens the sale screen with the amount in base units. POL opens it with the quoted EUR cents,
// because a POL amount in wei is not a safe integer for the worklet bridge; flow 2 sends the exact POL amount.
function productionSellQuery () {
  const asset = selectedAsset()
  if (asset.token !== null) return `asset=${asset.symbol}&amount=${state.options.amountBase}`
  if (!Number.isSafeInteger(state.polWidgetCents) || state.polWidgetCents <= 0) throw new CheckError('sell-quote', 'nothing sent: no EUR amount for the POL sale screen')
  return `asset=POL&fiat=${state.polWidgetCents}`
}

async function sendAndCheck (prelude) {
  const options = state.options
  const production = productionTarget()
  const iban = production ? prelude.activeIban : inventedIban()
  const session = production ? state.session : await sessionFor(prelude.seed, options.rpc)
  if (state.interrupted) throw new CheckError('interrupted', 'nothing sent')
  await copySeed()
  state.saleIban = iban
  rememberIban(iban)
  if (state.interrupted) throw new CheckError('interrupted', 'nothing sent')
  state.flow1Started = true
  const flow1Env = production
    ? { SELL_ENTRY: 'sell-entry', SELL_QUERY: productionSellQuery() }
    : { IBAN: iban, IBAN_PATTERN: `.*${[...iban].join(' ?')}.*`, SELL_ENTRY: selectedAsset().sellEntry }
  const flow1Secrets = production ? { IBAN_PATTERN: `.*${[...iban].join(' ?')}.*` } : undefined
  const flow1 = await runFlow(join(flowDir, production ? 'sell-1-widget-saved-iban.yaml' : 'sell-1-widget.yaml'), flow1Env, flow1Secrets)
  if (flow1.code !== 0) throw new CheckError('flow-1', 'nothing sent', state.failedStep)
  if (state.interrupted) throw new CheckError('interrupted', 'nothing sent')
  const pasted = await runCapture('xcrun', ['simctl', 'pbpaste', state.udid], 'ignore').catch(() => null)
  if (pasted?.code !== 0 || typeof pasted.stdout !== 'string') throw new CheckError('clipboard', 'nothing sent: the clipboard could not be read')
  const depositRaw = oneLine(pasted.stdout)
  if (!/^0x[a-fA-F0-9]{40}$/.test(depositRaw)) throw new CheckError('clipboard', 'nothing sent: the copied text is not an address')
  let depositAddress
  try {
    depositAddress = getAddress(depositRaw)
  } catch {
    throw new CheckError('clipboard', 'nothing sent: the copied address has an invalid checksum')
  }
  if (depositAddress === ZeroAddress || depositAddress === prelude.account) {
    throw new CheckError('deposit-binding', 'nothing sent: deposit address is zero or the sending account')
  }
  state.evidence.depositAddress = depositAddress
  await bindDepositAddress(session, iban, depositAddress)
  // Sepolia flow 1 takes sell-widget-open; it is scanned with the bound deposit address before flow 2 starts.
  // Whenever the target expects that shot, a missing one ends the run here with nothing sent.
  const preSendShots = (options.reject ? rejectFlowShots() : saleFlowShots()).filter(name => name === 'sell-widget-open.png')
  if (preSendShots.length > 0) await assertPreSendShots(preSendShots)
  assertNoForeignMaestro(true)
  if (state.interrupted) throw new CheckError('interrupted', 'nothing sent')
  if (options.reject) {
    await rejectTransfer(prelude, depositAddress, depositRaw)
    return
  }
  const flowEnv = sendFlowEnv(depositRaw)
  const userOperationsBefore = production ? await userOperationCountBeforeFlow2(prelude) : undefined
  if (state.interrupted) throw new CheckError('interrupted', 'nothing sent')
  // Flow 2 stops on the review screen. Its screenshot is scanned here, before the confirm tap,
  // so a refused screen ends the run with nothing sent.
  const review = await runFlow(join(flowDir, 'sell-2-review.yaml'), flowEnv)
  if (review.confirmations !== 0) throw new CheckError('wallet-confirmations', `completed send-confirm taps before the review scan: ${review.confirmations}`, state.failedStep)
  if (review.code !== 0) throw new CheckError('flow-2', 'nothing sent', state.failedStep)
  await assertPreSendShots(['send-review.png'])
  assertNoForeignMaestro(true)
  const nonceBefore = production ? undefined : await pendingNonce(prelude.provider, prelude.account)
  if (state.interrupted) throw new CheckError('interrupted', 'nothing sent')
  send.begin()
  const flow2 = await runFlow(join(flowDir, 'sell-2-send.yaml'), flowEnv)
  const { confirmations } = flow2
  state.evidence.walletConfirmations = confirmations
  if (confirmations !== 1) {
    if (confirmations === 0 && flow2.code !== 0) throw new CheckError('flow-2', 'flow 2 failed without reporting a completed send-confirm', state.failedStep)
    throw new CheckError('wallet-confirmations', `completed send-confirm taps: ${confirmations}`, state.failedStep)
  }
  state.proofStarted = true
  const hash = await readSuccessHash()
  if (productionTarget()) state.evidence.userOperationHash = hash
  else state.evidence.hash = hash
  if (production) {
    // Exactly the one user operation of this confirmation; the account lock stays held otherwise.
    send.noteHash(hash)
    const userOperationsAfter = await readUserOperationCount(prelude.account)
    state.evidence.userOperations = { before: userOperationsBefore, after: userOperationsAfter }
    if (userOperationsAfter === null) throw new CheckError('user-operations', 'the wallet user operation count cannot be read after the send')
    if (userOperationsAfter !== userOperationsBefore + 1) {
      throw new CheckError('user-operations', `the wallet user operation count rose by ${userOperationsAfter - userOperationsBefore}, not by one`)
    }
  }
  if (productionTarget()) await checkSponsoredChain(prelude, hash, depositAddress)
  else if (selectedAsset().symbol === 'ETH') await checkEthChain(prelude, hash, depositAddress, nonceBefore)
  else await checkChain(prelude, hash, depositAddress, nonceBefore)
  if (flow2.code !== 0) throw new CheckError('flow-2', 'flow 2 failed after send-confirm', state.failedStep)
  const chainHash = productionTarget() ? state.evidence.hash : hash
  const deadline = Math.min(state.runDeadline, Date.now() + options.follow * 60_000)
  const booked = await followBackend(session, chainHash, deadline)
  const sale = await assertModuleStatus(booked, session, chainHash)
  await captureEvidence(session, chainHash, sale, proofDeadline())
  await assertClosed(prelude)
  const explorerName = explorerShotName(chainHash)
  const bookingName = bookingShotName(sale.uid, session)
  const flowShots = saleFlowShots()
  assertCapturedShots(flowShots, explorerName, bookingName)
}

function measuredRecord () {
  const evidence = state.evidence
  const body = {}
  for (const key of recordFields()) {
    if (key === 'date') body.date = new Date().toISOString()
    else if (key === 'backendReads') body.backendReads = state.backendReads
    else if (key === 'backendReadRetries') body.backendReadRetries = state.backendReadRetries
    else if (key === 'rpcReadRetries') body.rpcReadRetries = state.rpcReadRetries
    else if (key === 'explorerReloads') body.explorerReloads = state.explorerReloads
    else if (key === 'bookingReloads') body.bookingReloads = state.bookingReloads
    else if (key === 'maestroStepRetries') body.maestroStepRetries = 0
    else if (key === 'screenshots') {
      if (state.screenshots.length || evidence.screenshots) body.screenshots = evidence.screenshots || state.screenshots
    } else if (evidence[key] !== undefined) body[key] = evidence[key]
  }
  if (state.options.send) body.command = state.command
  if (state.failedStep !== undefined) body.failedStep = state.failedStep
  return body
}

function assertRejectedPass (body) {
  const asset = selectedAsset()
  if (body.walletConfirmations !== 0) throw new CheckError('wallet-confirmations', 'walletConfirmations is not 0')
  if (body.walletStateCleared !== true) throw new CheckError('cleanup', 'wallet state was not cleared')
  if (body.asset !== asset.symbol || body.mode !== 'rejected') throw new CheckError('record', 'asset or mode is wrong')
  if (!body.nonce || body.nonce.before !== body.nonce.after || body.nonce.pendingAfter !== body.nonce.after) {
    throw new CheckError('nonce', 'nonce changed')
  }
  if (productionTarget() && (typeof body.nonce.entryPointBefore !== 'string' || body.nonce.entryPointBefore !== body.nonce.entryPointAfter)) {
    throw new CheckError('nonce', 'EntryPoint nonce changed or was not read')
  }
  if (productionTarget() && (!Number.isSafeInteger(body.nonce.walletUserOperationsBefore) || body.nonce.walletUserOperationsBefore !== body.nonce.walletUserOperationsAfter)) {
    throw new CheckError('user-operations', 'the wallet user operation count changed or was not read')
  }
  const balanceCount = !productionTarget() && asset.symbol === 'ETH' ? 2 : 3
  if (!Array.isArray(body.balances) || body.balances.length !== balanceCount || body.balances.some(row => !row || row.before !== row.after)) {
    throw new CheckError('record', 'balances are incomplete or changed')
  }
  if (!body.observation || !Number.isSafeInteger(body.observation.fromBlock) || !Number.isSafeInteger(body.observation.toBlock) || body.observation.minutes !== state.options.follow) {
    throw new CheckError('record', 'observation is incomplete')
  }
  if (!body.backend || body.backend.newSaleRows !== 0 || typeof body.backend.baselineRows !== 'number') {
    throw new CheckError('backend-no-sale', 'backend observation is wrong')
  }
  for (const key of REJECT_ABSENT) {
    if (body[key] !== undefined) throw new CheckError('record', `unexpected ${key}`)
  }
  const names = Array.isArray(body.screenshots) ? body.screenshots.map(item => item && item.file) : []
  const expectedShots = rejectFlowShots()
  if (names.length !== expectedShots.length || expectedShots.some((name, index) => names[index] !== name)) {
    throw new CheckError('screenshots', 'screenshot set changed')
  }
}

function assertSaleRehearsalPass (body) {
  for (const key of SALE_REHEARSAL_RECORD_FIELDS) {
    if (body[key] === undefined) throw new CheckError('record', `missing ${key}`)
  }
  if (body.rehearsal !== true) throw new CheckError('record', 'rehearsal is not true')
  if (body.result !== 'rehearsal-pass') throw new CheckError('record', 'result is not rehearsal-pass')
  if (body.humanStep !== undefined) throw new CheckError('record', 'humanStep is present')
  if (body.dirty !== false) throw new CheckError('dirty-tree', 'the module tree is not clean')
  const asset = selectedAsset()
  if (body.asset !== asset.symbol || body.mode !== 'sale') throw new CheckError('record', 'asset or mode is wrong')
  if (body.rehearsedTransaction !== state.options.rehearseUserOp) throw new CheckError('record', 'rehearsedTransaction is wrong')
  if (body.userOperationHash !== state.options.rehearseUserOp) throw new CheckError('record', 'userOperationHash is wrong')
  if (body.amountSource !== 'chain transfer log') throw new CheckError('record', 'amountSource is wrong')
  if (body.baselineSource !== BASELINE_SOURCE) throw new CheckError('record', 'baselineSource is wrong')
  if (body.ibanCountryAndClearing !== PRODUCTION_IBAN_LABEL) throw new CheckError('record', 'iban label changed')
  if (body.feePaidBy !== 'paymaster') throw new CheckError('record', 'feePaidBy is not paymaster')
  let paymaster
  try {
    paymaster = getAddress(body.paymaster)
  } catch {
    throw new CheckError('userop-event', 'paymaster is not an address')
  }
  if (paymaster === getAddress('0x0000000000000000000000000000000000000000')) {
    throw new CheckError('userop-event', 'paymaster is zero')
  }
  if (String(body.paymaster).toLowerCase() === String(body.account).toLowerCase()) {
    throw new CheckError('userop-event', 'paymaster is the account')
  }
  const pol = Array.isArray(body.balances)
    ? body.balances.filter(row => row && row.asset === 'POL' && row.address === body.account)
    : []
  if (pol.length !== 1 || pol[0].before !== pol[0].after) {
    throw new CheckError('balance-account-pol', 'account POL balance changed')
  }
  if (!body.backend || (body.backend.state !== 'PayoutInProgress' && body.backend.state !== 'Completed')) {
    throw new CheckError('backend-state', 'backend state is not booked')
  }
  if (body.backend.uid == null || body.backend.uid === '') throw new CheckError('backend-shape', 'backend uid is missing')
  const expectedStatus = body.backend.state === 'Completed' ? 'completed' : 'in_progress'
  if (!body.moduleStatus || body.moduleStatus.cryptoAsset !== asset.symbol || body.moduleStatus.fiatCurrency !== 'EUR' || body.moduleStatus.status !== expectedStatus) {
    throw new CheckError('module-status', 'module status does not match the sale')
  }
  const skipped = body.notRehearsed
  if (!Array.isArray(skipped) || skipped.length !== SALE_NOT_REHEARSED.length || SALE_NOT_REHEARSED.some((name, index) => skipped[index] !== name)) {
    throw new CheckError('record', 'notRehearsed is wrong')
  }
  const names = Array.isArray(body.screenshots) ? body.screenshots.map(item => item && item.file) : []
  const expectedNames = [explorerShotName(body.hash), bookingShotName(body.backend.uid, state.session)]
  if (names.length !== expectedNames.length || expectedNames.some((name, index) => names[index] !== name)) {
    throw new CheckError('screenshots', 'screenshot set changed')
  }
}

function assertRehearsalPass (body) {
  if (body.mode === 'sale') {
    assertSaleRehearsalPass(body)
    return
  }
  for (const key of REHEARSAL_RECORD_FIELDS) {
    if (body[key] === undefined) throw new CheckError('record', `missing ${key}`)
  }
  if (body.rehearsal !== true) throw new CheckError('record', 'rehearsal is not true')
  if (body.result !== 'rehearsal-pass') throw new CheckError('record', 'result is not rehearsal-pass')
  if (body.humanStep !== undefined) throw new CheckError('record', 'humanStep is present')
  if (body.dirty !== false) throw new CheckError('dirty-tree', 'the module tree is not clean')
  if (body.asset !== 'USDT' || body.mode !== 'purchase') throw new CheckError('record', 'asset or mode is wrong')
  if (body.rehearsedTransaction !== state.options.rehearseId) throw new CheckError('record', 'rehearsedTransaction is wrong')
  if (body.baselineSource !== BASELINE_SOURCE) throw new CheckError('record', 'baselineSource is wrong')
  if (!body.backend || body.backend.state !== 'Completed') throw new CheckError('backend-state', 'backend state is not Completed')
  const skipped = body.notRehearsed
  if (body.externalTransactionId === null) {
    if (!Array.isArray(skipped) || skipped.length !== 2 || skipped[0] !== 'external-id-match' || skipped[1] !== 'module-status-by-external-id') {
      throw new CheckError('record', 'notRehearsed is wrong')
    }
    if (!body.moduleStatus || body.moduleStatus.byExternalId !== null) {
      throw new CheckError('module-status', 'module status by external id ran')
    }
  } else {
    if (!Array.isArray(skipped) || skipped.length !== 1 || skipped[0] !== 'external-id-match') {
      throw new CheckError('record', 'notRehearsed is wrong')
    }
    if (!purchaseDetailIsCompleted(body.moduleStatus?.byExternalId)) {
      throw new CheckError('module-status', 'module status does not match the purchase')
    }
  }
  if (!purchaseDetailIsCompleted(body.moduleStatus?.byUid)) {
    throw new CheckError('module-status', 'module status does not match the purchase')
  }
  const names = Array.isArray(body.screenshots) ? body.screenshots.map(item => item && item.file) : []
  const expectedNames = [explorerShotName(body.hash), bookingShotName(body.backend.uid, state.session)]
  if (names.length !== expectedNames.length || expectedNames.some((name, index) => names[index] !== name)) {
    throw new CheckError('screenshots', 'screenshot set changed')
  }
}

function assertPurchasePass (body) {
  if (body.walletStateCleared !== true) throw new CheckError('cleanup', 'wallet state was not cleared')
  if (body.asset !== selectedAsset().symbol || body.mode !== 'purchase') throw new CheckError('record', 'asset or mode is wrong')
  if (body.baselineSource !== PURCHASE_BASELINE_SOURCE) throw new CheckError('record', 'baselineSource is wrong')
  if (body.humanStep !== 'bank transfer by the account holder') throw new CheckError('record', 'humanStep is wrong')
  if (!body.backend || body.backend.state !== 'Completed') throw new CheckError('backend-state', 'backend state is not Completed')
  if (body.backend.externalTransactionId !== body.externalTransactionId) {
    throw new CheckError('backend-match', 'externalTransactionId does not match')
  }
  if (!purchaseDetailIsCompleted(body.moduleStatus?.byExternalId) || !purchaseDetailIsCompleted(body.moduleStatus?.byUid)) {
    throw new CheckError('module-status', 'module status does not match the purchase')
  }
  const names = Array.isArray(body.screenshots) ? body.screenshots.map(item => item && item.file) : []
  const expectedNames = [...BUY_FLOW_SHOTS, explorerShotName(body.hash), bookingShotName(body.backend.uid, state.session)]
  if (names.length !== expectedNames.length || expectedNames.some((name, index) => names[index] !== name)) {
    throw new CheckError('screenshots', 'screenshot set changed')
  }
}

function assertPass (body) {
  for (const key of recordFields()) {
    if (body[key] === undefined) throw new CheckError('record', `missing ${key}`)
  }
  if (body.dirty !== false) throw new CheckError('dirty-tree', 'the module tree is not clean')
  if (body.walletInterface !== WALLET_INTERFACE) throw new CheckError('record', 'walletInterface changed')
  const ibanLabel = productionTarget() ? PRODUCTION_IBAN_LABEL : IBAN_LABEL
  if (body.ibanCountryAndClearing !== ibanLabel) throw new CheckError('record', 'iban label changed')
  if (productionTarget() && body.mode === 'sale' && body.feePaidBy !== 'paymaster') throw new CheckError('record', 'feePaidBy is not paymaster')
  if (productionTarget() && body.mode === 'sale' && String(body.paymaster).toLowerCase() === String(body.account).toLowerCase()) {
    throw new CheckError('userop-event', 'paymaster is the account')
  }
  if (body.mode === 'rejected') {
    assertRejectedPass(body)
    return
  }
  if (body.mode === 'purchase') {
    assertPurchasePass(body)
    return
  }
  if (body.walletConfirmations !== 1) throw new CheckError('wallet-confirmations', 'walletConfirmations is not 1')
  if (productionTarget() && (!Number.isSafeInteger(body.userOperations?.before) || body.userOperations.after !== body.userOperations.before + 1)) {
    throw new CheckError('user-operations', 'the wallet user operation count did not rise by exactly one')
  }
  if (body.walletStateCleared !== true) throw new CheckError('cleanup', 'wallet state was not cleared')
  const asset = selectedAsset()
  if (body.asset !== asset.symbol || body.mode !== 'sale') throw new CheckError('record', 'asset or mode is wrong')
  const expectedStatus = body.backend.state === 'Completed' ? 'completed' : 'in_progress'
  if (!bookedStates().includes(body.backend.state)) {
    throw new CheckError(productionTarget() ? 'booking-incomplete' : 'module-status', 'backend state is not a passing booking state')
  }
  if (!body.moduleStatus || body.moduleStatus.cryptoAsset !== asset.symbol || body.moduleStatus.fiatCurrency !== 'EUR' || body.moduleStatus.status !== expectedStatus) {
    throw new CheckError('module-status', 'module status does not match the sale')
  }
  const names = Array.isArray(body.screenshots) ? body.screenshots.map(item => item && item.file) : []
  const expectedNames = [...saleFlowShots(), explorerShotName(body.hash), bookingShotName(body.backend.uid, state.session)]
  if (names.length !== expectedNames.length || expectedNames.some((name, index) => names[index] !== name)) {
    throw new CheckError('screenshots', 'screenshot set changed')
  }
}

function recordLine (body) {
  const line = redact(JSON.stringify(body)) + '\n'
  if (state.secrets.some(secret => secret.length >= 16 && line.includes(secret))) {
    throw new CheckError('record', 'record redaction failed')
  }
  return line
}

async function writeRecord (body) {
  const passing = body.result === 'pass' || body.result === 'rehearsal-pass'
  if (passing) {
    try {
      assertVisibleIndex()
      if (git(['status', '--porcelain']) !== '' || git(['rev-parse', 'HEAD']) !== body.moduleHead) {
        throw new Error('the module tree changed before writing evidence')
      }
    } catch (error) {
      state.evidence.dirty = true
      throw new CheckError('dirty-tree', error.message)
    }
  }
  const path = state.options.record
  const line = recordLine(body)
  const stage = passing ? join(dirname(path), `.wallet-ui-record-${randomBytes(16).toString('hex')}`) : path
  const file = await open(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
        throw new Error('record is not a private regular file')
      }
      await file.chmod(0o600)
      await file.writeFile(line)
      if (passing) await file.sync()
    } finally {
      await file.close()
    }
    if (passing) linkSync(stage, path)
    if (body.result === 'pass' && state.purchasePending) {
      try {
        send.finishPurchase(state.accountLock)
        state.purchasePending = false
      } catch {
        unlinkSync(path)
        throw new CheckError('account-lock', 'the purchase may still be pending in the account lock')
      }
    }
    state.recordWritten = true
  } finally {
    if (passing) {
      try { unlinkSync(stage) } catch (error) { cleanupWarning(error) }
    }
  }
}

function failureRecord (error) {
  const failedCheck = error instanceof CheckError ? error.failedCheck : 'run'
  const body = measuredRecord()
  if (body.screenshots) body.screenshots = state.screenshots.filter(item => state.copiedShots.has(item))
  body.result = rehearsalMode() ? 'rehearsal-fail' : 'fail'
  body.failedCheck = failedCheck
  if (state.purchasePending) body.purchaseMayBePending = true
  return body
}

async function writeFail (error) {
  if (state.recordWritten || !state.options?.record) return
  try {
    if (!state.failurePromise) {
      state.failurePromise = (async () => {
        await keepFailedShots()
        if (state.recordWritten) return
        state.recordPromise = writeRecord(failureRecord(error))
        await state.recordPromise
      })()
    }
    await state.failurePromise
  } catch (writeError) {
    console.error(`wallet-ui failed: record: ${redact(writeError?.message ?? writeError)}`)
  }
}

function cleanupWarning (error) {
  console.error(`wallet-ui cleanup warning: ${redact(error?.message ?? error).replace(/[\r\n]+/g, ' ')}`)
}

function releaseAccountLock () {
  const lock = state.accountLock
  state.accountLock = null
  send.release(lock)
}

function discardFlowOutputs () {
  let failed = false
  for (const dir of state.flowOutputs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { failed = true }
  }
  if (failed) throw new CheckError('cleanup', 'Maestro output could not be removed')
  state.flowOutputs.length = 0
}

async function discardScreenshotStaging () {
  try { await stopEvidenceScans() } catch (error) { cleanupWarning(error) }
  if (state.shotDir) {
    try { rmSync(state.shotDir, { recursive: true, force: true }) } catch (error) { cleanupWarning(error) }
  }
}

function releaseResources () {
  if (state.releasePromise) return state.releasePromise
  state.releasePromise = (async () => {
    state.seedBytes?.fill(0)
    state.seedBytes = null
    try { discardFlowOutputs() } catch (error) { cleanupWarning(error) }
    await discardScreenshotStaging()
    try {
      if (state.browser) {
        const browser = state.browser
        state.browser = null
        await browser.close()
      }
    } catch (error) { cleanupWarning(error) }
    try {
      if (state.provider) {
        const provider = state.provider
        state.provider = null
        provider.destroy()
      }
    } catch (error) { cleanupWarning(error) }
    try {
      if (state.wdk) {
        const wdk = state.wdk
        state.wdk = null
        await wdk.dispose?.()
      }
    } catch (error) { cleanupWarning(error) }
    try {
      releaseAccountLock()
    } catch (error) { cleanupWarning(error) }
    try { releaseSimulatorLock() } catch (error) { cleanupWarning(error) }
  })()
  return state.releasePromise
}

function activeChildren () {
  return new Set(state.children)
}

function signalGroup (child, signal) {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') cleanupWarning(error)
  }
}

async function signalChildrenAndWait (pending, signal, timeout) {
  if (pending.size === 0) return pending
  const listeners = new Map()
  let timer
  const closed = new Promise(resolve => {
    timer = setTimeout(resolve, timeout)
    for (const subprocess of pending) {
      const { child } = subprocess
      const onClose = () => {
        pending.delete(subprocess)
        if (pending.size === 0) resolve()
      }
      listeners.set(child, onClose)
      child.once('close', onClose)
    }
  })
  try {
    for (const { child } of pending) signalGroup(child, signal)
    await closed
    return pending
  } finally {
    clearTimeout(timer)
    for (const [child, onClose] of listeners) child.off('close', onClose)
  }
}

function warnUnclosedChildren (children) {
  for (const { outDir } of children) {
    cleanupWarning(outDir
      ? `Maestro process group did not close after SIGKILL and may still write to ${JSON.stringify(outDir)}`
      : 'child process did not close after SIGKILL')
  }
}

async function forceSignalExit () {
  console.error('wallet-ui: interrupted during cleanup')
  if (state.flow1Started) console.error('wallet-ui: erase the simulator before the next run')
  const pending = await signalChildrenAndWait(activeChildren(), 'SIGKILL', 5_000)
  await keepFailedShots()
  try { discardFlowOutputs() } catch (error) { cleanupWarning(error) }
  await discardScreenshotStaging()
  warnUnclosedChildren(pending)
  if ((state.purchasePending || state.proofStarted) && !state.recordPromise) {
    discardCopiedShots()
    await writeFail(new CheckError('interrupted', 'received a second signal during evidence collection'))
  }
  try { releaseAccountLock() } catch (error) { cleanupWarning(error) }
  try { releaseSimulatorLock() } catch (error) { cleanupWarning(error) }
  process.exit(state.signalExitCode)
}

function installSignalHandlers () {
  const onSignal = signal => {
    const exitCode = state.purchasePending ? 1 : signal === 'SIGINT' ? 130 : 143
    if (state.interrupted) {
      if (!state.forceExitPromise) state.forceExitPromise = forceSignalExit()
      return
    }
    state.interrupted = true
    state.captureWait.abort()
    state.signalExitCode = exitCode
    state.signalPromise = (async () => {
      try {
        if (state.cleanupPromise) await state.cleanupPromise.catch(cleanupWarning)
        if (state.forceExitPromise) return state.forceExitPromise
        const pending = await signalChildrenAndWait(activeChildren(), 'SIGTERM', 10_000)
        if (pending.size && !state.forceExitPromise) {
          const unclosed = await signalChildrenAndWait(activeChildren(), 'SIGKILL', 5_000)
          if (!state.forceExitPromise) warnUnclosedChildren(unclosed)
        }
      } catch (error) { cleanupWarning(error) }
      if (state.forceExitPromise) return state.forceExitPromise
      try {
        if (state.clipboard) await clearClipboard()
      } catch (error) { cleanupWarning(error) }
      if (state.forceExitPromise) return state.forceExitPromise
      try { await clearWalletState() } catch (error) { cleanupWarning(error) }
      try {
        if (state.recordPromise) await state.recordPromise.catch(() => {})
        if (state.forceExitPromise) return state.forceExitPromise
        if (!state.recordWritten) discardCopiedShots()
        if (state.options?.record && state.flow1Started && !state.recordWritten) await writeFail(new CheckError('interrupted', `received ${signal}`))
      } catch (error) { cleanupWarning(error) }
      if (state.forceExitPromise) return state.forceExitPromise
      try { await releaseResources() } catch (error) { cleanupWarning(error) }
      if (state.forceExitPromise) return state.forceExitPromise
      process.exit(exitCode)
    })()
  }
  process.on('SIGINT', () => onSignal('SIGINT'))
  process.on('SIGTERM', () => onSignal('SIGTERM'))
}

async function main () {
  const args = process.argv.slice(2)
  const options = parseArgs(args)
  const redactedArgs = new Map([
    ['--seed-file', '<seed file>'], ['--record', '<file>'], ['--screenshots', '<dir>'], ['--rpc', '<url>']
  ])
  state.command = args.map((value, index) => redactedArgs.get(args[index - 1]) ?? value)
  state.options = options
  state.udid = options.udid
  if (options.screenshots) prepareScreenshots(options.screenshots)
  if (options.rehearse) assertRecordPath(options.record, options.seedFile, options.screenshots)
  if (options.send) {
    assertRecordPath(options.record, options.seedFile, options.screenshots)
    const reservedShots = options.buy ? BUY_FLOW_SHOTS : options.reject ? REJECT_FLOW_SHOTS : FLOW_SHOTS
    for (const name of reservedShots) {
      try {
        lstatSync(join(options.screenshots, name))
      } catch (error) {
        if (error.code === 'ENOENT') continue
        throw new UsageError('--screenshots cannot be checked')
      }
      throw new UsageError('--screenshots already contains a result from this flow')
    }
  }
  if (options.send || options.rehearse) installSignalHandlers()
  if (options.send) takeSimulatorLock()
  const prelude = await preflight(options)
  if (state.interrupted) await state.signalPromise
  if (!options.send && !options.rehearse) {
    process.stdout.write('wallet-ui preflight ok' + '\n')
    return
  }
  state.shotDir = mkdtempSync(join(tmpdir(), 'wallet-ui-shots-'))
  state.runDeadline = Date.now() + (30 + (options.follow ?? 0)) * 60_000
  // Booking can arrive on the final poll. Leave room for proof reads and their screenshots.
  if (options.send && !options.reject) state.runDeadline += POST_BOOKING_ALLOWANCE
  if (options.rehearse) {
    state.proofStarted = true
    state.evidence = {
      rehearsal: true,
      rehearsedTransaction: options.buy ? options.rehearseId : options.rehearseUserOp,
      moduleHead: prelude.moduleHead,
      dirty: false,
      backendCommitStart: prelude.backendCommitStart,
      account: prelude.account,
      ibanCountryAndClearing: PRODUCTION_IBAN_LABEL,
      asset: 'USDT',
      mode: options.buy ? 'purchase' : 'sale'
    }
    if (!options.buy) {
      state.evidence.userOperationHash = options.rehearseUserOp
      state.evidence.bundlerHost = prelude.bundlerHost
      state.evidence.notRehearsed = SALE_NOT_REHEARSED
    }
  } else {
    state.evidence = {
      moduleHead: prelude.moduleHead,
      dirty: false,
      starterCommit: prelude.build.starterCommit,
      patchSha256: prelude.build.patchSha256,
      mainJsbundleSha256: prelude.build.mainJsbundleSha256,
      maestroVersion: prelude.maestroVersion,
      simulatorRuntime: prelude.simulatorRuntime,
      walletInterface: WALLET_INTERFACE,
      backendCommitStart: prelude.backendCommitStart,
      account: prelude.account,
      ibanCountryAndClearing: productionTarget(options) ? PRODUCTION_IBAN_LABEL : IBAN_LABEL,
      asset: selectedAsset().symbol,
      mode: options.buy ? 'purchase' : options.reject ? 'rejected' : 'sale'
    }
    if (productionTarget(options) && !options.buy) {
      state.evidence.bundlerHost = prelude.bundlerHost
      state.evidence.polBalance = prelude.polBalance.toString()
    }
    if (options.buy) {
      state.evidence.fiatCents = options.fiatCents
      state.evidence.quote = prelude.quote
      state.evidence.humanStep = 'bank transfer by the account holder'
    }
  }
  try {
    if (options.rehearse) {
      if (options.buy) await rehearsePurchase(prelude)
      else await rehearseSale(prelude)
      const body = measuredRecord()
      body.result = 'rehearsal-pass'
      assertRehearsalPass(body)
      await copyShots()
      state.recordPromise = writeRecord(body)
      await state.recordPromise
      process.stdout.write('wallet-ui rehearsal: pass (read-only; not a run)' + '\n')
      return
    }
    for (const scanner of ['tesseract', 'zbarimg']) {
      try {
        if (captureSync(scanner, ['--version']).code !== 0) throw new Error()
      } catch {
        throw new CheckError('screenshots', 'required screenshot scanners are unavailable')
      }
    }
    if (options.buy) await buyAndCheck(prelude)
    else await sendAndCheck(prelude)
    await clearClipboard()
    await clearWalletState()
    assertInstalledBundle(prelude, 'cleanup')
    const body = measuredRecord()
    body.result = 'pass'
    assertPass(body)
    await copyShots()
    if (state.interrupted) await state.signalPromise
    discardFlowOutputs()
    state.recordPromise = writeRecord(body)
    await state.recordPromise
    process.stdout.write((body.mode === 'rejected' ? 'wallet-ui pass: rejected' : `wallet-ui pass: ${body.hash}`) + '\n')
  } catch (error) {
    send.noteError(error)
    if (!state.recordWritten) discardCopiedShots()
    if (state.interrupted) {
      await state.signalPromise
      return
    }
    if (!options.rehearse) {
      if (state.clipboard && !state.clipboardClearAttempted) {
        try {
          await clearClipboard()
        } catch (clipboardError) {
          console.error(`wallet-ui failed: ${redact(clipboardError.message)}`)
        }
      }
      try {
        await clearWalletState()
      } catch (cleanupError) {
        console.error(`wallet-ui failed: ${redact(cleanupError.message)}`)
      }
    }
    if (state.interrupted) {
      await state.signalPromise
      return
    }
    if (state.purchasePending && (error instanceof UsageError || error instanceof NotRunError || error instanceof AccountLockError)) {
      error = new CheckError('purchase-widget', 'purchase verification stopped after the widget flow started')
    }
    if (error instanceof UsageError || error instanceof NotRunError) {
      if (!state.proofStarted) throw error
      error = new CheckError('run', 'proof stopped after confirmation')
    }
    if (state.evidence.dirty === false) {
      try {
        if (git(['status', '--porcelain']) !== '') state.evidence.dirty = true
        assertVisibleIndex()
      } catch (error) {
        if (error instanceof NotRunError) state.evidence.dirty = true
        else delete state.evidence.dirty
      }
    }
    await writeFail(error)
    throw error
  }
}

try {
  await main()
} catch (error) {
  const message = redact(error?.message ?? error)
  const name = error instanceof CheckError ? `${error.failedCheck}: ` : ''
  if (error instanceof UsageError || error instanceof NotRunError || error instanceof AccountLockError) console.error(`wallet-ui: ${message}`)
  else console.error(`wallet-ui failed: ${name}${message}${error?.failedStep ? `; step: ${error.failedStep}` : ''}`)
  if (error instanceof UsageError) process.exitCode = 2
  else if (error instanceof NotRunError || error instanceof AccountLockError) process.exitCode = 3
  else process.exitCode = 1
  if (rehearsalMode() && process.exitCode === 1) {
    process.stdout.write('wallet-ui rehearsal: fail (read-only; not a run)' + '\n')
  }
} finally {
  if (state.interrupted) await state.signalPromise
  await releaseResources()
}
