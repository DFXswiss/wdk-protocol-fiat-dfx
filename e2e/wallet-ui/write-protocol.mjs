// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

// Writes echter-lauf.json version 2 from the passing production records of run-sale.mjs:
// the USDT purchase and sale (required), the POL purchase and sale (optional, together) and any
// number of passing rejections. It checks the records, the working tree, the production API
// version, the Polygon receipts and balances, then scans and copies the screenshots.
// It does not sign in and it does not send.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Interface, getAddress, id, parseUnits } from 'ethers'
import { numberText, parseNumbers } from '../../src/json.js'
import { amountRenderings, assertEvidenceImage, createEvidenceStage, discardEvidenceStage, operationStart, postJsonRpc, readDfxJson, scanEvidenceImage, stopEvidenceScans } from '../dfx-live-io.mjs'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const VERSION_URL = 'https://api.dfx.swiss/version'
const RPC_URL = 'https://polygon-bor-rpc.publicnode.com'
const ARCHIVE_RPC_URL = 'https://polygon.gateway.tenderly.co'
const USDT = '0xc2132D05D31c914a87C6611C10748AEb04B58e8F'
const USDT_BALANCE = new Interface(['function balanceOf(address) view returns (uint256)'])
const ENTRY_POINT = '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108'
const ENTRY_POINT_NONCE = new Interface(['function getNonce(address sender, uint192 key) view returns (uint256 nonce)'])
const USER_OP_EVENT_ABI = 'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)'
const BEFORE_EXECUTION_TOPIC = id('BeforeExecution()')
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
// Polygon's LogTransfer system log for native POL; the same measurement as in run-sale.mjs.
const POL_SYSTEM_ADDRESS = '0x0000000000000000000000000000000000001010'
const LOG_TRANSFER_TOPIC = id('LogTransfer(address,address,address,uint256,uint256,uint256,uint256,uint256)')
const ASSETS = { USDT: { decimals: 6, flag: 'usdt' }, POL: { decimals: 18, flag: 'pol' } }
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const HEX_SHA = /^[0-9a-fA-F]{7,64}$/
const STARTER_SHA = /^[0-9a-f]{40}$/
const HEX_64 = /^[0-9a-fA-F]{64}$/
const TX_HASH = /^0x[0-9a-fA-F]{64}$/
const BASE_UNITS = /^(0|[1-9][0-9]*)$/
const EXTERNAL_ID = /^[A-Za-z0-9._:-]{1,256}$/
const FILE_NAME = /^[A-Za-z0-9._-]+$/
const WALLET_INTERFACE = 'wdk-starter-react-native in the iOS simulator, driven by Maestro'

class CheckError extends Error {
  constructor (check, message) {
    super(message)
    this.check = check
  }
}

const state = { stageDir: '', headDir: '', protocolFile: '', interrupted: false }

function fail (check, message) {
  throw new CheckError(check, message)
}

function git (args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  } catch (error) {
    if (error instanceof CheckError) throw error
    fail('git', 'git failed')
  }
}

function sha256 (bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function readNoFollow (path, check, message) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    return readFileSync(fd)
  } catch (error) {
    if (error instanceof CheckError) throw error
    fail(check, message)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function parseArgs (argv) {
  const single = new Map([
    ['--purchase-record', 'purchaseRecord'],
    ['--purchase-screenshots', 'purchaseScreenshots'],
    ['--sale-record', 'saleRecord'],
    ['--sale-screenshots', 'saleScreenshots'],
    ['--pol-purchase-record', 'polPurchaseRecord'],
    ['--pol-purchase-screenshots', 'polPurchaseScreenshots'],
    ['--pol-sale-record', 'polSaleRecord'],
    ['--pol-sale-screenshots', 'polSaleScreenshots']
  ])
  const options = { rejections: [] }
  const seen = new Set()
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i]
    const value = argv[i + 1]
    if (name === '--rejection-record' || name === '--rejection-screenshots') {
      if (!value || value.startsWith('--')) fail('usage', `Missing value for ${name}`)
      i++
      // Each rejection is one --rejection-record followed by its --rejection-screenshots.
      if (name === '--rejection-record') {
        if (options.rejections.at(-1)?.screenshots === undefined && options.rejections.length > 0) fail('usage', '--rejection-record needs its --rejection-screenshots first')
        options.rejections.push({ record: value })
      } else {
        const last = options.rejections.at(-1)
        if (!last || last.screenshots !== undefined) fail('usage', '--rejection-screenshots must follow its --rejection-record')
        last.screenshots = value
      }
      continue
    }
    if (!single.has(name)) fail('usage', 'Unknown argument')
    if (seen.has(name)) fail('usage', `Duplicate argument: ${name}`)
    seen.add(name)
    if (!value || value.startsWith('--')) fail('usage', `Missing value for ${name}`)
    i++
    options[single.get(name)] = value
  }
  for (const name of ['--purchase-record', '--purchase-screenshots', '--sale-record', '--sale-screenshots']) {
    if (!seen.has(name)) fail('usage', `Required argument missing: ${name}`)
  }
  const pol = ['--pol-purchase-record', '--pol-purchase-screenshots', '--pol-sale-record', '--pol-sale-screenshots']
  const polCount = pol.filter(name => seen.has(name)).length
  if (polCount !== 0 && polCount !== pol.length) fail('usage', 'the POL purchase and sale need all four --pol-* arguments')
  if (options.rejections.some(item => item.screenshots === undefined)) fail('usage', 'every --rejection-record needs --rejection-screenshots')
  return options
}

function readRecord (path, label) {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    fail('records', `${label} record cannot be read`)
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail('records', `${label} record is not a regular file`)
  const bytes = readNoFollow(path, 'records', `${label} record cannot be read`)
  const text = bytes.toString('utf8')
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  if (body.length === 0 || body.includes('\n')) fail('records', `${label} record is not one JSON line`)
  let parsed
  try {
    parsed = JSON.parse(body)
    const exact = parseNumbers(body)
    if (parsed?.backend && typeof parsed.backend === 'object' && !Array.isArray(parsed.backend)) {
      parsed.backend.inputAmount = numberText(exact.backend.inputAmount)
      parsed.backend.outputAmount = numberText(exact.backend.outputAmount)
    }
    if (typeof parsed?.fiatCents === 'number') parsed.fiatCents = numberText(exact.fiatCents)
  } catch {
    fail('records', `${label} record is not JSON`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('records', `${label} record is not an object`)
  return parsed
}

function assertPass (record, mode, label) {
  if (Object.hasOwn(record, 'rehearsal') || record.result !== 'pass') {
    fail('rehearsal', `${label} record is a rehearsal or not a passing run`)
  }
  if (record.mode !== mode) fail('mode', `${label} mode is not ${mode}`)
  if (record.dirty !== false) fail('dirty', `${label} record is not a clean tree`)
  if (record.walletInterface !== WALLET_INTERFACE) fail('identity', `${label} wallet interface does not match the patched starter`)
  if (record.maestroStepRetries !== 0) fail('maestro-retries', `${label} maestroStepRetries is not 0`)
  if (!Number.isSafeInteger(record.rpcReadRetries) || record.rpcReadRetries < 0) fail(label, 'rpcReadRetries is not a count')
  if (!Number.isSafeInteger(record.backendReadRetries) || record.backendReadRetries < 0) fail(label, 'backendReadRetries is not a count')
  if (mode !== 'rejected') {
    for (const key of ['explorerReloads', 'bookingReloads']) {
      if (!Number.isSafeInteger(record[key]) || record[key] < 0 || record[key] > 2) fail(label, `${key} is not a valid reload count`)
    }
  }
  if (!Number.isSafeInteger(record.rpcReadRetries + record.backendReadRetries)) fail(label, 'read retry count is too large')
}

function recordedCommand (args, mode, amount, asset) {
  if (!Array.isArray(args)) fail('command', 'record has no argument list')
  const switches = new Set(['--buy', '--send', '--confirm', '--reject'])
  const privateValues = new Map([
    ['--seed-file', '<seed file>'], ['--record', '<file>'], ['--screenshots', '<dir>'], ['--rpc', '<url>']
  ])
  const decimals = ASSETS[asset].decimals
  const publicValues = new Map([
    ['--target', /^production-polygon$/], ['--asset', /^(?:usdt|pol)$/], ['--udid', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i],
    ['--follow', /^[1-9]\d*$/], ['--fiat-cents', /^[1-9]\d*$/], ['--amount', new RegExp(`^(?:0|[1-9]\\d*)(?:\\.\\d{1,${decimals}})?$`)]
  ])
  const clean = []
  const seen = new Set()
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (seen.has(flag)) fail('command', 'recorded argument is duplicated')
    seen.add(flag)
    if (switches.has(flag)) {
      clean.push(flag)
      continue
    }
    const value = args[++i]
    if (typeof value !== 'string' || !value || value.startsWith('--') || /[\r\n]/.test(value)) {
      fail('command', 'recorded argument is malformed')
    }
    if (flag === '--follow' && Number(value) > 240) fail('command', '--follow must be from 1 to 240')
    if ((flag === '--fiat-cents' && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || BigInt(value) !== amount)) ||
        (flag === '--amount' && amountInUnits(value, decimals) !== amount)) {
      fail('command', `${flag} differs from the verified amount`)
    }
    if (flag === '--asset' && value !== ASSETS[asset].flag) fail('command', '--asset differs from the record asset')
    if (flag === '--rpc' && value !== privateValues.get(flag)) {
      const protocol = URL.canParse(value) && new URL(value).protocol
      if (protocol !== 'http:' && protocol !== 'https:') fail('command', '--rpc must use HTTP or HTTPS')
    }
    if (privateValues.has(flag)) clean.push(flag, privateValues.get(flag))
    else if (publicValues.get(flag)?.test(value)) clean.push(flag, value)
    else fail('command', 'recorded argument is not recognized')
  }
  // run-sale.mjs defaults --asset to usdt; a POL record must name it.
  if (asset === 'POL' && !seen.has('--asset')) fail('command', 'a POL record must name --asset pol')
  const required = ['--target', '--send', '--seed-file', '--udid', '--follow', '--screenshots', '--record']
  const forbidden = []
  if (mode === 'purchase') {
    required.push('--buy', '--confirm', '--fiat-cents')
    forbidden.push('--amount', '--reject')
  } else if (mode === 'sale') {
    required.push('--confirm', '--amount')
    forbidden.push('--buy', '--fiat-cents', '--reject')
  } else {
    required.push('--reject', '--amount')
    forbidden.push('--buy', '--fiat-cents', '--confirm')
  }
  if (required.some(flag => !seen.has(flag)) || forbidden.some(flag => seen.has(flag))) {
    fail('command', 'recorded arguments do not match the run mode')
  }
  return `node wallet-ui/run-sale.mjs ${clean.join(' ')}`
}

// The --amount text of a recorded sale or rejection command; recordedCommand checks it against the amount.
function recordedAmount (args, label) {
  const index = Array.isArray(args) ? args.indexOf('--amount') : -1
  const text = index === -1 ? undefined : args[index + 1]
  if (typeof text !== 'string' || text === '') fail(label, 'record has no recorded --amount')
  return text
}

function assertBackendHash (value, hash, field) {
  if (typeof value !== 'string' || !TX_HASH.test(value) || value.toLowerCase() !== hash.toLowerCase()) {
    fail('backend', `${field} does not match the transaction hash`)
  }
}

function requireHex (value, pattern, check, message) {
  if (typeof value !== 'string' || !pattern.test(value)) fail(check, message)
  return value
}

function requireAddress (value, check, message) {
  if (typeof value !== 'string') fail(check, message)
  try {
    return getAddress(value)
  } catch (error) {
    if (error instanceof CheckError) throw error
    fail(check, message)
  }
}

function sameAddress (left, right) {
  try {
    return getAddress(left) === getAddress(right)
  } catch {
    return false
  }
}

function isZeroAddress (address) {
  return sameAddress(address, '0x0000000000000000000000000000000000000000')
}

// Same acceptance rule and decimal conversion as run-sale.mjs.
function amountInUnits (text, decimals) {
  const match = typeof text === 'string' && /^(\d+)(?:\.(\d+))?(?![\s\S])/.exec(text)
  if (!match || (match[2]?.length ?? 0) > decimals) return null
  return parseUnits(text, decimals)
}

// Backend Util.roundReadable → roundByPrecision(amount, 5), ROUND_HALF_UP, at the asset's decimals.
// Same rule as roundedSaleBase in run-sale.mjs.
function roundedBase (base, decimals) {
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

// Same rendering as assetDecimal in run-sale.mjs.
function assetDecimal (base, decimals) {
  const scale = 10n ** BigInt(decimals)
  const whole = base / scale
  const frac = (base % scale).toString().padStart(decimals, '0').replace(/0+$/, '')
  return frac === '' ? whole.toString() : `${whole}.${frac}`
}

function requireHash (value, check, message = 'hash is not a 32-byte transaction hash') {
  return requireHex(value, TX_HASH, check, message)
}

function requireBlock (value, check) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail(check, 'block is not a block number')
  return value
}

function baseUnits (value, check, message) {
  if (typeof value !== 'string' || !BASE_UNITS.test(value)) fail(check, message)
  return value
}

function requireTime (value, label) {
  if (typeof value !== 'string') fail('order', `${label} date is missing`)
  const time = Date.parse(value)
  if (!Number.isFinite(time)) fail('order', `${label} date is not a time`)
  return time
}

function plainId (value, check) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value === 'string' && value !== '') return value
  fail(check, 'backend id is not a plain value')
}

function uidText (value, check) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(text)) fail(check, 'backend uid is empty')
  return text
}

function recordAsset (record, label) {
  if (!Object.hasOwn(ASSETS, record.asset)) fail(label, 'asset is not USDT or POL')
  return record.asset
}

function balanceRow (record, asset, account, check) {
  if (!Array.isArray(record.balances)) fail(check, 'balances are missing')
  const rows = record.balances.filter(row => {
    return row && row.asset === asset && typeof row.address === 'string' && sameAddress(row.address, account)
  })
  if (rows.length !== 1) fail(check, `found ${rows.length} ${asset} balance rows for ${account}`)
  return {
    before: baseUnits(rows[0].before, check, `${asset} balance before is not base units`),
    after: baseUnits(rows[0].after, check, `${asset} balance after is not base units`)
  }
}

// Fields every leg shares: identity, build, backend and tree.
function commonFields (record, label) {
  const account = requireAddress(record.account, 'identity', `${label} account is not an address`)
  if (isZeroAddress(account)) fail('identity', `${label} account is zero`)
  const starterCommit = requireHex(record.starterCommit, STARTER_SHA, 'identity', `${label} starter commit is not a full sha`)
  if (starterCommit !== readPinnedStarterCommit()) fail('identity', `${label} starter commit is not the pinned commit`)
  const backendCommitStart = requireHex(record.backendCommitStart, HEX_SHA, 'backend-version', `${label} backend commit is not hex`)
  const backendCommitEnd = requireHex(record.backendCommitEnd, HEX_SHA, 'backend-version', `${label} backend commit is not hex`)
  if (backendCommitStart !== backendCommitEnd) fail('backend-version', `${label} backend commit changed during the run`)
  return {
    label,
    moduleHead: requireHex(record.moduleHead, HEX_SHA, 'module-head', `${label} module head is not a full sha`),
    account,
    starterCommit,
    patchSha256: requireHex(record.patchSha256, HEX_64, 'identity', `${label} patch digest is not hex`),
    mainJsbundleSha256: requireHex(record.mainJsbundleSha256, HEX_64, 'identity', `${label} bundle digest is not hex`),
    backendCommit: backendCommitStart,
    date: requireTime(record.date, label),
    stepRetries: record.maestroStepRetries,
    readRetries: record.rpcReadRetries + record.backendReadRetries,
    screenshots: record.screenshots
  }
}

function assertPurchase (record, label) {
  assertPass(record, 'purchase', label)
  const asset = recordAsset(record, label)
  const { decimals } = ASSETS[asset]
  const common = commonFields(record, label)
  const hash = requireHash(record.hash, label).toLowerCase()
  const block = requireBlock(record.block, label)
  const payoutFrom = requireAddress(record.payoutFrom, label, 'payoutFrom is not an address')
  if (isZeroAddress(payoutFrom) || payoutFrom === common.account) fail(label, 'payoutFrom is zero or the account')
  const value = baseUnits(record.value, label, 'purchase value is not base units')
  if (BigInt(value) <= 0n) fail(label, 'purchase value is not greater than 0')
  const fiatCents = BigInt(baseUnits(record.fiatCents, label, 'fiatCents is not an integer'))
  if (fiatCents <= 0n || fiatCents > BigInt(Number.MAX_SAFE_INTEGER)) fail(label, 'fiatCents is not a positive safe integer')
  // The quote is the estimate from before payment. It is not the settled transfer.
  const quote = record.quote
  if (!quote || typeof quote !== 'object' || Array.isArray(quote)) fail(label, 'quote is missing')
  if (quote.fiatAmount !== fiatCents.toString()) fail(label, 'quote fiatAmount is not the fiat amount')
  if (typeof quote.rate !== 'string' || quote.rate === '') fail(label, 'quote rate is not a non-empty string')
  const estimated = baseUnits(quote.estimatedCryptoBase, label, 'quote estimate is not base units')
  if (BigInt(estimated) <= 0n) fail(label, 'quote estimate is not greater than 0')
  if (quote.estimatedCrypto !== assetDecimal(BigInt(estimated), decimals)) fail(label, 'quote estimate does not match its base units')
  baseUnits(quote.fee, label, 'quote fee is not base units')
  const backend = record.backend
  if (!backend || typeof backend !== 'object' || Array.isArray(backend)) fail(label, 'backend is missing')
  assertBackendHash(backend.outputTxId, hash, 'outputTxId')
  if (backend.state !== 'Completed') fail(label, 'backend state is not Completed')
  if (backend.outputAsset !== asset) fail(label, `outputAsset is not ${asset}`)
  if (amountInUnits(backend.inputAmount, 2) !== fiatCents) fail(label, 'inputAmount is not the fiat amount')
  const scaledOutput = amountInUnits(backend.outputAmount, decimals)
  if (scaledOutput === null || scaledOutput <= 0n || roundedBase(BigInt(value), decimals) !== scaledOutput) {
    fail(label, 'purchase value does not match outputAmount')
  }
  const externalId = typeof record.externalTransactionId === 'string' ? record.externalTransactionId : ''
  if (!EXTERNAL_ID.test(externalId) || externalId !== backend.externalTransactionId) {
    fail(label, 'externalTransactionId does not match the backend record')
  }
  const moduleLeg = status => status && typeof status === 'object' && !Array.isArray(status) &&
    status.cryptoAsset === asset && status.fiatCurrency === 'EUR' && status.status === 'completed'
  const status = record.moduleStatus
  if (!status || typeof status !== 'object' || !moduleLeg(status.byExternalId) || !moduleLeg(status.byUid)) {
    fail(label, 'module status is not completed')
  }
  const balances = { USDT: balanceRow(record, 'USDT', common.account, label), POL: balanceRow(record, 'POL', common.account, label) }
  for (const [name, row] of Object.entries(balances)) {
    const expected = name === asset ? BigInt(value) : 0n
    if (BigInt(row.after) - BigInt(row.before) !== expected) {
      fail(label, name === asset ? `${name} balance change is not the purchase value` : `${name} balance changed`)
    }
  }
  return {
    ...common,
    kind: 'purchase',
    asset,
    hash,
    block,
    payoutFrom,
    value,
    externalId,
    balances,
    id: plainId(backend.id, label),
    uid: uidText(backend.uid, label),
    command: recordedCommand(record.command, 'purchase', fiatCents, asset)
  }
}

function assertSale (record, label) {
  assertPass(record, 'sale', label)
  const asset = recordAsset(record, label)
  const { decimals } = ASSETS[asset]
  const common = commonFields(record, label)
  const hash = requireHash(record.hash, label).toLowerCase()
  const userOperationHash = requireHash(record.userOperationHash, label, 'userOperationHash is not a 32-byte hash')
  const block = requireBlock(record.block, label)
  const paymaster = requireAddress(record.paymaster, label, 'paymaster is not an address')
  if (isZeroAddress(paymaster) || paymaster === common.account) fail(label, 'paymaster is zero or the account')
  const depositAddress = requireAddress(record.depositAddress, label, 'depositAddress is not an address')
  if (isZeroAddress(depositAddress) || depositAddress === common.account) fail(label, 'depositAddress is zero or the sending account')
  if (!sameAddress(record.apiDepositAddress, depositAddress)) fail(label, 'API deposit address does not match the deposit address')
  if (typeof record.sellRouteId !== 'string' || !/^[1-9]\d*(?![\s\S])/.test(record.sellRouteId)) fail(label, 'sell route id is missing or invalid')
  if (record.feePaidBy !== 'paymaster') fail(label, 'feePaidBy is not paymaster')
  if (record.walletConfirmations !== 1) fail(label, 'walletConfirmations is not 1')
  const operations = record.userOperations
  if (!operations || !Number.isSafeInteger(operations.before) || operations.before < 0 || operations.after !== operations.before + 1) {
    fail(label, 'the wallet user operation count did not rise by exactly one')
  }
  const backend = record.backend
  if (!backend || typeof backend !== 'object' || Array.isArray(backend)) fail(label, 'backend is missing')
  assertBackendHash(backend.inputTxId, hash, 'inputTxId')
  // The outputTxId of a sale is the private bank reference of the payout; the runner never records it.
  if (Object.hasOwn(backend, 'outputTxId') || Object.hasOwn(backend, 'outputTxUrl')) fail(label, 'backend carries the payout reference')
  // Production books a sale to Completed; PayoutInProgress is not a finished production sale.
  if (backend.state !== 'Completed') fail(label, 'backend state is not Completed')
  if (backend.outputDate != null && (typeof backend.outputDate !== 'string' || !Number.isFinite(Date.parse(backend.outputDate)))) {
    fail(label, 'outputDate is not a date')
  }
  const outputAmount = amountInUnits(backend.outputAmount, 2)
  if (outputAmount === null || outputAmount <= 0n) fail(label, 'outputAmount is not a positive EUR amount with at most two decimal places')
  if (backend.outputAsset !== 'EUR') fail(label, 'outputAsset is not EUR')
  const moduleStatus = record.moduleStatus
  if (!moduleStatus || typeof moduleStatus !== 'object' || Array.isArray(moduleStatus) || moduleStatus.status !== 'completed' ||
    moduleStatus.cryptoAsset !== asset || moduleStatus.fiatCurrency !== 'EUR') {
    fail(label, 'module status does not match the sale')
  }
  const balances = { USDT: balanceRow(record, 'USDT', common.account, label), POL: balanceRow(record, 'POL', common.account, label) }
  const sold = BigInt(balances[asset].before) - BigInt(balances[asset].after)
  if (sold <= 0n) fail(label, `sale ${asset} balance did not fall`)
  const other = asset === 'USDT' ? 'POL' : 'USDT'
  if (balances[other].before !== balances[other].after) fail(label, `${other} balance changed`)
  if (amountInUnits(backend.inputAmount, decimals) !== roundedBase(sold, decimals)) fail(label, 'inputAmount does not match the sold balance')
  const deposit = balanceRow(record, asset, depositAddress, label)
  if (BigInt(deposit.after) - BigInt(deposit.before) !== sold) fail(label, `deposit ${asset} balance did not rise by the sale amount`)
  return {
    ...common,
    kind: 'sale',
    asset,
    hash,
    block,
    userOperationHash,
    paymaster,
    depositAddress,
    deposit,
    sold,
    balances,
    state: backend.state,
    outputDate: backend.outputDate ?? null,
    id: plainId(backend.id, label),
    uid: uidText(backend.uid, label),
    amountText: recordedAmount(record.command, label),
    command: recordedCommand(record.command, 'sale', sold, asset)
  }
}

function assertRejection (record, label) {
  assertPass(record, 'rejected', label)
  const asset = recordAsset(record, label)
  const { decimals } = ASSETS[asset]
  const common = commonFields(record, label)
  if (record.walletConfirmations !== 0) fail(label, 'walletConfirmations is not 0')
  for (const key of ['hash', 'block', 'userOperationHash', 'moduleStatus']) {
    if (record[key] !== undefined) fail(label, `a rejection has no ${key}`)
  }
  const depositAddress = requireAddress(record.depositAddress, label, 'depositAddress is not an address')
  if (isZeroAddress(depositAddress) || depositAddress === common.account) fail(label, 'depositAddress is zero or the sending account')
  const nonce = record.nonce
  if (!nonce || typeof nonce !== 'object' || ![nonce.before, nonce.after, nonce.pendingAfter, nonce.entryPointBefore, nonce.entryPointAfter].every(value => typeof value === 'string' && BASE_UNITS.test(value))) {
    fail(label, 'nonces are incomplete')
  }
  if (nonce.before !== nonce.after || nonce.pendingAfter !== nonce.after) fail(label, 'account nonce changed')
  if (nonce.entryPointBefore !== nonce.entryPointAfter) fail(label, 'EntryPoint nonce changed')
  if (!Number.isSafeInteger(nonce.walletUserOperationsBefore) || nonce.walletUserOperationsBefore < 0 ||
    nonce.walletUserOperationsBefore !== nonce.walletUserOperationsAfter) fail(label, 'the wallet user operation count changed or was not read')
  const observation = record.observation
  if (!observation || !Number.isSafeInteger(observation.fromBlock) || !Number.isSafeInteger(observation.toBlock) ||
    observation.fromBlock < 1 || observation.toBlock < observation.fromBlock || !Number.isSafeInteger(observation.minutes) || observation.minutes < 1) {
    fail(label, 'observation is incomplete')
  }
  if (!record.backend || record.backend.newSaleRows !== 0 || !Number.isSafeInteger(record.backend.baselineRows)) fail(label, 'backend shows a new sale')
  const balances = { USDT: balanceRow(record, 'USDT', common.account, label), POL: balanceRow(record, 'POL', common.account, label) }
  const deposit = balanceRow(record, asset, depositAddress, label)
  if (!Array.isArray(record.balances) || record.balances.length !== 3) fail(label, 'a rejection records three balances')
  for (const row of [balances.USDT, balances.POL, deposit]) {
    if (row.before !== row.after) fail(label, 'a balance changed during the rejection')
  }
  // The recorded --amount is the transfer that was left on the review screen.
  const amountText = recordedAmount(record.command, label)
  const amount = amountInUnits(amountText, decimals)
  if (amount === null || amount <= 0n) fail(label, 'rejection has no recorded --amount')
  return {
    ...common,
    kind: 'rejection',
    asset,
    amountText,
    depositAddress,
    deposit,
    balances,
    nonce,
    observation,
    command: recordedCommand(record.command, 'rejected', amount, asset)
  }
}

function assertShared (legs) {
  const first = legs[0]
  for (const leg of legs.slice(1)) {
    if (leg.account !== first.account) fail('identity', `${leg.label}: accounts differ`)
    if (leg.starterCommit !== first.starterCommit) fail('identity', `${leg.label}: starter commits differ`)
    if (leg.patchSha256 !== first.patchSha256) fail('identity', `${leg.label}: patch digests differ`)
    // One starter build for every leg: the installed bundle digest is the build's identity.
    if (leg.mainJsbundleSha256 !== first.mainJsbundleSha256) fail('identity', `${leg.label}: starter builds differ`)
    if (leg.moduleHead !== first.moduleHead) fail('module-head', `${leg.label}: module heads differ`)
    if (leg.backendCommit !== first.backendCommit) fail('backend-version', `${leg.label}: backend commit differs between the runs`)
  }
}

async function readBackendCommit () {
  let response
  try {
    response = await fetch(VERSION_URL, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
  } catch {
    fail('backend-version', 'version unreachable')
  }
  if (!response.ok) fail('backend-version', `version returned HTTP ${response.status}`)
  let body
  try {
    body = await readDfxJson(response)
  } catch {
    fail('backend-version', 'version returned no JSON')
  }
  if (body?.upstreams !== undefined) {
    const backend = body.upstreams && typeof body.upstreams === 'object' && !Array.isArray(body.upstreams)
      ? body.upstreams.backend
      : undefined
    if (!backend || typeof backend !== 'object' || Array.isArray(backend) || backend.status !== 'up' ||
      typeof backend.commit !== 'string' || !HEX_SHA.test(backend.commit)) {
      fail('backend-version', 'version has no backend commit')
    }
    return backend.commit
  }
  if (typeof body?.commit !== 'string' || !HEX_SHA.test(body.commit)) fail('backend-version', 'version has no backend commit')
  return body.commit
}

async function assertBackend (expected) {
  const commit = await readBackendCommit()
  if (commit !== expected) fail('backend-version', 'version commit differs from the records')
}

function assertTree (expectedHead) {
  const head = git(['rev-parse', 'HEAD'])
  if (head !== expectedHead) fail('module-head', 'module head is not HEAD')
  if (git(['status', '--porcelain']) !== '') fail('clean-tree', 'the module tree is not clean')
  if (git(['ls-files', '-v', '-z']).split('\0').some(entry => /^[Sa-z] /.test(entry))) fail('clean-tree', 'the Git index hides tracked files')
}

function readPinnedStarterCommit () {
  const path = join(repoRoot, 'e2e', 'wallet-ui', 'build.sh')
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    fail('identity', 'build.sh cannot be read')
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail('identity', 'build.sh cannot be read')
  const text = readNoFollow(path, 'identity', 'build.sh cannot be read').toString('utf8')
  let pin
  for (const line of text.split('\n')) {
    const match = /^PINNED_STARTER_COMMIT="([0-9a-f]{40})"$/.exec(line)
    if (!match) continue
    if (pin !== undefined) fail('identity', 'build.sh starter commit pin cannot be read')
    pin = match[1]
  }
  if (pin === undefined) fail('identity', 'build.sh starter commit pin cannot be read')
  return pin
}

function assertPatch (digest) {
  const path = join(repoRoot, 'e2e', 'wallet-ui', 'starter.patch')
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    fail('identity', 'starter.patch cannot be read')
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail('identity', 'starter.patch cannot be read')
  const bytes = readNoFollow(path, 'identity', 'starter.patch cannot be read')
  if (sha256(bytes) !== digest) fail('identity', 'starter.patch does not match the record')
}

// Purchases and sales are in the same order by record time and by chain position. Each sale follows
// its purchase, and its balance before is the purchase's balance after. A rejection lies after the
// purchase of its asset, either before that asset's sale or after it, and its balances equal the
// surrounding ones.
function assertOrder (pairs, rejections, positions) {
  const txLegs = pairs.flatMap(pair => [pair.purchase, pair.sale])
  const byTime = [...txLegs].sort((left, right) => left.date - right.date)
  for (let i = 1; i < byTime.length; i++) {
    if (!(byTime[i - 1].date < byTime[i].date)) fail('order', `${byTime[i].label} has the same record time as ${byTime[i - 1].label}`)
    const previous = positions.get(byTime[i - 1])
    const current = positions.get(byTime[i])
    if (!(previous.block < current.block || (previous.block === current.block && previous.index < current.index))) {
      fail('order', `${byTime[i].label} is not after ${byTime[i - 1].label} on chain`)
    }
  }
  const hashes = new Set()
  for (const leg of txLegs) {
    const key = leg.hash.toLowerCase()
    if (hashes.has(key)) fail('chain', `${leg.label} repeats a transaction hash`)
    hashes.add(key)
  }
  for (const { purchase, sale } of pairs) {
    if (!(purchase.date < sale.date)) fail('order', `${purchase.asset} purchase is not before its sale`)
    if (purchase.balances[sale.asset].after !== sale.balances[sale.asset].before) {
      fail('order', `${sale.asset} purchase balance after is not the sale balance before`)
    }
  }
  for (const rejection of rejections) {
    const pair = pairs.find(item => item.purchase.asset === rejection.asset)
    if (!pair) fail('order', `${rejection.label} has no ${rejection.asset} purchase`)
    const purchasePosition = positions.get(pair.purchase)
    const salePosition = positions.get(pair.sale)
    if (!(pair.purchase.date < rejection.date) || rejection.observation.fromBlock <= purchasePosition.block) {
      fail('order', `${rejection.label} is not after the ${rejection.asset} purchase`)
    }
    const beforeSale = rejection.date < pair.sale.date
    if (beforeSale && rejection.observation.toBlock >= salePosition.block) fail('order', `${rejection.label} overlaps the ${rejection.asset} sale`)
    if (!beforeSale && rejection.observation.fromBlock <= salePosition.block) fail('order', `${rejection.label} overlaps the ${rejection.asset} sale`)
    const surrounding = beforeSale ? pair.sale.balances[rejection.asset].before : pair.sale.balances[rejection.asset].after
    if (rejection.balances[rejection.asset].before !== surrounding || (beforeSale && pair.purchase.balances[rejection.asset].after !== surrounding)) {
      fail('order', `${rejection.label} ${rejection.asset} balance differs from the surrounding runs`)
    }
  }
}

// Each rejection is its own observation: no two name the same record file or screenshot folder,
// share a record time or watch overlapping blocks, so one observation never counts twice.
function assertDistinctRejections (rejections, sources) {
  const realPath = (path, label) => {
    try {
      return realpathSync(path)
    } catch {
      fail('records', `${label} cannot be read`)
    }
  }
  for (let i = 0; i < rejections.length; i++) {
    for (let j = 0; j < i; j++) {
      const [left, right] = [rejections[j], rejections[i]]
      if (realPath(sources[i].record, `${right.label} record`) === realPath(sources[j].record, `${left.label} record`)) {
        fail('order', `${right.label} repeats the record of ${left.label}`)
      }
      if (realPath(sources[i].screenshots, `${right.label} screenshots`) === realPath(sources[j].screenshots, `${left.label} screenshots`)) {
        fail('order', `${right.label} repeats the screenshots of ${left.label}`)
      }
      if (right.date === left.date) fail('order', `${right.label} has the same record time as ${left.label}`)
      if (right.observation.fromBlock <= left.observation.toBlock && left.observation.fromBlock <= right.observation.toBlock) {
        fail('order', `${right.label} observes blocks that ${left.label} observes`)
      }
    }
  }
}

function explorerName (hash) {
  return `explorer-${hash.slice(2, 12)}.png`
}

function bookingName (uid) {
  return `booking-${uid}.png`
}

function expectedShots (leg) {
  if (leg.kind === 'purchase') return ['buy-widget-open.png', explorerName(leg.hash), bookingName(leg.uid)]
  if (leg.kind === 'sale') return ['send-review.png', 'send-success.png', explorerName(leg.hash), bookingName(leg.uid)]
  return ['send-review.png', 'send-rejected.png']
}

function shotMap (screenshots, expected, label) {
  if (!Array.isArray(screenshots)) fail('screenshots', `${label} screenshots are missing`)
  const byName = new Map()
  for (const item of screenshots) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('screenshots', 'screenshot entry is incomplete')
    if (typeof item.file !== 'string' || !FILE_NAME.test(item.file)) fail('screenshots', 'screenshot name is not a file name')
    if (typeof item.sha256 !== 'string' || !HEX_64.test(item.sha256)) fail('screenshots', 'screenshot hash is not hex')
    if (byName.has(item.file)) fail('screenshots', `duplicate screenshot ${item.file}`)
    if (item.file.startsWith('booking-') !== Object.hasOwn(item, 'verifiedHashBox')) {
      fail('screenshots', `${item.file} has missing or unexpected verifiedHashBox`)
    }
    byName.set(item.file, item)
  }
  const names = [...byName.keys()]
  if (names.length !== expected.length || expected.some(name => !byName.has(name))) {
    fail('screenshots', `${label}: found ${names.join(', ') || 'none'}`)
  }
  return byName
}

function shotPath (dir, name) {
  let rootStat
  try {
    rootStat = statSync(dir)
  } catch {
    fail('screenshots', 'screenshots path cannot be read')
  }
  if (!rootStat.isDirectory()) fail('screenshots', 'screenshots path is not a directory')
  let root
  try {
    root = realpathSync(dir)
  } catch {
    fail('screenshots', 'screenshots path cannot be resolved')
  }
  const full = resolve(root, name)
  if (relative(root, full) !== name) fail('screenshots', 'screenshot path escapes the directory')
  return full
}

function readShot (dir, name, expectedSha) {
  const path = shotPath(dir, name)
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    fail('screenshots', `${name} cannot be read`)
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail('screenshots', `${name} is not a regular file`)
  const bytes = readNoFollow(path, 'screenshots', `${name} cannot be read`)
  if (bytes.length < PNG.length || !bytes.subarray(0, PNG.length).equals(PNG)) fail('screenshots', `${name} is not a PNG`)
  if (sha256(bytes) !== expectedSha.toLowerCase()) fail('screenshots', `${name} hash does not match the record`)
}

function assertShots (legs) {
  for (const leg of legs) {
    leg.shotNames = expectedShots(leg)
    leg.shotsByName = shotMap(leg.screenshots, leg.shotNames, leg.label)
    for (const name of leg.shotNames) readShot(leg.screenshotDir, name, leg.shotsByName.get(name).sha256)
  }
}

function addressFromTopic (topic) {
  if (typeof topic !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null
  try {
    return getAddress(`0x${topic.slice(-40)}`)
  } catch {
    return null
  }
}

function hexQuantity (value) {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) return null
  try {
    return BigInt(value)
  } catch {
    return null
  }
}

// Every RPC read has a 20-second deadline that covers the body, and at most 8 MiB of response.
async function rpcCall (url, method, params, message) {
  try {
    return await postJsonRpc(url, { jsonrpc: '2.0', id: 1, method, params }, { timeout: 20_000 })
  } catch (error) {
    if (error?.status !== undefined) fail('chain', `${message} returned HTTP ${error.status}`)
    fail('chain', `${message} failed`)
  }
}

async function readReceipt (hash) {
  const body = await rpcCall(RPC_URL, 'eth_getTransactionReceipt', [hash], `receipt read for ${hash}`)
  if (!body || typeof body !== 'object' || body.error || !body.result || typeof body.result !== 'object') {
    fail('chain', `no receipt for ${hash}`)
  }
  const receipt = body.result
  if (typeof receipt.transactionHash !== 'string' || receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) {
    fail('chain', `receipt transactionHash does not match ${hash}`)
  }
  if (!Array.isArray(receipt.logs) || receipt.logs.some(log => !log || typeof log !== 'object' || log.removed === true)) {
    fail('chain', `receipt for ${hash} has missing or removed logs`)
  }
  return receipt
}

async function tokenBalanceAt (address, block) {
  const data = USDT_BALANCE.encodeFunctionData('balanceOf', [address])
  const body = await rpcCall(ARCHIVE_RPC_URL, 'eth_call', [{ to: USDT, data }, `0x${block.toString(16)}`], 'USDT balance read')
  if (body?.error || typeof body?.result !== 'string' || !TX_HASH.test(body.result)) {
    fail('chain', 'USDT balance was not a uint256')
  }
  return BigInt(body.result)
}

async function nativeBalanceAt (address, block) {
  const body = await rpcCall(ARCHIVE_RPC_URL, 'eth_getBalance', [address, `0x${block.toString(16)}`], 'POL balance read')
  const value = hexQuantity(body?.result)
  if (body?.error || value === null) fail('chain', 'POL balance was not a quantity')
  return value
}

async function balanceAt (asset, address, block) {
  return asset === 'POL' ? nativeBalanceAt(address, block) : tokenBalanceAt(address, block)
}

async function entryPointNonceAt (account, block) {
  const data = ENTRY_POINT_NONCE.encodeFunctionData('getNonce', [account, 0])
  const body = await rpcCall(ARCHIVE_RPC_URL, 'eth_call', [{ to: ENTRY_POINT, data }, `0x${block.toString(16)}`], 'EntryPoint nonce read')
  if (body?.error || typeof body?.result !== 'string' || !TX_HASH.test(body.result)) fail('chain', 'EntryPoint nonce was not a uint256')
  return BigInt(body.result)
}

async function accountNonceAt (account, block) {
  const body = await rpcCall(ARCHIVE_RPC_URL, 'eth_getTransactionCount', [account, `0x${block.toString(16)}`], 'account nonce read')
  const value = hexQuantity(body?.result)
  if (body?.error || value === null) fail('chain', 'account nonce was not a quantity')
  return value
}

function assertReceiptStatus (receipt, leg) {
  const status = hexQuantity(receipt.status)
  if (status !== 1n) fail('chain', `receipt status for ${leg.hash} is not 1`)
  const block = hexQuantity(receipt.blockNumber)
  if (block !== BigInt(leg.block)) fail('chain', `receipt block for ${leg.hash} does not match the record`)
  const index = hexQuantity(receipt.transactionIndex)
  if (index === null) fail('chain', `receipt for ${leg.hash} has no transaction index`)
  const from = requireAddress(receipt.from, 'chain', `receipt for ${leg.hash} has no sender`)
  if (isZeroAddress(from)) fail('chain', `receipt sender for ${leg.hash} is zero`)
  return { from, index }
}

// USDT Transfer logs and POL LogTransfer system logs, decoded.
function movements (logs) {
  const found = []
  for (const log of logs) {
    let address
    try {
      address = getAddress(log.address)
    } catch {
      continue
    }
    const topic0 = typeof log.topics?.[0] === 'string' ? log.topics[0].toLowerCase() : ''
    if (address === getAddress(USDT) && topic0 === TRANSFER_TOPIC) {
      const value = hexQuantity(log.data)
      if (value === null) fail('chain', 'USDT Transfer value is not a quantity')
      found.push({ log, asset: 'USDT', from: addressFromTopic(log.topics?.[1]), to: addressFromTopic(log.topics?.[2]), value })
    } else if (address === getAddress(POL_SYSTEM_ADDRESS) && topic0 === LOG_TRANSFER_TOPIC) {
      if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{64,}$/.test(log.data)) fail('chain', 'LogTransfer data is not an amount')
      found.push({ log, asset: 'POL', from: addressFromTopic(log.topics?.[2]), to: addressFromTopic(log.topics?.[3]), value: BigInt(log.data.slice(0, 66)) })
    }
  }
  return found
}

function assertPurchaseTransfer (receipt, purchase) {
  const touching = movements(receipt.logs).filter(item => item.value !== 0n && (item.from === purchase.account || item.to === purchase.account))
  const hits = touching.filter(item => item.asset === purchase.asset && item.to === purchase.account)
  if (hits.length !== 1) fail('chain', `${purchase.label}: found ${hits.length} ${purchase.asset} transfers to the account`)
  if (touching.length !== 1) fail('chain', `${purchase.label}: the purchase transaction moves another balance of the account`)
  const [hit] = hits
  if (hit.from === null || isZeroAddress(hit.from) || hit.from === purchase.account) fail('chain', `${purchase.label}: transfer sender is zero or the account`)
  if (hit.from !== purchase.payoutFrom) fail('chain', `${purchase.label}: transfer sender does not match payoutFrom`)
  if (hit.value !== BigInt(purchase.value)) fail('chain', `${purchase.label}: transfer value does not match the record`)
}

// The same rule as the runner: inside the user operation's log range exactly one movement of the
// account, the outgoing transfer of the sold asset to the deposit address.
function assertSaleTransfer (receipt, sale) {
  const logs = receipt.logs
  const iface = new Interface([USER_OP_EVENT_ABI])
  const event = iface.getEvent('UserOperationEvent')
  if (!event) fail('chain', 'UserOperationEvent is not in the interface')
  const eventTopic = event.topicHash.toLowerCase()
  const userOpHash = sale.userOperationHash.toLowerCase()
  const entryPoint = getAddress(ENTRY_POINT)
  const boundaries = logs.filter(log => {
    let address
    try {
      address = getAddress(log.address)
    } catch {
      return false
    }
    const topic0 = typeof log.topics?.[0] === 'string' ? log.topics[0].toLowerCase() : ''
    return address === entryPoint && (topic0 === eventTopic || topic0 === BEFORE_EXECUTION_TOPIC)
  })
  const opLogs = boundaries.filter(log => log.topics[0].toLowerCase() === eventTopic && log.topics[1]?.toLowerCase() === userOpHash)
  if (opLogs.length !== 1) fail('chain', `${sale.label}: found ${opLogs.length} UserOperationEvent logs for the user operation`)
  let decoded
  try {
    decoded = iface.parseLog({ topics: opLogs[0].topics, data: opLogs[0].data })
  } catch {
    fail('chain', 'UserOperationEvent did not decode')
  }
  if (!decoded || decoded.args.success !== true) fail('chain', 'UserOperationEvent success is not true')
  const sender = requireAddress(decoded.args.sender, 'chain', 'UserOperationEvent sender is not an address')
  const paymaster = requireAddress(decoded.args.paymaster, 'chain', 'UserOperationEvent paymaster is not an address')
  if (isZeroAddress(paymaster)) fail('chain', 'UserOperationEvent paymaster is zero')
  if (sender !== sale.account) fail('chain', 'UserOperationEvent sender is not the account')
  if (paymaster !== sale.paymaster) fail('chain', 'UserOperationEvent paymaster does not match the record')
  const end = hexQuantity(opLogs[0].logIndex)
  if (end === null) fail('chain', 'UserOperationEvent has no log index')
  const start = operationStart(boundaries, opLogs[0], BEFORE_EXECUTION_TOPIC, log => hexQuantity(log.logIndex), message => fail('chain', message))
  const inRange = logs.filter(log => {
    const index = hexQuantity(log.logIndex)
    if (index === null) fail('chain', 'a receipt log has no index')
    return index > start && index < end
  })
  const touching = movements(inRange).filter(item => item.value !== 0n && (item.from === sale.account || item.to === sale.account))
  const expected = touching.filter(item => item.asset === sale.asset && item.from === sale.account && item.to === sale.depositAddress && item.value === sale.sold)
  if (expected.length !== 1 || touching.length !== 1) {
    fail('chain', `${sale.label}: found ${touching.length} movements of the account in the user operation, ${expected.length} of them the expected ${sale.asset} transfer to the deposit address`)
  }
}

async function assertChain (pairs, rejections) {
  const positions = new Map()
  const from = new Map()
  for (const { purchase, sale } of pairs) {
    const purchaseReceipt = await readReceipt(purchase.hash)
    const purchaseInfo = assertReceiptStatus(purchaseReceipt, purchase)
    assertPurchaseTransfer(purchaseReceipt, purchase)
    positions.set(purchase, { block: purchase.block, index: purchaseInfo.index })
    from.set(purchase, purchaseInfo.from)
    const saleReceipt = await readReceipt(sale.hash)
    const saleInfo = assertReceiptStatus(saleReceipt, sale)
    assertSaleTransfer(saleReceipt, sale)
    positions.set(sale, { block: sale.block, index: saleInfo.index })
    from.set(sale, saleInfo.from)
    const [depositBefore, depositAfter] = await Promise.all([
      balanceAt(sale.asset, sale.depositAddress, sale.block - 1),
      balanceAt(sale.asset, sale.depositAddress, sale.block)
    ])
    if (depositBefore !== BigInt(sale.deposit.before) || depositAfter !== BigInt(sale.deposit.after)) {
      fail('chain', `${sale.label}: deposit ${sale.asset} balances differ from the record`)
    }
    for (const asset of ['USDT', 'POL']) {
      const [before, after] = await Promise.all([balanceAt(asset, sale.account, sale.block - 1), balanceAt(asset, sale.account, sale.block)])
      if (before !== BigInt(sale.balances[asset].before) || after !== BigInt(sale.balances[asset].after)) {
        fail('chain', `${sale.label}: account ${asset} balances differ from the record`)
      }
    }
  }
  for (const rejection of rejections) {
    const { fromBlock, toBlock } = rejection.observation
    for (const [asset, address, row] of [['USDT', rejection.account, rejection.balances.USDT], ['POL', rejection.account, rejection.balances.POL], [rejection.asset, rejection.depositAddress, rejection.deposit]]) {
      const [before, after] = await Promise.all([balanceAt(asset, address, fromBlock), balanceAt(asset, address, toBlock)])
      if (before !== BigInt(row.before) || after !== BigInt(row.after)) fail('chain', `${rejection.label}: ${asset} balance of ${address} differs from the record`)
    }
    const [entryBefore, entryAfter, nonceBefore, nonceAfter] = await Promise.all([
      entryPointNonceAt(rejection.account, fromBlock), entryPointNonceAt(rejection.account, toBlock),
      accountNonceAt(rejection.account, fromBlock), accountNonceAt(rejection.account, toBlock)
    ])
    if (entryBefore.toString() !== rejection.nonce.entryPointBefore || entryAfter.toString() !== rejection.nonce.entryPointAfter) {
      fail('chain', `${rejection.label}: EntryPoint nonces differ from the record`)
    }
    if (nonceBefore.toString() !== rejection.nonce.before || nonceAfter.toString() !== rejection.nonce.after) {
      fail('chain', `${rejection.label}: account nonces differ from the record`)
    }
  }
  return { positions, from }
}

function absent (path) {
  try {
    lstatSync(path)
  } catch (error) {
    if (error.code === 'ENOENT') return
    fail('output', 'output path cannot be checked')
  }
  fail('output', 'output path already exists')
}

function ensureDir (path, track) {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if (error.code === 'EEXIST') fail('output', 'evidence directory already exists')
    fail('output', 'evidence directory could not be created')
  }
  if (track) state.headDir = path
  chmodSync(path, 0o700)
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700) {
    fail('output', 'evidence directory is not mode 0700')
  }
}

// Every screenshot is scanned again here with the current ocr-allowlist.json before it is kept.
async function copyShot (sourceDir, stageDir, destDir, name, { sha256: expectedSha, verifiedHashBox }, values) {
  const source = shotPath(sourceDir, name)
  const staged = join(stageDir, name)
  const bytes = readNoFollow(source, 'screenshots', `${name} cannot be read`)
  let stat
  try {
    stat = lstatSync(source)
  } catch {
    fail('screenshots', `${name} cannot be read`)
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail('screenshots', `${name} is not a regular file`)
  if (bytes.length < PNG.length || !bytes.subarray(0, PNG.length).equals(PNG)) fail('screenshots', `${name} is not a PNG`)
  if (sha256(bytes) !== expectedSha.toLowerCase()) fail('screenshots', `${name} hash does not match the record`)
  let fd
  try {
    fd = openSync(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    writeFileSync(fd, bytes)
    fchmodSync(fd, 0o600)
  } catch (error) {
    if (error instanceof CheckError) throw error
    fail('output', `${name} could not be copied`)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  await assertEvidenceImage(name, staged, values, scanEvidenceImage, message => fail('screenshots', message), '', undefined, [], verifiedHashBox)
  const copied = readNoFollow(staged, 'output', `${name} copy cannot be read`)
  const digest = sha256(copied)
  if (digest !== expectedSha.toLowerCase()) fail('screenshots', `${name} copy hash does not match the record`)
  const rel = relative(repoRoot, join(destDir, name)).split(sep).join('/')
  if (rel.startsWith('..') || isAbsolute(rel)) fail('output', 'evidence path is outside the repository')
  return { datei: rel, sha256: digest }
}

function writeProtocol (path, text) {
  absent(path)
  let fd
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  } catch (error) {
    if (error.code === 'EEXIST') fail('output', 'protocol file already exists')
    fail('output', 'protocol file could not be created')
  }
  state.protocolFile = path
  try {
    writeFileSync(fd, text)
    fchmodSync(fd, 0o600)
  } finally {
    closeSync(fd)
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) {
    fail('output', 'protocol file is not mode 0600')
  }
}

function protocolPath () {
  const listed = git(['rev-parse', '--git-path', 'echter-lauf.json'])
  if (listed === '') fail('output', 'protocol path is empty')
  return isAbsolute(listed) ? listed : resolve(repoRoot, listed)
}

function shotValues (leg) {
  const values = ['USDT', 'EUR', 'POL', 'Polygon', USDT, leg.account]
  if (leg.kind === 'purchase') values.push(leg.hash, leg.payoutFrom, leg.uid, leg.id, leg.externalId)
  if (leg.kind === 'sale') values.push(leg.hash, leg.userOperationHash, leg.depositAddress, leg.paymaster, leg.uid, leg.id)
  if (leg.kind === 'rejection') values.push(leg.depositAddress)
  // The sale or rejection amount in every rendering, as the runner passes it (amountRenderings).
  if (leg.kind !== 'purchase') values.push(...amountRenderings(leg.amountText, ASSETS[leg.asset].decimals))
  return values
}

const STEP_NAMES = {
  'buy-widget-open.png': 'kauf-widget',
  'send-review.png': 'verkauf-review',
  'send-success.png': 'verkauf-erfolg',
  'send-rejected.png': 'ablehnung'
}

async function writeOutputs (pairs, rejections, chain) {
  const head = pairs[0].sale.moduleHead
  const evidenceDir = join(repoRoot, 'e2e', 'wallet-ui', 'out', 'evidence')
  const headDir = join(evidenceDir, head)
  const destination = protocolPath()
  absent(headDir)
  absent(destination)
  mkdirSync(evidenceDir, { recursive: true })
  state.stageDir = createEvidenceStage(evidenceDir)
  const chronological = [...pairs.flatMap(pair => [pair.purchase, pair.sale]), ...rejections].sort((left, right) => left.date - right.date)
  const screenshots = []
  const staged = []
  for (const leg of chronological) {
    const stageLeg = join(state.stageDir, leg.dirName)
    ensureDir(stageLeg)
    staged.push([stageLeg, join(headDir, leg.dirName)])
    for (const name of leg.shotNames) {
      const copied = await copyShot(leg.screenshotDir, stageLeg, join(headDir, leg.dirName), name, leg.shotsByName.get(name), shotValues(leg))
      const entry = { schritt: STEP_NAMES[name] ?? (name.startsWith('explorer-') ? 'explorer' : leg.kind === 'purchase' ? 'buchung-kauf' : 'buchung'), datei: copied.datei, sha256: copied.sha256 }
      if (leg.hash) entry.tx = leg.hash
      if (leg.kind === 'rejection') entry.ablehnung = leg.asset
      screenshots.push(entry)
    }
  }
  const txLegs = chronological.filter(leg => leg.kind !== 'rejection')
  const protocol = {
    version: 2,
    art: 'echt',
    head,
    bundle: { comparison: 'equal digest', sha256: pairs[0].sale.mainJsbundleSha256 },
    frontend_sha: pairs[0].sale.starterCommit,
    backend_sha: pairs[0].sale.backendCommit,
    backend_sha_ende: pairs[0].sale.backendCommit,
    befehl: chronological.map(leg => leg.command).join(' && '),
    chain_id: 137,
    lokal: false,
    vertraege: { USDT, POL: 'native' },
    wallet: {
      name: 'wdk-starter-react-native',
      version: `${pairs[0].sale.starterCommit} + starter.patch ${pairs[0].sale.patchSha256}`,
      oberflaeche: true
    },
    flags: 'production api.dfx.swiss; sales sponsored by a Pimlico paymaster on Polygon; purchases paid by bank transfer by the account holder',
    erkennung: 'selbst',
    gemockt: [],
    dirty: false,
    wiederholungen: chronological.reduce((sum, leg) => sum + leg.stepRetries, 0),
    lese_wiederholungen: Object.fromEntries(chronological.map(leg => [leg.dirName, leg.readRetries])),
    schalter: [],
    // A bank-paid purchase funds the account: it has no wallet confirmation and no buchung here.
    // Its booking proof is backend_beleg.antwort.kaeufe and its buchung-kauf screenshot.
    txs: txLegs.map(leg => {
      const asset = leg.asset
      const entry = {
        hash: leg.hash,
        rolle: leg.kind === 'purchase' ? 'funding' : 'verkauf',
        asset,
        from: chain.from.get(leg),
        saldo: { vorher: leg.balances[asset].before, nachher: leg.balances[asset].after }
      }
      if (leg.kind === 'sale') {
        entry.bestaetigungen = 1
        entry.buchung = { status: leg.state, uid: leg.uid, outputDate: leg.outputDate }
      }
      return entry
    }),
    ablehnungen: rejections.map(leg => ({
      asset: leg.asset,
      nonce: { vorher: leg.nonce.before, nachher: leg.nonce.after },
      entrypoint_nonce: { vorher: leg.nonce.entryPointBefore, nachher: leg.nonce.entryPointAfter },
      salden: [
        { adresse: leg.account, asset: 'USDT', vorher: leg.balances.USDT.before, nachher: leg.balances.USDT.after },
        { adresse: leg.account, asset: 'POL', vorher: leg.balances.POL.before, nachher: leg.balances.POL.after },
        { adresse: leg.depositAddress, asset: leg.asset, vorher: leg.deposit.before, nachher: leg.deposit.after }
      ],
      beobachtung_minuten: leg.observation.minutes,
      bloecke: { von: leg.observation.fromBlock, bis: leg.observation.toBlock },
      bestaetigungen: 0
    })),
    screenshots,
    backend_beleg: {
      endpoint: 'GET /v1/transaction',
      antwort: {
        // The hashes are the normalised lowercase values of txs[].hash; the backend values were checked equal to them.
        kaeufe: pairs.map(({ purchase }) => ({ asset: purchase.asset, id: purchase.id, uid: purchase.uid, outputTxId: purchase.hash, state: 'Completed', externalTransactionId: purchase.externalId })),
        verkaeufe: pairs.map(({ sale }) => ({ asset: sale.asset, id: sale.id, uid: sale.uid, inputTxId: sale.hash, state: sale.state, outputDate: sale.outputDate }))
      }
    }
  }
  if (state.interrupted) fail('interrupted', 'interrupted before evidence was published')
  ensureDir(headDir, true)
  for (const [from, to] of staged) renameSync(from, to)
  discardEvidenceStage(state.stageDir)
  state.stageDir = ''
  writeProtocol(destination, `${JSON.stringify(protocol, null, 2)}\n`)
  state.headDir = ''
  state.protocolFile = ''
  return destination
}

function cleanupPartial () {
  if (state.stageDir) {
    try { discardEvidenceStage(state.stageDir) } catch { console.error('write-protocol: evidence cleanup failed') }
  }
  if (state.protocolFile) {
    try { unlinkSync(state.protocolFile) } catch { /* the partial file is already gone */ }
  }
  if (state.headDir) {
    try { rmSync(state.headDir, { recursive: true, force: true }) } catch { /* the partial directory is already gone */ }
  }
}

async function onSignal (signal) {
  if (state.interrupted) return
  state.interrupted = true
  try { await stopEvidenceScans() } catch { console.error('write-protocol: scanner cleanup failed') }
  cleanupPartial()
  process.exit(signal === 'SIGINT' ? 130 : 143)
}

function withSource (leg, screenshotDir, dirName) {
  leg.screenshotDir = screenshotDir
  leg.dirName = dirName
  return leg
}

async function main () {
  const options = parseArgs(process.argv.slice(2))
  const pairs = [{
    purchase: withSource(assertPurchase(readRecord(options.purchaseRecord, 'USDT purchase'), 'USDT purchase'), options.purchaseScreenshots, 'kauf-usdt'),
    sale: withSource(assertSale(readRecord(options.saleRecord, 'USDT sale'), 'USDT sale'), options.saleScreenshots, 'verkauf-usdt')
  }]
  if (options.polPurchaseRecord !== undefined) {
    pairs.push({
      purchase: withSource(assertPurchase(readRecord(options.polPurchaseRecord, 'POL purchase'), 'POL purchase'), options.polPurchaseScreenshots, 'kauf-pol'),
      sale: withSource(assertSale(readRecord(options.polSaleRecord, 'POL sale'), 'POL sale'), options.polSaleScreenshots, 'verkauf-pol')
    })
  }
  const expectedAssets = ['USDT', 'POL']
  pairs.forEach((pair, index) => {
    if (pair.purchase.asset !== expectedAssets[index] || pair.sale.asset !== expectedAssets[index]) {
      fail('asset', `the ${expectedAssets[index]} arguments name a record of another asset`)
    }
  })
  const rejections = options.rejections.map((item, index) => {
    const label = `rejection ${index + 1}`
    return withSource(assertRejection(readRecord(item.record, label), label), item.screenshots, `ablehnung-${index + 1}`)
  })
  assertDistinctRejections(rejections, options.rejections)
  const legs = [...pairs.flatMap(pair => [pair.purchase, pair.sale]), ...rejections]
  assertShared(legs)
  const head = legs[0].moduleHead
  assertTree(head)
  assertPatch(legs[0].patchSha256)
  await assertBackend(legs[0].backendCommit)
  assertShots(legs)
  const chain = await assertChain(pairs, rejections)
  assertOrder(pairs, rejections, chain.positions)
  await assertBackend(legs[0].backendCommit)
  assertTree(head)
  const written = await writeOutputs(pairs, rejections, chain)
  process.stdout.write(`run protocol written: ${written}\n`)
}

process.on('SIGINT', () => onSignal('SIGINT'))
process.on('SIGTERM', () => onSignal('SIGTERM'))

try {
  await main()
} catch (error) {
  if (!state.interrupted) {
    cleanupPartial()
    const check = error instanceof CheckError ? error.check : 'run'
    const message = error instanceof CheckError
      ? error.message
      : String(error?.message ?? 'failed').replace(/https?:\/\/\S+/g, '[redacted]')
    console.error(`write-protocol: ${check}: ${message}`)
    process.exitCode = 1
  }
}
