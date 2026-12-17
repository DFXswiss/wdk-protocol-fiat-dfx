// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

// Production purchase handoff and payout verification. The bank transfer is manual.
// Real run without a wallet user interface (hybrid): no wallet user interface confirms the transaction.
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync, writeSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import DfxProtocol from '@dfx.swiss/wdk-protocol-fiat-dfx'
import WDK from '@tetherto/wdk'
import WalletManagerEvm from '@tetherto/wdk-wallet-evm'
import WalletManagerEvmErc4337 from '@tetherto/wdk-wallet-evm-erc-4337'
import { Contract, JsonRpcProvider, getAddress, id, parseUnits, zeroPadValue } from 'ethers'
import { chromium } from 'playwright'
import { numberText, parseNumbers } from '../src/json.js'
import { acquireAccountLock, AccountLockError, extraLockPath, trackSend } from './account-lock.mjs'
import { captureEvidenceImage, isTransactionHash, readDfxJson, readDfxText, stopEvidenceScans } from './dfx-live-io.mjs'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('..', import.meta.url))
const API = 'https://api.dfx.swiss'
const USDC = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
const TRANSFER = id('Transfer(address,address,uint256)')
const purchase = trackSend()
const secrets = []
const state = { out: null, provider: null, wdk: null, retries: 0, explorerReloads: 0, lockHeld: false, lockDir: '', widgetOrigin: '', accountLock: null }
class UsageError extends Error {}
class NotRunError extends Error {}

function redact (value) {
  let text = String(value ?? 'Unknown error')
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(secret).join('[REDACTED]')
  return text.replace(/https?:\/\/[^\s<>"']+/gi, '[URL REDACTED]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[TOKEN REDACTED]')
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/((?:session|token|authorization)["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi, '$1[REDACTED]')
}

function emit (record) {
  const line = redact(JSON.stringify({ time: new Date().toISOString(), ...record }, (_, value) => typeof value === 'bigint' ? value.toString() : value)) + '\n'
  process.stdout.write(line)
  if (state.out) {
    const data = Buffer.from(line)
    let offset = 0
    while (offset < data.length) {
      const count = writeSync(state.out.fd, data, offset, data.length - offset)
      if (count <= 0) throw new Error('--out write failed')
      offset += count
    }
  }
}

function assertModuleCopy () {
  const installed = resolve(root, 'e2e/node_modules/@dfx.swiss/wdk-protocol-fiat-dfx')
  const mismatch = () => new NotRunError('not run: the installed module in e2e/node_modules differs from the working tree; run npm ci in e2e')
  try {
    // Reject symlinks in every path component, including the installed package directory.
    const checkPath = path => {
      let current = resolve('/')
      for (const part of resolve(path).split('/').filter(Boolean)) {
        current = resolve(current, part)
        if (lstatSync(current).isSymbolicLink()) throw mismatch()
      }
    }
    const collect = base => {
      const files = []
      const visit = relative => {
        const path = resolve(base, relative)
        checkPath(path)
        const stat = lstatSync(path)
        if (stat.isDirectory()) {
          for (const name of readdirSync(path)) visit(`${relative}/${name}`)
        } else if (stat.isFile()) files.push(relative)
        else throw mismatch()
      }
      for (const entry of ['package.json', 'index.js', 'bare.js']) {
        checkPath(resolve(base, entry))
        if (!lstatSync(resolve(base, entry)).isFile()) throw mismatch()
        visit(entry)
      }
      for (const entry of ['src', 'types']) {
        checkPath(resolve(base, entry))
        if (!lstatSync(resolve(base, entry)).isDirectory()) throw mismatch()
        visit(entry)
      }
      return files.sort()
    }
    const source = collect(root)
    const copy = collect(installed)
    if (source.length !== copy.length || source.some((file, i) => file !== copy[i])) throw mismatch()
    const digest = path => {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try { return createHash('sha256').update(readFileSync(fd)).digest('hex') } finally { closeSync(fd) }
    }
    for (const file of source) {
      if (digest(resolve(root, file)) !== digest(resolve(installed, file))) throw mismatch()
    }
    emit({ step: 'module-copy', ok: true, files: source.length })
  } catch (error) {
    if (error instanceof NotRunError) throw error
    if (error?.code === 'ENOENT') throw mismatch()
    throw error
  }
}

function parseArgs (args) {
  const options = { account: 'smart', index: '0', asset: 'USDC', amount: '15', rpc: 'https://mainnet.base.org', explorer: 'https://base.blockscout.com', wait: '240', confirm: false }
  const fields = new Map([['--seed-file', 'seedFile'], ['--account', 'account'], ['--index', 'index'], ['--asset', 'asset'], ['--amount', 'amount'], ['--rpc', 'rpc'], ['--url-file', 'urlFile'], ['--out', 'out'], ['--record', 'record'], ['--lock', 'lock'], ['--wait-minutes', 'wait'], ['--screenshots', 'screenshots'], ['--explorer', 'explorer']])
  const seen = new Set()
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (seen.has(flag)) throw new UsageError('Duplicate argument')
    seen.add(flag)
    if (flag === '--confirm') options.confirm = true
    else if (fields.has(flag)) {
      const value = args[++i]
      if (!value || value.startsWith('--')) throw new UsageError(`Missing value for ${flag}`)
      options[fields.get(flag)] = value
    } else throw new UsageError('Unknown argument')
  }
  if (!options.seedFile) throw new UsageError('--seed-file is required')
  if (options.confirm && !options.screenshots) throw new UsageError('--confirm requires --screenshots')
  if (options.confirm && !options.urlFile) throw new UsageError('--url-file is required with --confirm')
  if (options.confirm && !options.record) throw new UsageError('Required argument missing: --record <file>')
  if (!['smart', 'eoa'].includes(options.account)) throw new UsageError('--account must be smart or eoa')
  if (options.asset !== 'USDC') throw new UsageError('Only USDC on Base is supported')
  if (!/^\d+$/.test(options.index) || !Number.isSafeInteger(Number(options.index)) || Number(options.index) >= 2 ** 31) throw new UsageError('Invalid --index')
  try { if (!/^\d+(?:\.\d{1,2})?$/.test(options.amount) || parseUnits(options.amount, 2) <= 0n) throw new Error() } catch { throw new UsageError('Invalid EUR --amount') }
  if (!/^\d+$/.test(options.wait) || !Number.isSafeInteger(Number(options.wait)) || Number(options.wait) < 1 || Number(options.wait) > 10080) throw new UsageError('Invalid --wait-minutes')
  try { if (!['http:', 'https:'].includes(new URL(options.rpc).protocol)) throw new Error() } catch { throw new UsageError('--rpc must use HTTP or HTTPS') }
  try {
    const explorer = new URL(options.explorer)
    if (!['http:', 'https:'].includes(explorer.protocol) || explorer.origin !== options.explorer || explorer.username || explorer.password) throw new Error()
  } catch { throw new UsageError('--explorer must be an HTTP or HTTPS origin') }
  return options
}

function prepareScreenshots (dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw new UsageError('--screenshots must be a non-symlink directory owned by the current user with mode 0700')
  }
}

function invocation () {
  const parts = [process.argv[0], process.argv[1]]
  for (let i = 2; i < process.argv.length; i++) {
    const name = process.argv[i]
    if (name === '--seed-file' || name === '--url-file') { parts.push(name, name === '--seed-file' ? '<seed-file>' : '<url-file>'); i++; continue }
    if (name === '--rpc') { parts.push(name, '<rpc>'); i++; continue }
    parts.push(name)
  }
  return parts.join(' ')
}

async function screenshotExplorer (options, runId, hash) {
  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1100 } })
    const page = await context.newPage()
    const deadline = Date.now() + 300_000
    let reloads = 0
    while (Date.now() < deadline) {
      if (reloads > 0) emit({ step: 'explorer-reload', hash, attempt: reloads })
      try {
        await page.goto(`${options.explorer}/tx/${hash}`, { waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - Date.now()) })
      } catch (error) {
        if (error.name === 'TimeoutError' && Date.now() >= deadline) break
        throw error
      }
      try {
        await page.waitForFunction(value => {
          const text = globalThis.document.body?.innerText || ''
          return text.toLowerCase().includes(value.toLowerCase()) && /\bSuccess\b/.test(text)
        }, hash, { timeout: Math.min(5_000, Math.max(1, deadline - Date.now())) })
      } catch (error) {
        if (error.name !== 'TimeoutError') throw error
        if (Date.now() >= deadline) break
        reloads++
        state.explorerReloads++
        continue
      }
      if (Date.now() >= deadline) break
      const filePath = resolve(options.screenshots, `${runId}-buy-${options.asset}-explorer.png`)
      const sha256 = await captureEvidenceImage(filePath, 'explorer', () => page.screenshot({ type: 'png' }),
        [hash], '', () => Date.now() < deadline)
      if (sha256 === undefined) break
      const shot = { step: 'explorer', file: basename(filePath), sha256, hash }
      emit({ step: 'screenshot', name: shot.step, file: shot.file, sha256, hash })
      return shot
    }
    throw new Error(`Explorer ${options.explorer} did not show ${hash} and Success within 5 minutes`)
  } finally { await browser.close() }
}

async function privateSeed (path) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error()
    const seed = (await file.readFile('utf8')).trim()
    if (!seed) throw new Error()
    return seed
  } catch {
    throw new NotRunError('Seed file must be a non-empty regular file owned by the current user with owner-only permissions and must not be a symlink')
  } finally { if (file) await file.close().catch(() => {}) }
}

async function createPrivate (path) {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1) throw new Error('Not a private regular file')
    await file.chmod(0o600)
    return file
  } catch (error) { await file.close(); throw error }
}

function releaseLocks (onError) {
  if (state.accountLock) {
    try { purchase.release(state.accountLock); state.accountLock = null } catch (error) { onError(error) }
  }
  if (state.lockHeld) {
    try {
      rmdirSync(state.lockDir)
      state.lockHeld = false
    } catch (error) { onError(error) }
  }
}

function installSignalHandlers () {
  let interrupted = false
  const onSignal = async signal => {
    if (interrupted) return
    interrupted = true
    try { await stopEvidenceScans() } catch { console.error('real-buy failed: evidence cleanup failed') }
    releaseLocks(() => console.error('real-buy failed: lock release failed'))
    process.exit(signal === 'SIGINT' ? 130 : 143)
  }
  process.on('SIGINT', () => onSignal('SIGINT'))
  process.on('SIGTERM', () => onSignal('SIGTERM'))
}

function takeLock (path) {
  const dir = extraLockPath(path)
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('wallet locked')
    throw new Error(`cannot create lock (${error.code || 'failed'})`)
  }
  state.lockHeld = true
  state.lockDir = dir
}

function assertRecordPath (path, seedFile, otherPaths) {
  let recordPath
  let seedPath
  try {
    recordPath = resolve(realpathSync(dirname(resolve(path))), basename(path))
    seedPath = resolve(realpathSync(dirname(resolve(seedFile))), basename(seedFile))
  } catch (error) {
    throw new UsageError(`--record or --seed-file parent cannot be resolved (${error.code || 'failed'})`)
  }
  if (recordPath === seedPath) throw new UsageError('--record must not name the seed file')
  for (const other of otherPaths) {
    if (!other) continue
    let otherPath
    try {
      otherPath = resolve(realpathSync(dirname(resolve(other))), basename(other))
    } catch (error) {
      throw new UsageError(`output parent cannot be resolved (${error.code || 'failed'})`)
    }
    if (recordPath === otherPath) throw new UsageError('--record must not name another output file')
  }
  try {
    lstatSync(path)
    throw new UsageError('--record must name a file that does not exist yet')
  } catch (error) {
    if (error instanceof UsageError) throw error
    if (error.code !== 'ENOENT') throw new UsageError(`--record cannot be checked (${error.code || 'failed'})`)
  }
}

async function writeRecord (path, record) {
  const origin = new URL(record.widgetOrigin)
  if (origin.origin !== record.widgetOrigin || origin.username || origin.password || origin.origin !== 'https://app.dfx.swiss') {
    throw new Error('Invalid widget origin')
  }
  const redacted = JSON.parse(redact(JSON.stringify({ ...record, widgetOrigin: null }, null, 2)))
  redacted.widgetOrigin = origin.origin
  const text = JSON.stringify(redacted, null, 2)
  const file = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    const stat = fstatSync(file)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new Error('--record is not a private regular file')
    }
    fchmodSync(file, 0o600)
    writeFileSync(file, `${text}\n`)
  } finally {
    closeSync(file)
  }
}

function packageVersion (name) {
  let dir = dirname(require.resolve(name))
  while (dirname(dir) !== dir) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'))
      if (pkg.name === name && typeof pkg.version === 'string' && pkg.version) return pkg.version
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    dir = dirname(dir)
  }
  throw new Error(`Package version unavailable: ${name}`)
}

function git (args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function workingTreeIsClean () {
  const entries = git(['ls-files', '-v', '-z']).split('\0')
  return !entries.some(entry => /^[Sa-z] /.test(entry)) && git(['status', '--porcelain']) === ''
}

async function version (preflight = false) {
  let response
  try {
    response = await fetch(`${API}/version`, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
  } catch (error) {
    purchase.noteError(error)
    const message = `/version unreachable (${error.message})`
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new Error(message)
  }
  if (!response.ok) {
    const message = `/version returned HTTP ${response.status}`
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new Error(message)
  }
  let body
  try {
    body = await readDfxJson(response)
  } catch (error) {
    purchase.noteError(error)
    const message = `/version returned no JSON (${error.message})`
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new Error(message)
  }
  if (body?.upstreams !== undefined) {
    const backend = body.upstreams && typeof body.upstreams === 'object' && !Array.isArray(body.upstreams)
      ? body.upstreams.backend
      : undefined
    if (backend && typeof backend === 'object' && !Array.isArray(backend) && backend.status === 'up' &&
      typeof backend.commit === 'string' && /^[0-9a-f]{7,64}$/i.test(backend.commit)) return backend.commit
    const message = '/version has no backend commit'
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new Error(message)
  }
  if (typeof body?.commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(body.commit)) {
    const message = '/version has no backend commit'
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new Error(message)
  }
  return body.commit
}

async function readBeforeDeadline (deadline, read, message) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error(message)
  const signal = AbortSignal.timeout(remaining)
  let onAbort
  const timeout = new Promise((resolve, reject) => {
    onAbort = () => reject(new Error(message))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const result = await Promise.race([read(), timeout])
    if (Date.now() >= deadline) throw new Error(message)
    return result
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

// Public RPC nodes can lag behind a receipt block.
async function readAtBlock (blockNumber, read) {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) throw new Error('A fixed block number is required')
  const deadline = Date.now() + 60_000
  while (true) {
    try { return await readBeforeDeadline(deadline, read, 'Fixed-block read deadline reached') } catch (error) {
      const pending = [error]
      const seen = new Set()
      let missing = false
      while (pending.length) {
        const item = pending.pop()
        if (!item || typeof item !== 'object' || seen.has(item)) continue
        seen.add(item)
        if (item.code === -32001 || (typeof item.message === 'string' && /(?:block|header) not found/i.test(item.message))) { missing = true; break }
        pending.push(item.error, item.info)
      }
      if (!missing || Date.now() + 2_000 >= deadline) throw error
      state.retries++
      emit({ step: 'retry', what: 'readAtBlock', error: redact(error?.message ?? error) })
      await delay(2_000)
    }
  }
}

async function backendDetail (session, externalId, deadline) {
  const query = new URLSearchParams({ 'external-id': externalId })
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error('Purchase timed out')
  const response = await fetch(`${API}/v1/transaction/detail/single?${query}`, {
    headers: { authorization: `Bearer ${session}` }, redirect: 'error', signal: AbortSignal.timeout(Math.min(remaining, 20_000))
  })
  if (Date.now() >= deadline) throw new Error('Purchase timed out')
  if (response.status === 401 || response.status === 403) return { expired: true }
  if (response.status === 404) return { missing: true }
  if (!response.ok) throw new Error(`Backend detail HTTP ${response.status}`)
  const text = await readDfxText(response)
  let data
  let exact
  try {
    data = JSON.parse(text)
    exact = parseNumbers(text)
  } catch (error) {
    purchase.noteError(error)
    throw new Error('Backend detail was not JSON')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid backend detail')
  data.inputAmount = numberText(exact.inputAmount)
  data.outputAmount = numberText(exact.outputAmount)
  if (Date.now() >= deadline) throw new Error('Purchase timed out')
  return { data, inputAmount: data.inputAmount, outputAmount: data.outputAmount }
}

function assertDetail (detail) {
  if (detail?.status !== 'completed' || detail.cryptoAsset !== 'USDC' || detail.fiatCurrency !== 'EUR') throw new Error('Module detail does not match completed USDC/EUR')
}

// A buy outputAmount is the asset amount rounded to 5 significant digits, half up.
// DFXswiss/backend src/shared/utils/util.ts:30-34 roundReadable with AmountType.ASSET
// calls roundByPrecision(amount, 5), and :86-88 is
// new BigNumber(amount).precision(precision, BigNumber.ROUND_HALF_UP).
// src/subdomains/core/history/mappers/transaction-dto.mapper.ts:66-67 writes that number.
// rawUnits is the USDC transfer in 6 decimal places. The comparison uses integers only.
function amountInUnits (value, decimals) {
  const match = typeof value === 'string' && /^(\d+)(?:\.(\d+))?(?![\s\S])/.exec(value)
  if (!match) return null
  if ((match[2]?.length ?? 0) > decimals) return null
  return parseUnits(value, decimals)
}

function roundHalfUpSignificantDigits (rawUnits, decimals, digits) {
  if (rawUnits === 0n) return { coefficient: 0n, exponent: 0 }
  let coefficient = rawUnits
  let exponent = -decimals
  while (coefficient % 10n === 0n) {
    coefficient /= 10n
    exponent += 1
  }
  const text = coefficient.toString()
  if (text.length <= digits) return { coefficient, exponent }
  const discarded = text.slice(digits)
  let rounded = BigInt(text.slice(0, digits))
  if (discarded[0] >= '5') rounded += 1n
  exponent += discarded.length
  while (rounded % 10n === 0n) {
    rounded /= 10n
    exponent += 1
  }
  return { coefficient: rounded, exponent }
}

function transferMatchesFiveSignificantDigitsHalfUp (rawUnits, outputAmount) {
  if (typeof rawUnits !== 'bigint' || rawUnits <= 0n) return false
  const output = amountInUnits(outputAmount, 6)
  const rounded = roundHalfUpSignificantDigits(rawUnits, 6, 5)
  return rounded.coefficient * 10n ** BigInt(rounded.exponent + 6) === output
}

async function main () {
  installSignalHandlers()
  const options = parseArgs(process.argv.slice(2))
  if (options.record) assertRecordPath(options.record, options.seedFile, [options.out, options.urlFile])
  if (options.lock) takeLock(options.lock)
  secrets.push(options.rpc)
  if (options.screenshots) prepareScreenshots(options.screenshots)
  if (options.out) {
    try { state.out = await createPrivate(options.out) } catch { throw new UsageError('--out must be a new private file') }
  }
  assertModuleCopy()
  const seed = await privateSeed(options.seedFile)
  secrets.push(seed, seed.split(/\s+/).join(' '))
  const dfxWallet = createRequire(require.resolve('@dfx.swiss/wdk-protocol-fiat-dfx')).resolve('@tetherto/wdk-wallet')
  if (dfxWallet !== createRequire(require.resolve('@tetherto/wdk')).resolve('@tetherto/wdk-wallet')) throw new NotRunError('Duplicate @tetherto/wdk-wallet copies')
  state.provider = new JsonRpcProvider(options.rpc, 8453, { staticNetwork: true, cacheTimeout: -1 })
  let chain
  try {
    chain = await state.provider.send('eth_chainId', [])
  } catch (error) {
    throw new NotRunError(`not run: RPC unreachable (${error.message})`)
  }
  if (chain !== '0x2105') throw new Error('RPC chain id is not Base (0x2105)')
  const chainId = Number(BigInt(chain))
  const started = await version(true)
  const manager = options.account === 'smart' ? WalletManagerEvmErc4337 : WalletManagerEvm
  const config = options.account === 'smart' ? { chainId: 8453, provider: options.rpc, bundlerUrl: 'https://bundler.invalid', safeModulesVersion: '0.3.0', useNativeCoins: true } : { provider: options.rpc }
  state.wdk = new WDK(seed).registerWallet('base', manager, config).registerProtocol('base', 'dfx', DfxProtocol, { environment: 'production', network: 'base' })
  const account = await state.wdk.getAccount('base', Number(options.index))
  const address = getAddress(await account.getAddress())
  if (options.confirm) {
    state.accountLock = await acquireAccountLock({ chainId, account: address, script: 'real-buy.mjs' })
  }
  const fiat = account.getFiatProtocol('dfx')
  if (!(fiat instanceof DfxProtocol)) throw new Error('DFX protocol unavailable')
  const fiatAmount = parseUnits(options.amount, 2)
  const quote = await fiat.quoteBuy({ cryptoAsset: options.asset, fiatCurrency: 'EUR', fiatAmount })
  emit({ step: 'quote', address, account: options.account, index: Number(options.index), cryptoAmount: quote.cryptoAmount, fiatAmount: quote.fiatAmount, fee: quote.fee, rate: quote.rate })
  if (!options.confirm) return
  try {
    const browser = await chromium.launch({ headless: true })
    await browser.close()
  } catch {
    throw new NotRunError('not run: headless Chromium is unavailable')
  }
  const head = git(['rev-parse', 'HEAD'])
  if (!workingTreeIsClean()) throw new Error('the working tree is not clean or the Git index hides tracked files')
  assertModuleCopy()
  const runId = `${Date.now()}-${randomBytes(3).toString('hex')}`
  const token = new Contract(USDC, ['function balanceOf(address) view returns (uint256)'], state.provider)
  const block = await state.provider.getBlockNumber()
  const [assetBefore, ethBefore] = await Promise.all([
    readAtBlock(block, () => token.balanceOf(address, { blockTag: block })),
    readAtBlock(block, () => state.provider.getBalance(address, block))
  ])
  emit({ step: 'before', block, assetBalance: assetBefore, ethBalance: ethBefore })
  let urlFile
  try { urlFile = await createPrivate(options.urlFile) } catch { throw new NotRunError('--url-file must not exist and must be creatable with owner-only permissions') }
  const externalId = `wdk-real-buy-${Date.now()}-${randomBytes(8).toString('hex')}`
  emit({ step: 'purchase', externalTransactionId: externalId })
  let session
  try {
    const result = await fiat.buy({ cryptoAsset: options.asset, fiatCurrency: 'EUR', fiatAmount, config: { externalTransactionId: externalId } })
    secrets.push(result.buyUrl)
    let url
    try { url = new URL(result.buyUrl) } catch { throw new Error('Invalid buy URL') }
    state.widgetOrigin = url.origin
    session = url.searchParams.get('session')
    if (session) secrets.push(session, encodeURIComponent(session))
    if (url.origin !== 'https://app.dfx.swiss' || url.pathname !== '/buy' || url.searchParams.get('external-transaction-id') !== externalId || !session || url.searchParams.get('asset-in') !== 'EUR' || url.searchParams.get('asset-out') !== options.asset || url.searchParams.get('blockchain') !== 'Base' || amountInUnits(url.searchParams.get('amount-in'), 2) !== fiatAmount) throw new Error('Buy URL failed validation')
    purchase.beginPurchase(externalId, state.accountLock)
    await urlFile.writeFile(result.buyUrl + '\n')
    await urlFile.sync()
  } finally { await urlFile.close() }
  emit({ step: 'handoff', path: '/buy', externalTransactionId: externalId, urlFile: options.urlFile, instruction: 'Open the URL from the file in a browser, complete the DFX steps and make the bank transfer manually.' })
  const deadline = Date.now() + Number(options.wait) * 60_000
  let lastModule = ''
  let lastBackend = ''
  let backend
  let backendAtDetection
  let backendAmounts
  let expired = false
  while (Date.now() < deadline) {
    let detail
    try {
      detail = await readBeforeDeadline(Math.min(deadline, Date.now() + 30_000),
        () => fiat.getTransactionDetail(externalId, { idType: 'externalTransactionId' }), 'Purchase status read timed out')
    } catch (error) {
      if (error?.constructor?.name !== 'NoSuchElementError') throw error
    }
    if (Date.now() >= deadline) throw new Error('Purchase timed out')
    const status = detail?.status ?? 'not found'
    if (!['not found', 'in_progress', 'completed', 'failed'].includes(status)) throw new Error('Unknown module status')
    if (status !== lastModule) { emit({ step: 'module-status', status }); lastModule = status }
    if (status === 'failed') throw new Error('Module reports failed')
    if (!expired) {
      const response = await backendDetail(session, externalId, deadline)
      expired = Boolean(response.expired)
      if (response.data) {
        if (!backendAtDetection) backendAtDetection = structuredClone(response.data)
        backend = structuredClone(response.data)
        backendAmounts = { input: response.inputAmount, output: response.outputAmount }
      }
      const next = expired ? 'session expired' : response.missing ? 'not found' : String(response.data?.state ?? 'unknown')
      if (next !== lastBackend) { emit({ step: 'backend-status', status: next }); lastBackend = next }
    }
    if (Date.now() >= deadline) throw new Error('Purchase timed out')
    if (status === 'completed') { assertDetail(detail); break }
    await delay(Math.min(60_000, Math.max(0, deadline - Date.now())))
  }
  if (lastModule !== 'completed') throw new Error('Purchase timed out')
  if (expired) throw new Error('Original session expired before backend evidence could be verified')
  if (!backend || backend.type !== 'Buy' || backend.state !== 'Completed' || backend.inputAsset !== 'EUR' || amountInUnits(backendAmounts.input, 2) !== fiatAmount || backend.outputAsset !== options.asset || backend.outputBlockchain !== 'Base' || backend.externalTransactionId !== externalId || typeof backend.uid !== 'string' || !backend.uid || !isTransactionHash(backend.outputTxId)) throw new Error('Backend purchase evidence does not match')
  const receipt = await state.provider.getTransactionReceipt(backend.outputTxId)
  if (!receipt || receipt.status !== 1 || receipt.hash.toLowerCase() !== backend.outputTxId.toLowerCase() || receipt.blockNumber <= block) throw new Error('Payout receipt missing, failed or predates baseline')
  if (receipt.logs.some(log => log.removed === true)) throw new Error('Payout receipt contains a removed log')
  const toTopic = zeroPadValue(address, 32).toLowerCase()
  const logs = receipt.logs.filter(log => log.address.toLowerCase() === USDC.toLowerCase() && log.topics.length === 3 && log.topics[0].toLowerCase() === TRANSFER.toLowerCase() && log.topics[2].toLowerCase() === toTopic)
  if (logs.length !== 1 || !/^0x[0-9a-fA-F]{64}$/.test(logs[0].data)) throw new Error('Expected exactly one token Transfer to the account')
  const amount = BigInt(logs[0].data)
  if (amount <= 0n) throw new Error('Transfer amount is not positive')
  if (!transferMatchesFiveSignificantDigitsHalfUp(amount, backendAmounts.output)) throw new Error('Transfer amount does not match backend outputAmount')
  const [prior, after] = await Promise.all([
    readAtBlock(receipt.blockNumber - 1, () => token.balanceOf(address, { blockTag: receipt.blockNumber - 1 })),
    readAtBlock(receipt.blockNumber, () => token.balanceOf(address, { blockTag: receipt.blockNumber }))
  ])
  if (after - prior !== amount) throw new Error('Payout block balance change does not match Transfer')
  const screenshot = await screenshotExplorer(options, runId, backend.outputTxId)
  assertDetail(await fiat.getTransactionDetail(externalId, { idType: 'externalTransactionId' }))
  assertDetail(await fiat.getTransactionDetail(backend.uid))
  const finished = await version(false)
  if (started !== finished) throw new Error('Backend commit changed during the run')
  const moduleHead = git(['rev-parse', 'HEAD'])
  if (moduleHead !== head) throw new Error('HEAD changed during the run')
  if (state.retries > 0) throw new Error(`Run is not evidence: ${state.retries} read retries`)
  const workingTreeClean = workingTreeIsClean()
  if (!workingTreeClean) throw new Error('Run is not evidence: the working tree changed during the run')
  if (!state.widgetOrigin) throw new Error('Buy URL origin was not measured')
  if (!backendAtDetection) throw new Error('Backend record at detection was not measured')
  const walletName = options.account === 'smart' ? '@tetherto/wdk-wallet-evm-erc-4337' : '@tetherto/wdk-wallet-evm'
  const record = {
    schema: 'dfx-real-run/v1',
    moduleHead,
    workingTreeClean,
    backendVersionStart: started,
    backendVersionEnd: finished,
    widgetOrigin: state.widgetOrigin,
    command: invocation(),
    chainId,
    wallets: [{ name: walletName, version: packageVersion(walletName) }],
    userInterface: false,
    clientReportedHash: false,
    readRetries: state.retries,
    explorerReloads: state.explorerReloads,
    notReal: ['WDK derives the receiving account in this script; the purchase is completed by hand in the DFX web app and by bank transfer.'],
    sandboxSwitches: [],
    transactions: [{
      hash: backend.outputTxId,
      role: 'buy',
      from: getAddress(receipt.from),
      balanceBefore: prior.toString(),
      balanceAfter: after.toString(),
      backendRecordAtDetection: backendAtDetection,
      backendRecordFinal: backend,
      booking: { state: backend.state, uid: backend.uid },
      screenshots: [screenshot]
    }]
  }
  await writeRecord(options.record, record)
  purchase.finishPurchase(state.accountLock)
  emit({ step: 'verified', hash: backend.outputTxId, block: receipt.blockNumber, priorBalance: prior, afterBalance: after, amount, record: options.record })
}

try { await main() } catch (error) {
  purchase.noteError(error)
  const code = error instanceof UsageError ? 2 : error instanceof NotRunError || error instanceof AccountLockError ? 3 : 1
  try { emit({ step: 'error', error: redact(error?.message ?? error), exitCode: code }) } catch { process.stdout.write(JSON.stringify({ step: 'error', error: 'Output failed', exitCode: code }) + '\n') }
  process.exitCode = code
} finally {
  try { state.wdk?.dispose() } catch { process.exitCode ||= 1 }
  state.provider?.destroy()
  if (state.out) await state.out.close().catch(() => { process.exitCode ||= 1 })
  releaseLocks(() => {
    console.error('real-buy failed: lock release failed')
    if (!process.exitCode) process.exitCode = 1
  })
}
