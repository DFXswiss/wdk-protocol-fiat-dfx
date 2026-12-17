// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

// Real Sepolia sell against the DFX sandbox.
// One on-chain deposit per asset, then the DFX dev API must recognize that hash.
// Real run without a wallet user interface (hybrid): no wallet user interface confirms the transaction.
// With --send, follow the backend state to payout in progress or completion and capture the booking page.
// WDK has no confirmation dialog, so a rejected wallet prompt is not covered.
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync, writeSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import DfxProtocol from '@dfx.swiss/wdk-protocol-fiat-dfx'
import WDK from '@tetherto/wdk'
import WalletManagerEvm from '@tetherto/wdk-wallet-evm'
import WalletManagerEvmErc4337 from '@tetherto/wdk-wallet-evm-erc-4337'
import { AbiCoder, Contract, JsonRpcProvider, formatUnits, getAddress, id, isAddress, parseUnits, zeroPadValue } from 'ethers'
import { chromium } from 'playwright'
import { FAILED_STATES } from '../src/constants.js'
import { numberText, parseNumbers } from '../src/json.js'
import { acquireAccountLock, AccountLockError, extraLockPath, trackSend } from './account-lock.mjs'
import { captureEvidenceImage, isAllowedAddress, isTransactionHash, ObservedResponseLengthError, operationStart, profileHasAddress, readAllowedAddresses, readDfxJson, readDfxText, shortenedTx, stopEvidenceScans } from './dfx-live-io.mjs'

const require = createRequire(import.meta.url)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const API = 'https://dev.api.dfx.swiss'
const APP = 'https://dev.app.dfx.swiss'
const DEFAULT_RPC = 'https://ethereum-sepolia-rpc.publicnode.com'
const DEFAULT_BUNDLER = 'https://api.candide.dev/public/v3/11155111'
const ENTRY_POINT = '0x0000000071727De22E5E9d8BAf0edAc6f37da032'
const USER_OP_TOPIC = id('UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)')
const BEFORE_EXECUTION_TOPIC = id('BeforeExecution()')
const SAFE_GAS = parseUnits('0.004', 18)
const CHAIN_ID = 11155111n
const USDT = getAddress('0xaa8e23fb1079ea71e0a56f48a2aa51851d8433d0')
const ETH_RESERVE = parseUnits('0.002', 18)
const TRANSFER_TOPIC = id('Transfer(address,address,uint256)')
const RECEIPT_TIMEOUT_MS = 4 * 60 * 1000
const BACKEND_TIMEOUT_MS = 10 * 60 * 1000
const BACKEND_POLL_MS = 15_000
const PAYMENT_TIMEOUT_MS = 60_000
const PAYMENT_QUIET_MS = 2_000
const ERC20_ABI = ['function balanceOf(address) view returns (uint256)']
const CASES = [
  { asset: 'USDT', amount: 1000000n, decimals: 6 },
  { asset: 'ETH', amount: 100000000000000n, decimals: 18 }
]

class UsageError extends Error {}
class NotRunError extends Error {}

const secrets = []
const state = { lockHeld: false, lockDir: '', accountLocks: [], send: trackSend(), provider: null, browser: null, out: null, receiptBlock: 0, retries: 0, explorerReloads: 0, chainId: 0n, asset: null }

function redact (value) {
  let text = String(value ?? 'Unknown error')
  const ordered = secrets.filter(Boolean).sort((a, b) => b.length - a.length)
  for (const secret of ordered) text = text.split(secret).join('[REDACTED]')
  for (const pattern of state.ibanPatterns || []) {
    pattern.lastIndex = 0
    text = text.replace(pattern, '[REDACTED]')
  }
  return text
    .replace(/([?&]session=)[^&\s"'<>]+/g, '$1[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/https:\/\/dev\.app\.dfx\.swiss\/sell\?[^ \n"']+/g, 'https://dev.app.dfx.swiss/sell?[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
}

function writeLine (fd, line) {
  const data = Buffer.from(line + '\n')
  let offset = 0
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset)
    if (written <= 0) throw new Error('--out write failed')
    offset += written
  }
}

function emit (record) {
  const line = redact(JSON.stringify({ account: state.account ?? null, ...record }, (_, value) => typeof value === 'bigint' ? value.toString() : value))
  process.stdout.write(line + '\n')
  if (state.out) writeLine(state.out.fd, line)
}

function recordRetry (what, error) {
  state.retries++
  emit({ step: 'retry', asset: state.asset, ok: true, what, error: redact(error?.message ?? error) })
}

function compact (value) {
  return String(value ?? '').replace(/[\s\u00a0]/g, '')
}

function amountInUnits (value, decimals) {
  const match = typeof value === 'string' && /^(\d+)(?:\.(\d+))?(?![\s\S])/.exec(value)
  if (!match || (match[2]?.length ?? 0) > decimals) return null
  return parseUnits(value, decimals)
}

function amountIsSale (actual, base, decimals) {
  return amountInUnits(actual, decimals) === base
}

function currencyCode (currency) {
  if (typeof currency === 'string' && currency.trim() !== '') return currency.trim()
  if (currency && typeof currency === 'object' && typeof currency.name === 'string' && currency.name.trim() !== '') {
    return currency.name.trim()
  }
  throw new Error('paymentInfos currency is neither a string nor an object with name')
}

function rememberSecret (value) {
  if (typeof value === 'string' && value !== '') secrets.push(value)
}

function rememberIban (iban) {
  rememberSecret(iban)
  rememberSecret(compact(iban))
  const raw = compact(iban)
  const spaced = raw.replace(/(.{4})(?=.)/g, '$1 ')
  rememberSecret(spaced)
  rememberSecret(spaced.replace(/ /g, '\u00a0'))
  const body = [...raw].map(char => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\u00a0]*')
  ;(state.ibanPatterns ||= []).push(new RegExp(body, 'g'))
}

function inventedIban (other) {
  let iban
  do {
    const bban = '00000' + Array.from({ length: 12 }, () => String(randomInt(10))).join('')
    const remainder = [...`${bban}121700`].reduce((n, digit) => (n * 10 + Number(digit)) % 97, 0)
    iban = `CH${String(98 - remainder).padStart(2, '0')}${bban}`
  } while (iban === compact(other).toUpperCase())
  return iban
}

function assertModuleCopy () {
  const installed = resolve(repoRoot, 'e2e/node_modules/@dfx.swiss/wdk-protocol-fiat-dfx')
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
    emit({ step: 'module-copy', ok: true, files: source.length })
  } catch (error) {
    if (error instanceof NotRunError) throw error
    if (error?.code === 'ENOENT') throw mismatch()
    throw error
  }
}

function parseArgs (args) {
  const options = { rpc: DEFAULT_RPC, bundler: DEFAULT_BUNDLER, explorer: 'https://eth-sepolia.blockscout.com', follow: '0', account: 'all', asset: 'all', send: false, confirm: false }
  const valued = new Map([
    ['--seed-file', 'seedFile'], ['--asset', 'asset'],
    ['--rpc', 'rpc'], ['--bundler', 'bundler'], ['--account', 'account'], ['--lock', 'lock'], ['--out', 'out'],
    ['--record', 'record'], ['--safe-index', 'safeIndex'], ['--addresses-file', 'addressesFile'],
    ['--screenshots', 'screenshots'], ['--explorer', 'explorer'], ['--follow', 'follow']
  ])
  const seen = new Set()
  for (let i = 0; i < args.length; i++) {
    const name = args[i]
    if (name === '--send' || name === '--confirm') {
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
  if (!['USDT', 'ETH', 'all'].includes(options.asset)) throw new UsageError('--asset must be USDT, ETH or all')
  if (!['eoa', 'smart', 'all'].includes(options.account)) throw new UsageError('--account must be eoa, smart or all')
  if (options.account !== 'eoa') {
    if (!options.addressesFile) throw new UsageError('A Safe requires --addresses-file <path>')
    if (!options.safeIndex || /\D/.test(options.safeIndex) || !Number.isSafeInteger(Number(options.safeIndex))) {
      throw new UsageError('A Safe requires --safe-index <n> as a non-negative safe integer')
    }
    options.safeIndex = Number(options.safeIndex)
  }
  if (options.send !== options.confirm) throw new UsageError('--send and --confirm are both required to send')
  if (!/^(?:0|[1-9]\d*)$/.test(options.follow) || Number(options.follow) > 240) throw new UsageError('--follow must be an integer from 0 to 240')
  options.follow = Number(options.follow)
  if (options.send && (options.follow < 1 || !options.screenshots)) throw new UsageError('--send requires --follow and --screenshots so every sell reaches its booking with images')
  if (options.send && !options.record) throw new UsageError('Required argument missing: --record <file>')
  try {
    const explorer = new URL(options.explorer)
    if (!['http:', 'https:'].includes(explorer.protocol) || explorer.origin !== options.explorer || explorer.username || explorer.password) throw new Error()
  } catch { throw new UsageError('--explorer must be an HTTP or HTTPS origin') }
  let protocol
  try {
    protocol = new URL(options.rpc).protocol
  } catch {
    throw new UsageError('--rpc must use HTTP or HTTPS')
  }
  if (protocol !== 'http:' && protocol !== 'https:') throw new UsageError('--rpc must use HTTP or HTTPS')
  try { protocol = new URL(options.bundler).protocol } catch { throw new UsageError('--bundler must use HTTP or HTTPS') }
  if (protocol !== 'http:' && protocol !== 'https:') throw new UsageError('--bundler must use HTTP or HTTPS')
  return options
}

function prepareScreenshots (dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw new UsageError('--screenshots must be a non-symlink directory owned by the current user with mode 0700')
  }
}

async function screenshot (page, tools, asset, number, step, {
  widget = false, tx, reloads, keep = [], matchesState, deadline = Infinity
} = {}) {
  if (!tools.screenshots) return
  const ibans = tools.ibans.map(iban => compact(iban).toUpperCase())
  const found = await page.evaluate(({ values, keep }) => {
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
    for (const { value, elements: found } of holders) {
      if (found.length === 0) missing = true
      for (const el of found) {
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
      coversEvidence: matches.some(el => keep.some(value => compactText(el.innerText).includes(compactText(value))))
    }
  }, { values: ibans, keep })
  if (found.missing) throw new Error('IBAN-shaped text has no small element to mask')
  if (widget && found.text && found.count === 0) throw new Error('IBAN is visible in widget text but no element is masked')
  if (found.coversEvidence) throw new Error(`The mask would cover the evidence on ${step}`)
  const filePath = resolve(tools.screenshots, `${tools.runId}-${tools.kind}-${asset}-${number}-${step}.png`)
  const name = step === 'booking' ? 'booking' : tx ? 'explorer' : step
  const kind = name === 'explorer' ? name : `hybrid-${name}`
  const sha256 = await captureEvidenceImage(filePath, kind, () => page.screenshot({
    type: 'png',
    mask: [page.locator('[data-iban-mask="true"]'), page.locator('input[name="iban"]')],
    maskColor: '#000000'
  }), [asset, asset === 'USDT' ? USDT : undefined, tools.accountAddress, tx, ...keep], ibans, async () => {
    if (matchesState && !await matchesState()) return false
    return Date.now() < deadline
  })
  if (sha256 === undefined) return
  const shot = { step: name, file: basename(filePath), sha256, ...(tx ? { hash: tx } : {}) }
  emit({ step: 'screenshot', asset, ok: true, name, file: shot.file, sha256, ...(tx ? { hash: tx } : {}), ...(reloads === undefined ? {} : { reloads }) })
  return shot
}

async function screenshotExplorer (tools, asset, number, step, hash) {
  if (!tools.screenshots) return
  const context = await tools.browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1100 } })
  const page = await context.newPage()
  const deadline = Date.now() + 300_000
  let reloads = 0
  try {
    while (Date.now() < deadline) {
      if (reloads > 0) emit({ step: 'explorer-reload', asset, ok: true, hash, attempt: reloads })
      try {
        await page.goto(`${tools.explorer}/tx/${hash}`, { waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - Date.now()) })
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
      const shot = await screenshot(page, tools, asset, number, step, { tx: hash, reloads, keep: [hash], deadline })
      if (Date.now() >= deadline) break
      return shot
    }
    throw new Error(`Explorer ${tools.explorer} did not show ${hash} and Success within 5 minutes`)
  } finally {
    await context.close()
  }
}

async function readPrivateFile (path, label) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error()
    const text = (await file.readFile('utf8')).trim()
    if (!text) throw new Error()
    return text
  } catch {
    throw new NotRunError(`${label} must be a non-empty regular file owned by the current user with owner-only permissions (for example 0600), and must not be a symlink.`)
  } finally {
    if (file) await file.close().catch(() => {})
  }
}

function assertSingleWalletCopy () {
  const dfxWalletPath = createRequire(require.resolve('@dfx.swiss/wdk-protocol-fiat-dfx')).resolve('@tetherto/wdk-wallet')
  const wdkWalletPath = createRequire(require.resolve('@tetherto/wdk')).resolve('@tetherto/wdk-wallet')
  if (dfxWalletPath !== wdkWalletPath) {
    throw new NotRunError('not run: duplicate @tetherto/wdk-wallet copies; reinstall e2e with install-links=true')
  }
}

function packageVersion (name) {
  let dir = dirname(require.resolve(name))
  let parent = ''
  while (dir !== parent) {
    const candidate = resolve(dir, 'package.json')
    let parsed = null
    try {
      parsed = JSON.parse(readFileSync(candidate, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (parsed && parsed.name === name) {
      if (typeof parsed.version !== 'string' || parsed.version === '') throw new Error(`No version in ${name}`)
      return parsed.version
    }
    parent = dir
    dir = dirname(dir)
  }
  throw new Error(`No version in ${name}`)
}

function git (args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function workingTreeIsClean () {
  const entries = git(['ls-files', '-v', '-z']).split('\0')
  return !entries.some(entry => /^[Sa-z] /.test(entry)) && git(['status', '--porcelain']) === ''
}

function invocation () {
  const parts = [process.argv[0], process.argv[1]]
  for (let i = 2; i < process.argv.length; i++) {
    const name = process.argv[i]
    if (name === '--seed-file') {
      parts.push(name, '<seed-file>')
      i += 1
      continue
    }
    if (name === '--rpc' || name === '--bundler') {
      parts.push(name, name === '--rpc' ? '<rpc>' : '<bundler>')
      i += 1
      continue
    }
    parts.push(name)
  }
  return parts.join(' ')
}

function publicUrl (sellUrl) {
  const url = new URL(sellUrl)
  return { origin: url.origin, path: url.pathname, params: [...url.searchParams.keys()] }
}

function quantity (value, source) {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    throw new Error(`${source} was not a quantity`)
  }
  try {
    return BigInt(value)
  } catch {
    throw new Error(`${source} was not a quantity`)
  }
}

async function readVersion (preflight) {
  let response
  try {
    response = await fetch(`${API}/version`, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
  } catch (error) {
    const message = `https://dev.api.dfx.swiss/version unreachable (${error.message})`
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new Error(message)
  }
  if (!response.ok) {
    const message = `https://dev.api.dfx.swiss/version returned HTTP ${response.status}`
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new Error(message)
  }
  let body
  try {
    body = await readDfxJson(response)
  } catch {
    const message = 'https://dev.api.dfx.swiss/version returned no JSON'
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new Error(message)
  }
  let version = body
  if (body?.upstreams !== undefined) {
    const backend = body.upstreams && typeof body.upstreams === 'object' && !Array.isArray(body.upstreams)
      ? body.upstreams.backend
      : undefined
    if (!backend || typeof backend !== 'object' || Array.isArray(backend) || backend.status !== 'up' ||
      typeof backend.commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(backend.commit)) {
      const message = 'https://dev.api.dfx.swiss/version has no backend commit'
      if (preflight) throw new NotRunError(`not run: ${message}`)
      throw new Error(message)
    }
    version = backend
  } else if (typeof body?.commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(body.commit)) {
    const message = 'https://dev.api.dfx.swiss/version has no backend commit'
    if (preflight) throw new NotRunError(`not run: ${message}`)
    throw new Error(message)
  }
  return { commit: version.commit, startedAt: version.startedAt == null ? '' : String(version.startedAt) }
}

function releaseLocks (onError) {
  while (state.accountLocks.length) {
    try { state.send.release(state.accountLocks.pop()) } catch (error) { onError(error) }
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
    try { await stopEvidenceScans() } catch { console.error('real-sell failed: evidence cleanup failed') }
    releaseLocks(() => console.error('real-sell failed: lock release failed'))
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

async function openOut (path, seedFile) {
  let outputPath, seedPath
  try {
    outputPath = resolve(realpathSync(dirname(resolve(path))), basename(path))
    seedPath = resolve(realpathSync(dirname(resolve(seedFile))), basename(seedFile))
  } catch (error) {
    throw new UsageError(`--out or --seed-file parent cannot be resolved (${error.code || 'failed'})`)
  }
  if (outputPath === seedPath) throw new UsageError('--out must not name the seed file')
  let file
  try {
    file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  } catch (error) {
    if (error.code === 'EEXIST') throw new UsageError('--out must name a file that does not exist yet')
    throw new UsageError(`--out cannot be opened (${error.code || 'failed'})`)
  }
  const stat = await file.stat()
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    await file.close()
    throw new UsageError('--out must be a regular file owned by the current user with owner-only permissions')
  }
  await file.chmod(0o600)
  state.out = file
}

function quoteFields (quote) {
  return {
    cryptoAmount: quote?.cryptoAmount == null ? null : String(quote.cryptoAmount),
    fiatAmount: quote?.fiatAmount == null ? null : String(quote.fiatAmount),
    fee: quote?.fee == null ? null : String(quote.fee),
    rate: quote?.rate == null ? null : String(quote.rate)
  }
}

function assertSellUrl (sellUrl, ext) {
  rememberSecret(sellUrl)
  let url
  try {
    url = new URL(sellUrl)
  } catch {
    throw new Error('sellUrl is not a URL')
  }
  if (url.origin !== APP) throw new Error(`sellUrl origin is ${url.origin}`)
  if (url.pathname !== '/sell') throw new Error(`sellUrl path is ${url.pathname}`)
  if (url.searchParams.get('external-transaction-id') !== ext) {
    throw new Error('sellUrl external-transaction-id does not match')
  }
  const session = url.searchParams.get('session')
  if (!session) throw new Error('sellUrl has no session')
  rememberSecret(session)
  rememberSecret(encodeURIComponent(session))
  return session
}

async function readSellAssetId (session, asset) {
  let catalog
  try {
    const response = await fetch(`${API}/v1/asset?blockchains=Sepolia`, {
      headers: { authorization: `Bearer ${session}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    })
    if (!response.ok) throw new Error()
    catalog = parseNumbers(await readDfxText(response))
  } catch {
    throw new Error('DFX Sepolia asset catalog could not be read')
  }
  if (!Array.isArray(catalog)) throw new Error('DFX Sepolia asset catalog is not a list')
  const matches = catalog.filter(row => row?.name === asset && row.blockchain === 'Sepolia' && row.sellable === true)
  if (matches.length !== 1) throw new Error(`Expected one sellable Sepolia ${asset} in the DFX asset catalog`)
  const rawId = matches[0].id
  const assetId = numberText(rawId)
  if (typeof rawId !== 'object' || typeof assetId !== 'string' || !/^[1-9]\d*$/.test(assetId)) {
    throw new Error(`DFX Sepolia ${asset} has an invalid asset ID`)
  }
  return assetId
}

async function clickExactText (page, expected, timeoutMs, absentMessage) {
  const deadline = Date.now() + timeoutMs
  let lastCount = 0
  while (Date.now() <= deadline) {
    const outcome = await page.evaluate(wanted => {
      const compactText = el => (el.innerText || '').replace(/[\s\u00a0]/g, '')
      const shown = el => {
        const style = globalThis.getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden') return false
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }
      const matches = []
      for (const el of globalThis.document.querySelectorAll('body *')) {
        if (compactText(el) !== wanted) continue
        if ([...el.children].some(child => compactText(child) === wanted)) continue
        if (!shown(el)) continue
        matches.push(el)
      }
      if (matches.length !== 1) return { count: matches.length }
      matches[0].click()
      return { count: 1 }
    }, expected)
    lastCount = outcome.count
    if (outcome.count === 1) return
    await delay(250)
  }
  if (lastCount === 0) throw new Error(absentMessage)
  throw new Error(`${absentMessage} (${lastCount} matches)`)
}

function paymentCandidate (capture, ext, iban, spec) {
  if (capture.status !== 200 || !capture.body || capture.body.isValid !== true) return false
  const request = capture.request
  if (!request || request.externalTransactionId !== ext) return false
  if (compact(request.iban) !== compact(iban)) return false
  const asset = capture.body.asset
  if (asset?.name !== spec.asset || asset.blockchain !== 'Sepolia' ||
    typeof asset.id !== 'number' || capture.assetId !== spec.assetId || numberText(request.asset?.id) !== spec.assetId) return false
  if ((request.asset.name !== undefined && request.asset.name !== spec.asset) ||
    (request.asset.blockchain !== undefined && request.asset.blockchain !== 'Sepolia') ||
    (request.blockchain !== undefined && request.blockchain !== 'Sepolia')) return false
  if (!amountIsSale(numberText(request.amount), spec.amount, spec.decimals)) return false
  if (!amountIsSale(capture.amount, spec.amount, spec.decimals)) return false
  return true
}

function paymentFacts (capture, account) {
  const body = capture.body
  if (typeof body.id !== 'number' || !Number.isFinite(body.id)) throw new Error('paymentInfos response has no id')
  if (typeof body.depositAddress !== 'string' || !isAddress(body.depositAddress)) {
    throw new Error('paymentInfos depositAddress is not an address')
  }
  const depositAddress = getAddress(body.depositAddress)
  if (/^0x0{40}$/.test(depositAddress) || depositAddress === account) {
    throw new Error('paymentInfos depositAddress is zero or the sending account')
  }
  return {
    id: body.id,
    depositAddress,
    currency: currencyCode(body.currency)
  }
}

async function openSell (browser, sellUrl, iban, ext, spec, first, tools) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1100 } })
  const page = await context.newPage()
  page.setDefaultTimeout(45_000)
  const captures = []
  const pending = new Set()
  let contextClosed = false
  page.on('response', response => {
    let url
    try {
      url = new URL(response.url())
    } catch {
      return
    }
    if (url.origin !== API || url.pathname !== '/v1/sell/paymentInfos' || response.request().method() !== 'PUT') return
    const task = (async () => {
      const bodyText = await readDfxText(response)
      let body
      let exact
      try {
        body = JSON.parse(bodyText)
        exact = parseNumbers(bodyText)
      } catch {
        captures.push({ captureError: 'response body is not JSON' })
        return
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        captures.push({ captureError: 'response body is not a JSON object' })
        return
      }
      let request
      try {
        request = parseNumbers(response.request().postData() ?? 'null')
      } catch {
        captures.push({ captureError: 'request body is not JSON' })
        return
      }
      if (request === null || typeof request !== 'object' || Array.isArray(request)) {
        captures.push({ captureError: 'request body is missing or not a JSON object' })
        return
      }
      captures.push({ status: response.status(), request, body, amount: numberText(exact.amount), assetId: numberText(exact.asset?.id) })
    })().catch(error => captures.push({
      captureError: error instanceof ObservedResponseLengthError ? error.message : 'a paymentInfos response could not be read'
    }))
    pending.add(task)
    task.finally(() => pending.delete(task))
  })
  try {
    await page.goto(sellUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    if (tools.screenshots) {
      await page.waitForFunction(() => {
        const text = globalThis.document.body?.innerText || ''
        return text.includes('Add or select your IBAN') || text.includes('Payment Information')
      }, null, { timeout: 60_000 })
      tools.caseShots.push(await screenshot(page, tools, spec.asset, '01', 'widget-loaded', { widget: true }))
    }
    let preselected = false
    if (!first) {
      const deadline = Date.now() + 60_000
      let opened = false
      while (Date.now() <= deadline) {
        const count = await page.evaluate(wanted => {
          const text = el => (el.innerText || '').replace(/[\s\u00a0]/g, '')
          const matches = [...globalThis.document.querySelectorAll('body *')].filter(el => {
            const rect = el.getBoundingClientRect()
            const style = globalThis.getComputedStyle(el)
            return text(el) === wanted && ![...el.children].some(child => text(child) === wanted) && rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
          })
          if (matches.length === 1) matches[0].click()
          return matches.length
        }, compact('Add or select your IBAN'))
        if (count === 1) {
          opened = true
          break
        }
        if (captures.some(capture => paymentCandidate(capture, ext, iban, spec))) {
          preselected = true
          break
        }
        await delay(250)
      }
      if (!opened && !preselected) throw new Error('Add or select your IBAN is not shown')
    } else {
      await clickExactText(page, compact('Add or select your IBAN'), 60_000, 'Add or select your IBAN is not shown')
    }
    if (first) {
      const input = page.locator('input[name="iban"]')
      await input.waitFor({ state: 'visible', timeout: 30_000 })
      await input.fill(iban)
      const button = page.getByText(/^ADD BANK ACCOUNT$/i, { exact: true })
      if (await button.count() !== 1) throw new Error('Expected exactly one ADD BANK ACCOUNT element')
      const matchingOption = await page.evaluate(wanted => {
        const text = node => (node.innerText || '').replace(/[\s\u00a0]/g, '')
        return [...globalThis.document.querySelectorAll('body *')].some(el => {
          const rect = el.getBoundingClientRect()
          const style = globalThis.getComputedStyle(el)
          return text(el) === wanted && ![...el.children].some(child => text(child) === wanted) && rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
        })
      }, compact(iban))
      if (matchingOption) throw new Error('IBAN option already exists in the first case for this account')
      await button.click()
    } else if (!preselected) {
      await clickExactText(page, compact(iban), 30_000, 'No IBAN option matches the invented IBAN')
    }
    // The widget PUTs paymentInfos more than once and may switch fiat, so the visible address has to stay still.
    const deadline = Date.now() + PAYMENT_TIMEOUT_MS
    const beforePaymentDeadline = read => readBeforeDeadline(deadline, read, 'Payment Information deadline reached')
    let stableKey = null
    let stableSince = 0
    let facts = null
    let acceptedKey = null
    let rejected = null
    while (Date.now() <= deadline) {
      await beforePaymentDeadline(() => Promise.allSettled([...pending]))
      const unreadable = captures.find(capture => capture.captureError)
      if (unreadable) throw new Error(unreadable.captureError)
      const matches = captures.filter(capture => paymentCandidate(capture, ext, iban, spec))
      const latest = matches[matches.length - 1]
      if (latest) {
        let next = null
        try {
          next = paymentFacts(latest, tools.accountAddress)
        } catch (error) {
          rejected = error
          stableKey = null
          stableSince = 0
        }
        if (next) {
          rejected = null
          const heading = await beforePaymentDeadline(() => page.getByRole('heading', { name: 'Payment Information', exact: true }).isVisible())
          const text = await beforePaymentDeadline(() => page.locator('body').innerText({ timeout: Math.max(1, deadline - Date.now()) }))
          const visible = text.toLowerCase().includes(next.depositAddress.toLowerCase())
          const key = `${matches.length}:${next.id}:${next.depositAddress}:${next.currency}`
          if (heading && visible && key === stableKey && Date.now() - stableSince >= PAYMENT_QUIET_MS) {
            facts = next
            acceptedKey = key
            break
          }
          if (heading && visible && key !== stableKey) {
            stableKey = key
            stableSince = Date.now()
          }
          if (!heading || !visible) {
            stableKey = null
            stableSince = 0
          }
        }
      }
      await delay(Math.min(250, Math.max(0, deadline - Date.now())))
    }
    if (!facts) throw rejected || new Error(captures.find(capture => capture.captureError)?.captureError ??
      'No valid paymentInfos response with the deposit address visible')
    if (tools.screenshots) {
      tools.caseShots.push(await beforePaymentDeadline(() => screenshot(page, tools, spec.asset, '02', 'payment-information', {
        widget: true, keep: [facts.depositAddress], deadline
      })))
    }
    const text = await beforePaymentDeadline(() => page.locator('body').innerText({ timeout: Math.max(1, deadline - Date.now()) }))
    await beforePaymentDeadline(() => context.close())
    contextClosed = true
    await beforePaymentDeadline(() => Promise.allSettled([...pending]))
    const unreadable = captures.find(capture => capture.captureError)
    if (unreadable) throw new Error(unreadable.captureError)
    const matches = captures.filter(capture => paymentCandidate(capture, ext, iban, spec))
    const latest = matches[matches.length - 1]
    let confirmedKey = null
    if (latest) {
      try {
        const confirmed = paymentFacts(latest, tools.accountAddress)
        confirmedKey = `${matches.length}:${confirmed.id}:${confirmed.depositAddress}:${confirmed.currency}`
      } catch {
        confirmedKey = null
      }
    }
    const visible = text.toLowerCase().includes(facts.depositAddress.toLowerCase())
    if (confirmedKey !== acceptedKey || !visible) {
      throw new Error('paymentInfos changed after the address was taken')
    }
    if (facts.currency !== 'EUR') throw new Error('Confirmed paymentInfos currency is not EUR')
    return facts
  } finally {
    if (!contextClosed) await context.close()
  }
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

async function waitForReceipt (provider, hash) {
  const deadline = Date.now() + RECEIPT_TIMEOUT_MS
  const timeoutMessage = `Receipt for ${hash} was not available within 4 minutes`
  while (Date.now() < deadline) {
    const receipt = await readBeforeDeadline(deadline, () => provider.getTransactionReceipt(hash), timeoutMessage)
    if (receipt) {
      if (receipt.hash?.toLowerCase() !== hash.toLowerCase() || receipt.logs.some(log => log.removed === true)) {
        throw new Error('Receipt has an unexpected hash or removed log')
      }
      return receipt
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await delay(Math.min(2_000, remaining))
  }
  throw new Error(timeoutMessage)
}

function addressOf (topic) {
  if (typeof topic !== 'string' || topic.length < 40) throw new Error('Transfer topic is not an address')
  return getAddress(`0x${topic.slice(-40)}`)
}

function assertTransfer (operationLogs, account, depositAddress, amount) {
  const logs = operationLogs.filter(log => {
    return getAddress(log.address) === USDT && log.topics[0]?.toLowerCase() === TRANSFER_TOPIC.toLowerCase()
  })
  if (logs.length !== 1) throw new Error(`Expected exactly one USDT Transfer log, found ${logs.length}`)
  const from = addressOf(logs[0].topics[1])
  const to = addressOf(logs[0].topics[2])
  const value = BigInt(logs[0].data)
  if (from !== account) throw new Error('USDT Transfer from is not the account')
  if (to !== depositAddress) throw new Error('USDT Transfer to is not the deposit address')
  if (value !== amount) throw new Error(`USDT Transfer value is ${value}; expected ${amount}`)
}

async function bindEoaReceipt (provider, hash, receipt, account, nonceBefore) {
  if (getAddress(receipt.from) !== account) throw new Error('Receipt from is not the account')
  const tx = await readBeforeDeadline(Date.now() + RECEIPT_TIMEOUT_MS, () => provider.getTransaction(hash), 'Transaction read timed out')
  if (!tx || !isTransactionHash(tx.hash) || tx.hash.toLowerCase() !== hash.toLowerCase()) {
    throw new Error(`Transaction ${hash} was not returned by the RPC`)
  }
  if (getAddress(tx.from) !== account || tx.nonce !== nonceBefore) throw new Error('Transaction sender or nonce differs from the send')
  state.send.finish(receipt.status)
  if (receipt.status !== 1) throw new Error(`Receipt status is ${receipt.status}; expected 1`)
  return tx
}

async function assertChain (provider, hash, receipt, spec, account, depositAddress, nonceBefore) {
  const tx = await bindEoaReceipt(provider, hash, receipt, account, nonceBefore)
  if (spec.asset === 'USDT') {
    if (!tx.to || getAddress(tx.to) !== USDT) throw new Error('USDT transaction to is not the token contract')
    if (!receipt.to || getAddress(receipt.to) !== USDT) throw new Error('USDT receipt to is not the token contract')
    assertTransfer(receipt.logs, account, depositAddress, spec.amount)
  } else {
    if (!tx.to || getAddress(tx.to) !== depositAddress) throw new Error('ETH transaction to is not the deposit address')
    if (tx.value !== spec.amount) throw new Error(`ETH value is ${tx.value}; expected ${spec.amount}`)
  }
  if (typeof receipt.gasUsed !== 'bigint' || typeof receipt.gasPrice !== 'bigint') {
    throw new Error('Receipt has no gasUsed or gasPrice')
  }
  return { gasCost: receipt.gasUsed * receipt.gasPrice, value: tx.value }
}

// Lagging public RPC nodes can report block not found or header not found for a receipt block.
async function readAtBlock (blockNumber, read) {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) throw new Error('A fixed block number is required')
  const deadline = Date.now() + 60_000
  while (true) {
    try {
      return await readBeforeDeadline(deadline, read, 'Fixed-block read deadline reached')
    } catch (error) {
      const pending = [error]
      const seen = new Set()
      let blockNotFound = false
      while (pending.length) {
        const item = pending.pop()
        if (!item || typeof item !== 'object' || seen.has(item)) continue
        seen.add(item)
        if (item.code === -32001 || (typeof item.message === 'string' && /(?:block|header) not found/i.test(item.message))) {
          blockNotFound = true
          break
        }
        pending.push(item.error, item.info)
      }
      if (!blockNotFound || Date.now() + 2_000 >= deadline) throw error
      await delay(2_000)
      recordRetry('readAtBlock', error)
    }
  }
}

async function readBalances (provider, usdt, account, blockTag) {
  const read = fn => typeof blockTag === 'number' ? readAtBlock(blockTag, fn) : fn()
  const [usdtBalance, ethBalance, nonce] = await Promise.all([
    read(() => usdt.balanceOf(account, { blockTag })),
    read(() => provider.getBalance(account, blockTag)),
    read(() => provider.getTransactionCount(account, blockTag))
  ])
  return { usdtBalance, ethBalance, nonce: BigInt(nonce) }
}

function assertAfter (spec, before, after, gasCost) {
  if (after.nonce !== before.nonce + 1n) {
    throw new Error(`Nonce is ${after.nonce}; expected ${before.nonce + 1n}`)
  }
  if (spec.asset === 'USDT') {
    const expected = before.usdtBalance - spec.amount
    if (after.usdtBalance !== expected) {
      throw new Error(`USDT balance is ${after.usdtBalance}; expected ${expected}`)
    }
  } else {
    const expected = before.ethBalance - spec.amount - gasCost
    if (after.ethBalance !== expected) {
      throw new Error(`ETH balance is ${after.ethBalance}; expected ${expected}`)
    }
  }
}

async function readTransactionList (session, deadline) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error('Transaction list deadline reached')
  const response = await fetch(`${API}/v1/transaction`, {
    redirect: 'error',
    signal: AbortSignal.timeout(Math.min(remaining, 20_000)),
    headers: { authorization: `Bearer ${session}` }
  })
  if (Date.now() >= deadline) throw new Error('Transaction list deadline reached')
  if (!response.ok) throw new Error(`GET /v1/transaction HTTP ${response.status}`)
  const text = await readDfxText(response)
  let rows
  let exact
  try {
    rows = JSON.parse(text)
    exact = parseNumbers(text)
  } catch (error) {
    state.send.noteError(error)
    throw new Error('GET /v1/transaction did not return JSON')
  }
  if (!Array.isArray(rows)) throw new Error('GET /v1/transaction did not return a list')
  // Keep the original record fields and the exact decimal text of each amount.
  for (const [index, row] of rows.entries()) {
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      row.inputAmount = numberText(exact[index].inputAmount)
      row.outputAmount = numberText(exact[index].outputAmount)
    }
  }
  if (Date.now() >= deadline) throw new Error('Transaction list deadline reached')
  return rows
}

async function findTransaction (session, hash) {
  const deadline = Date.now() + BACKEND_TIMEOUT_MS
  let lastError = null
  while (Date.now() < deadline) {
    let rows
    try {
      rows = await readTransactionList(session, deadline)
      lastError = null
    } catch (error) {
      state.send.noteError(error)
      lastError = error
    }
    if (rows) {
      const hits = transactionHashMatches(rows, hash)
      if (Date.now() >= deadline) break
      if (hits.length > 1) throw new Error(`GET /v1/transaction returned ${hits.length} rows for this inputTxId`)
      if (hits.length === 1) return hits[0]
    }
    if (Date.now() + BACKEND_POLL_MS > deadline) break
    await delay(BACKEND_POLL_MS)
    if (lastError) recordRetry('findTransaction', lastError)
  }
  if (lastError) throw new Error(`GET /v1/transaction failed: ${lastError.message}`)
  throw new Error('No transaction with this inputTxId within 10 minutes')
}

function transactionHashMatches (rows, hash) {
  if (rows.some(row => row?.inputTxId != null && typeof row.inputTxId !== 'string')) {
    throw new Error('Backend inputTxId is not a string')
  }
  return rows.filter(row => isTransactionHash(row?.inputTxId) && row.inputTxId.toLowerCase() === hash.toLowerCase())
}

function assertBackend (entry, spec, ext) {
  if (entry.inputBlockchain !== 'Sepolia') throw new Error('Backend inputBlockchain is not Sepolia')
  if (entry.type !== 'Sell') throw new Error(`Backend type is ${entry.type}; expected Sell`)
  if (entry.inputAsset !== spec.asset) throw new Error(`Backend inputAsset is ${entry.inputAsset}; expected ${spec.asset}`)
  if (!amountIsSale(entry.inputAmount, spec.amount, spec.decimals)) {
    throw new Error(`Backend inputAmount does not match ${formatUnits(spec.amount, spec.decimals)}`)
  }
  if (entry.externalTransactionId !== ext) throw new Error('Backend externalTransactionId does not match')
  if (typeof entry.uid !== 'string' || entry.uid === '') throw new Error('Backend uid is missing')
  if (entry.id == null || String(entry.id).trim() === '') throw new Error('Backend id is missing')
  if (typeof entry.state !== 'string') throw new Error('Backend state is not a string')
  return {
    id: entry.id,
    uid: entry.uid,
    type: entry.type,
    state: entry.state,
    inputTxId: entry.inputTxId,
    inputAmount: entry.inputAmount,
    inputAsset: entry.inputAsset,
    externalTransactionId: entry.externalTransactionId
  }
}

function assertSellPayout (entry) {
  const amount = amountInUnits(entry.outputAmount, 2)
  if (amount === null || amount <= 0n) throw new Error('Backend outputAmount is not a positive EUR amount with at most two decimal places')
  if (entry.outputAsset !== 'EUR') throw new Error(`Backend outputAsset is ${entry.outputAsset}; expected EUR`)
}

function assertDetail (detail, spec, currency, label) {
  if (detail?.status !== 'in_progress' && detail?.status !== 'completed') {
    throw new Error(`Module ${label} status is ${detail?.status}`)
  }
  if (detail.cryptoAsset !== spec.asset) throw new Error(`Module ${label} cryptoAsset is ${detail.cryptoAsset}`)
  if (detail.fiatCurrency !== currency) throw new Error(`Module ${label} fiatCurrency is ${detail.fiatCurrency}`)
  return { cryptoAsset: detail.cryptoAsset, fiatCurrency: detail.fiatCurrency, status: detail.status }
}

async function followTransaction (tools, session, hash, spec, ext, uid, currency, initialEntry, deadline) {
  let previous = null
  let entry = initialEntry
  while (true) {
    if (entry.state !== previous) {
      emit({ step: 'follow', asset: spec.asset, ok: true, state: entry.state, time: new Date().toISOString() })
      previous = entry.state
    }
    if (FAILED_STATES.has(entry.state) || entry.state === 'ReturnPending') throw new Error(`Backend reached failed state ${entry.state}`)
    if (entry.state === 'PayoutInProgress' || entry.state === 'Completed') {
      assertSellPayout(entry)
      return await assertBookedModuleStatus(tools, session, hash, spec, ext, currency, entry, deadline)
    }
    if (Date.now() + 30_000 >= deadline) throw new Error('Follow timed out before payout')
    await delay(30_000)
    if (Date.now() >= deadline) throw new Error('Follow timed out before payout')
    entry = await readFollowTransaction(session, hash, deadline)
    const checked = assertBackend(entry, spec, ext)
    if (checked.uid !== uid) throw new Error('Follow transaction uid changed')
  }
}

async function readFollowTransaction (session, hash, deadline) {
  const body = await readTransactionList(session, deadline)
  const hits = transactionHashMatches(body, hash)
  if (Date.now() >= deadline) throw new Error('Transaction list deadline reached')
  if (hits.length !== 1) throw new Error(`Follow found ${hits.length} rows for this inputTxId`)
  return hits[0]
}

async function refreshCompletedSale (session, hash, spec, ext, entry, deadline) {
  const current = await readFollowTransaction(session, hash, deadline)
  const checked = assertBackend(current, spec, ext)
  if (entry.state !== 'PayoutInProgress' || checked.state !== 'Completed' || checked.uid !== entry.uid || checked.id !== entry.id) {
    throw new Error('Backend did not confirm the same sale advancing to Completed')
  }
  assertSellPayout(current)
  return current
}

async function assertBookedModuleStatus (tools, session, hash, spec, ext, currency, entry, deadline) {
  const read = (id, options) => readBeforeDeadline(deadline,
    () => tools.fiat.getTransactionDetail(id, options), 'Follow timed out reading the booked sale')
  const readStatuses = async () => [
    assertDetail(await read(ext, { idType: 'externalTransactionId' }), spec, currency, 'externalTransactionId').status,
    assertDetail(await read(entry.uid), spec, currency, 'uid').status
  ]
  let statuses = await readStatuses()
  if (entry.state === 'PayoutInProgress' && statuses.includes('completed')) {
    if (statuses[0] === 'completed' && statuses[1] !== 'completed') throw new Error('Module status regressed between detail lookups')
    entry = await refreshCompletedSale(session, hash, spec, ext, entry, deadline)
    if (statuses.includes('in_progress')) statuses = await readStatuses()
  }
  const expected = entry.state === 'Completed' ? 'completed' : 'in_progress'
  if (Date.now() >= deadline) throw new Error('Follow timed out verifying the booked sale')
  if (statuses.some(status => status !== expected)) throw new Error(`Module status does not match the backend sale state ${entry.state}`)
  return entry
}

function assertRecordPath (path, seedFile, outPath) {
  let recordPath
  let seedPath
  try {
    recordPath = resolve(realpathSync(dirname(resolve(path))), basename(path))
    seedPath = resolve(realpathSync(dirname(resolve(seedFile))), basename(seedFile))
  } catch (error) {
    throw new UsageError(`--record or --seed-file parent cannot be resolved (${error.code || 'failed'})`)
  }
  if (recordPath === seedPath) throw new UsageError('--record must not name the seed file')
  if (outPath) {
    let otherPath
    try {
      otherPath = resolve(realpathSync(dirname(resolve(outPath))), basename(outPath))
    } catch (error) {
      throw new UsageError(`--out parent cannot be resolved (${error.code || 'failed'})`)
    }
    if (recordPath === otherPath) throw new UsageError('--record must not name the --out file')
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
  const text = redact(JSON.stringify(record, null, 2))
  JSON.parse(text)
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

async function sendOnce (account, spec, depositAddress) {
  state.send.begin()
  const sent = spec.asset === 'USDT'
    ? await account.transfer({ token: USDT, recipient: depositAddress, amount: spec.amount })
    : await account.sendTransaction({ to: depositAddress, value: spec.amount })
  if (typeof sent?.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(sent.hash)) {
    throw new Error('WDK did not return a transaction hash')
  }
  state.send.noteHash(sent.hash)
  return sent.hash
}

async function bundlerRequest (url, method) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }),
    signal: AbortSignal.timeout(20_000),
    redirect: 'error'
  })
  if (!response.ok) throw new Error(`Bundler ${method} returned HTTP ${response.status}`)
  let body
  try {
    body = await response.json()
  } catch (error) {
    throw new Error(`Bundler ${method} returned no JSON (${error.message})`)
  }
  if (body.error || body.result === undefined) throw new Error(`Bundler ${method} failed`)
  return body.result
}

async function checkBundler (url) {
  let chain
  let entries
  try {
    chain = await bundlerRequest(url, 'eth_chainId')
    entries = await bundlerRequest(url, 'eth_supportedEntryPoints')
  } catch (error) {
    if (error instanceof NotRunError) throw error
    if (error instanceof Error && /Bundler /.test(error.message)) throw error
    throw new NotRunError(`not run: bundler unreachable (${error.message})`)
  }
  if (chain !== '0xaa36a7' || !Array.isArray(entries) || !entries.some(entry => String(entry).toLowerCase() === ENTRY_POINT.toLowerCase())) {
    throw new Error('bundler chain or EntryPoint v0.7 mismatch')
  }
}

async function waitForUserOperation (account, hash) {
  const deadline = Date.now() + RECEIPT_TIMEOUT_MS
  const timeoutMessage = `User operation ${hash} was not included within 4 minutes`
  let previousReadError
  while (Date.now() < deadline) {
    if (previousReadError) recordRetry('waitForUserOperation', previousReadError)
    let receipt
    let readError
    try {
      receipt = await readBeforeDeadline(deadline, () => account.getUserOperationReceipt(hash), timeoutMessage)
    } catch (error) {
      state.send.noteError(error)
      readError = error
    }
    if (receipt) return receipt
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await delay(Math.min(2_000, remaining))
    previousReadError = readError
  }
  throw new Error(timeoutMessage)
}

function assertUserOperation (receipt, hash, safe) {
  if (receipt.status !== 1) throw new Error('Bundling transaction receipt status is not 1')
  const boundaries = receipt.logs.filter(log => log.address.toLowerCase() === ENTRY_POINT.toLowerCase() &&
    [USER_OP_TOPIC, BEFORE_EXECUTION_TOPIC].includes(log.topics[0]?.toLowerCase()))
  const matches = boundaries.filter(log => log.topics[0]?.toLowerCase() === USER_OP_TOPIC &&
    log.topics[1]?.toLowerCase() === hash.toLowerCase())
  if (matches.length !== 1 || matches[0].topics[2]?.toLowerCase() !== zeroPadValue(safe, 32).toLowerCase()) {
    throw new Error('Expected exactly one UserOperationEvent for the hash and Safe')
  }
  const event = matches[0]
  const start = operationStart(boundaries, event, BEFORE_EXECUTION_TOPIC,
    log => Number.isSafeInteger(log.index) ? log.index : null, message => { throw new Error(message) })
  const [, success, gasCost] = AbiCoder.defaultAbiCoder().decode(['uint256', 'bool', 'uint256', 'uint256'], event.data)
  state.send.finish(receipt.status)
  if (success !== true) throw new Error('UserOperationEvent success is false')
  const end = event.index
  const logs = receipt.logs.filter(log => log.index > start && log.index < end)
  return { gasCost, logs }
}

async function assetBalance (provider, usdt, spec, address, blockTag) {
  const read = () => spec.asset === 'USDT' ? usdt.balanceOf(address, { blockTag }) : provider.getBalance(address, blockTag)
  return typeof blockTag === 'number' ? readAtBlock(blockTag, read) : read()
}

async function fundSafe (eoa, safe, cases, provider, usdt, evidence, tools) {
  const tokenAmount = cases.reduce((sum, spec) => sum + (spec.asset === 'USDT' ? spec.amount : 0n), 0n)
  const ethAmount = cases.reduce((sum, spec) => sum + (spec.asset === 'ETH' ? spec.amount : 0n), SAFE_GAS)
  let fundingBlock
  const sender = getAddress(await eoa.getAddress())
  for (const spec of [{ asset: 'USDT', amount: tokenAmount }, { asset: 'ETH', amount: ethAmount }]) {
    if (spec.amount === 0n) continue
    state.asset = spec.asset
    const nonceBefore = await provider.getTransactionCount(sender, 'pending')
    const hash = await sendOnce(eoa, spec, safe)
    emit({ step: 'funding-send', asset: spec.asset, ok: true, hash })
    const receipt = await waitForReceipt(provider, hash)
    await bindEoaReceipt(provider, hash, receipt, sender, nonceBefore)
    state.receiptBlock = Math.max(state.receiptBlock, receipt.blockNumber)
    fundingBlock = receipt.blockNumber
    const to = getAddress(safe)
    const balanceBefore = await assetBalance(provider, usdt, spec, safe, receipt.blockNumber - 1)
    const balanceAfter = await assetBalance(provider, usdt, spec, safe, receipt.blockNumber)
    if (balanceAfter - balanceBefore !== spec.amount) throw new Error('Funding balance did not increase by the funded amount in the receipt block')
    const shot = await screenshotExplorer(tools, spec.asset, '00', 'funding', hash)
    const funding = {
      hash,
      role: 'funding',
      from: getAddress(receipt.from),
      to,
      balanceBefore: balanceBefore.toString(),
      balanceAfter: balanceAfter.toString()
    }
    if (shot) funding.screenshots = [shot]
    evidence.txs.push(funding)
    emit({ step: 'funding-receipt', asset: spec.asset, ok: true, hash, status: receipt.status })
  }
  const [tokenBalance, ethBalance, code] = await Promise.all([
    readAtBlock(fundingBlock, () => usdt.balanceOf(safe, { blockTag: fundingBlock })),
    readAtBlock(fundingBlock, () => provider.getBalance(safe, fundingBlock)),
    readAtBlock(fundingBlock, () => provider.getCode(safe, fundingBlock))
  ])
  if (tokenBalance !== tokenAmount || ethBalance !== ethAmount || code !== '0x') throw new Error('Safe funding balances or code do not match')
  emit({ step: 'funding-balances', asset: null, ok: true, usdt: tokenBalance, eth: ethBalance, deployed: false })
}

async function checkSafePrefund (account, cases) {
  let prefund = 0n
  try {
    for (const { spec, payment: { depositAddress: recipient } } of cases) {
      const quote = spec.asset === 'USDT'
        ? await account.quoteTransfer({ token: USDT, recipient, amount: spec.amount })
        : await account.quoteSendTransaction({ to: recipient, value: spec.amount })
      if (typeof quote?.fee !== 'bigint' || quote.fee < 0n) throw new Error('WDK quote fee was not a non-negative bigint')
      prefund += quote.fee
    }
    if (prefund > SAFE_GAS) throw new Error(`Safe gas reserve ${SAFE_GAS} wei is below the summed bundler prefund ${prefund} wei`)
    emit({ step: 'safe-prefund', asset: null, ok: true, reserve: SAFE_GAS, prefund })
  } catch (error) {
    emit({ step: 'safe-prefund', asset: null, ok: false, reserve: SAFE_GAS, prefund })
    throw error
  }
}

async function prepareCase (spec, tools, evidence) {
  state.asset = spec.asset
  tools.caseShots = []
  const ext = `wdk-real-sell-${tools.runId}-${tools.kind}-${spec.asset}`
  let step = 'quoteSell'
  try {
    const quote = await tools.fiat.quoteSell({
      cryptoAsset: spec.asset,
      fiatCurrency: 'EUR',
      cryptoAmount: spec.amount
    })
    if (quote.cryptoAmount !== spec.amount || typeof quote.fiatAmount !== 'bigint' || quote.fiatAmount <= 0n) {
      throw new Error('DFX sell quote does not match the selected amount')
    }
    emit({ step, asset: spec.asset, ok: true, ...quoteFields(quote) })

    step = 'sellUrl'
    if (tools.kind === 'smart') {
      const deployed = (await tools.provider.getCode(tools.accountAddress)) !== '0x'
      emit({ step: 'safe-code', asset: spec.asset, ok: true, deployed })
      if (tools.first && deployed) throw new Error('First Safe sell must authenticate before deployment')
    }
    const sold = await tools.fiat.sell({
      cryptoAsset: spec.asset,
      fiatCurrency: 'EUR',
      cryptoAmount: spec.amount,
      config: { externalTransactionId: ext }
    })
    const session = assertSellUrl(sold?.sellUrl, ext)
    const sellOrigin = new URL(sold.sellUrl).origin
    if (!evidence.widgetOrigin) evidence.widgetOrigin = sellOrigin
    else if (evidence.widgetOrigin !== sellOrigin) throw new Error('Sell URL origin changed during the run')
    emit({ step, asset: spec.asset, ok: true, externalTransactionId: ext, ...publicUrl(sold.sellUrl) })

    if (tools.kind === 'smart') {
      step = 'user'
      const response = await fetch(`${API}/v2/user`, { headers: { authorization: `Bearer ${session}` }, redirect: 'error', signal: AbortSignal.timeout(20_000) })
      if (response.status !== 200 || !profileHasAddress(await readDfxJson(response), tools.accountAddress)) {
        throw new Error('Session user does not contain the Safe address or did not return HTTP 200')
      }
      emit({ step, asset: spec.asset, ok: true, status: response.status })
    }

    step = 'paymentInfos'
    const paymentSpec = { ...spec, assetId: await readSellAssetId(session, spec.asset) }
    const payment = await openSell(tools.browser, sold.sellUrl, tools.iban, ext, paymentSpec, tools.first, tools)
    emit({
      step,
      asset: spec.asset,
      ok: true,
      id: payment.id,
      depositAddress: payment.depositAddress,
      currency: payment.currency
    })
    return { spec: paymentSpec, ext, session, payment, caseShots: tools.caseShots }
  } catch (error) {
    emit({ step, asset: spec.asset, ok: false, error: redact(error?.message ?? error) })
    throw error
  }
}

async function runCase ({ spec, ext, session, payment, caseShots }, tools, evidence) {
  if (!tools.send) return
  state.asset = spec.asset
  tools.caseShots = caseShots
  let step = 'balances-before'
  try {
    const currentBlock = await tools.provider.getBlockNumber()
    if (!Number.isSafeInteger(currentBlock)) throw new Error('eth_blockNumber was not a safe integer')
    const beforeBlock = Math.max(currentBlock, state.receiptBlock)
    const before = await readBalances(tools.provider, tools.usdt, tools.accountAddress, beforeBlock)
    const depositBefore = await assetBalance(tools.provider, tools.usdt, spec, payment.depositAddress, beforeBlock)
    emit({
      step,
      asset: spec.asset,
      ok: true,
      usdt: before.usdtBalance.toString(),
      eth: before.ethBalance.toString(),
      nonce: before.nonce.toString(),
      deposit: depositBefore.toString()
    })

    step = 'send'
    const nonceBefore = tools.kind === 'smart' ? undefined : await tools.provider.getTransactionCount(tools.accountAddress, 'pending')
    const sentHash = await sendOnce(tools.account, spec, payment.depositAddress)
    emit({ step, asset: spec.asset, ok: true, hash: sentHash })

    step = 'receipt'
    let hash = sentHash
    let userReceipt
    if (tools.kind === 'smart') {
      userReceipt = await waitForUserOperation(tools.account, sentHash)
      const transactionHash = userReceipt.receipt?.transactionHash
      if (!isTransactionHash(transactionHash)) throw new Error('Bundler receipt has no transaction hash')
      hash = transactionHash
      state.send.noteHash(hash)
      if (userReceipt.logs?.some(log => log.removed === true) || userReceipt.receipt.logs?.some(log => log.removed === true)) {
        throw new Error('Bundler receipt contains a removed log')
      }
    }
    const receipt = await waitForReceipt(tools.provider, hash)
    state.receiptBlock = Math.max(state.receiptBlock, receipt.blockNumber)
    let gasCost
    if (tools.kind === 'smart') {
      const operation = assertUserOperation(receipt, sentHash, tools.accountAddress)
      gasCost = operation.gasCost
      if (userReceipt.success !== true) throw new Error('Bundler receipt reports a failed user operation')
      if (spec.asset === 'USDT') assertTransfer(operation.logs, tools.accountAddress, payment.depositAddress, spec.amount)
    } else {
      gasCost = (await assertChain(tools.provider, hash, receipt, spec, tools.accountAddress, payment.depositAddress, nonceBefore)).gasCost
    }
    const depositPrevious = await assetBalance(tools.provider, tools.usdt, spec, payment.depositAddress, receipt.blockNumber - 1)
    const depositCurrent = await assetBalance(tools.provider, tools.usdt, spec, payment.depositAddress, receipt.blockNumber)
    if (depositCurrent !== depositPrevious + spec.amount) throw new Error('Deposit balance did not increase by the exact amount in the receipt block')
    emit({ step: 'deposit-block-balances', asset: spec.asset, ok: true, previous: depositPrevious, current: depositCurrent })
    if (tools.kind === 'smart' && (await readAtBlock(receipt.blockNumber, () => tools.provider.getCode(tools.accountAddress, receipt.blockNumber))) === '0x') {
      throw new Error('Safe has no code after the user operation')
    }
    emit({
      step,
      asset: spec.asset,
      ok: true,
      hash,
      status: receipt.status,
      block: String(receipt.blockNumber),
      gasUsed: receipt.gasUsed.toString(),
      effectiveGasPrice: receipt.gasPrice.toString()
    })
    step = 'explorer'
    const depositShot = await screenshotExplorer(tools, spec.asset, '03', 'deposit', hash)
    if (depositShot) tools.caseShots.push(depositShot)

    step = 'balances-after'
    const after = await readBalances(tools.provider, tools.usdt, tools.accountAddress, receipt.blockNumber)
    let balanceBefore = before
    if (tools.kind === 'smart') {
      const entryPoint = new Contract(ENTRY_POINT, ['function balanceOf(address) view returns (uint256)'], tools.provider)
      const [blockBefore, entryPointBefore, entryPointAfter] = await Promise.all([
        readBalances(tools.provider, tools.usdt, tools.accountAddress, receipt.blockNumber - 1),
        readAtBlock(receipt.blockNumber - 1, () => entryPoint.balanceOf(tools.accountAddress, { blockTag: receipt.blockNumber - 1 })),
        readAtBlock(receipt.blockNumber, () => entryPoint.balanceOf(tools.accountAddress, { blockTag: receipt.blockNumber }))
      ])
      balanceBefore = blockBefore
      const ethAmount = spec.asset === 'ETH' ? spec.amount : 0n
      const ethMatches = blockBefore.ethBalance - after.ethBalance === ethAmount + entryPointAfter - entryPointBefore + gasCost
      const usdtMatches = spec.asset !== 'USDT' || blockBefore.usdtBalance - after.usdtBalance === spec.amount
      emit({ step, asset: spec.asset, ok: ethMatches && usdtMatches, blockBefore: receipt.blockNumber - 1, blockAfter: receipt.blockNumber, safeEthBefore: blockBefore.ethBalance, safeEthAfter: after.ethBalance, entryPointBefore, entryPointAfter, actualGasCost: gasCost, ethAmount, safeUsdtBefore: blockBefore.usdtBalance, safeUsdtAfter: after.usdtBalance })
      if (!ethMatches) throw new Error('Safe ETH and EntryPoint balances do not match the amount and actual gas cost')
      if (!usdtMatches) throw new Error('Safe USDT balance did not decrease by the amount in the receipt block')
    } else assertAfter(spec, before, after, gasCost)
    emit({
      step,
      asset: spec.asset,
      ok: true,
      usdt: after.usdtBalance.toString(),
      eth: after.ethBalance.toString(),
      nonce: after.nonce.toString(),
      deposit: depositCurrent.toString()
    })

    step = 'backend'
    const found = await findTransaction(session, hash)
    const trimmed = assertBackend(found, spec, ext)
    emit({ step, asset: spec.asset, ok: true, transaction: trimmed })

    step = 'module'
    const byExternal = await tools.fiat.getTransactionDetail(ext, { idType: 'externalTransactionId' })
    const externalDetail = assertDetail(byExternal, spec, payment.currency, 'externalTransactionId')
    const byUid = await tools.fiat.getTransactionDetail(trimmed.uid)
    const uidDetail = assertDetail(byUid, spec, payment.currency, 'uid')
    emit({ step, asset: spec.asset, ok: true, externalTransactionId: externalDetail, uid: uidDetail })
    step = 'follow'
    const followDeadline = Date.now() + tools.follow * 60_000
    let finalEntry = await followTransaction(tools, session, hash, spec, ext, trimmed.uid, payment.currency, found, followDeadline)
    step = 'booking'
    const beforeBookingDeadline = read => readBeforeDeadline(followDeadline, read, 'Follow timed out verifying the booking page')
    const context = await tools.browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1100 } })
    try {
      const page = await beforeBookingDeadline(() => context.newPage())
      await beforeBookingDeadline(() => page.goto(`${APP}/tx/${encodeURIComponent(trimmed.uid)}?session=${encodeURIComponent(session)}&lang=en`,
        { timeout: Math.max(1, followDeadline - Date.now()) }))
      const inputTx = shortenedTx(hash)
      const waitForState = async () => {
        try {
          const handle = await page.waitForFunction(({ id, inputTx, states }) => {
            const lines = (globalThis.document.body?.innerText || '').split('\n').map(line => line.trim()).filter(Boolean)
            const matches = (label, value, lowercase = false) => {
              const indexes = lines.flatMap((line, index) => line === label ? [index] : [])
              if (indexes.length !== 1) return false
              const next = lines[indexes[0] + 1]
              return lowercase ? next?.toLowerCase() === value : next === value
            }
            return matches('ID', id) && matches('Type', 'Sell') && matches('Input TX', inputTx, true) &&
              states.find(state => matches('State', state))
          }, { id: String(trimmed.id), inputTx, states: finalEntry.state === 'Completed' ? ['Completed'] : ['Payout in progress', 'Completed'] },
          { timeout: Math.min(60_000, Math.max(1, followDeadline - Date.now())) })
          return await beforeBookingDeadline(() => handle.jsonValue())
        } catch (error) {
          state.send.noteError(error)
          if (error.name !== 'TimeoutError') throw error
          throw new Error('Booking page did not show id, hash and state before its deadline')
        }
      }
      let shown = await waitForState()
      while (true) {
        if (shown === 'Completed' && finalEntry.state === 'PayoutInProgress') {
          finalEntry = await refreshCompletedSale(session, hash, spec, ext, finalEntry, followDeadline)
          finalEntry = await assertBookedModuleStatus(tools, session, hash, spec, ext, payment.currency, finalEntry, followDeadline)
        }
        let current = shown
        const shot = await beforeBookingDeadline(() => screenshot(page, tools, spec.asset, '04', 'booking', {
          widget: true,
          tx: hash,
          keep: [String(trimmed.id), 'Sell', shown, inputTx],
          matchesState: async () => {
            current = await waitForState()
            return current === shown
          },
          deadline: followDeadline
        }))
        if (current === shown) {
          tools.caseShots.push(shot)
          break
        }
        shown = current
      }
    } finally {
      await context.close()
    }
    const balanceKey = spec.asset === 'USDT' ? 'usdtBalance' : 'ethBalance'
    const sell = {
      hash,
      role: 'sell',
      from: getAddress(receipt.from),
      balanceBefore: balanceBefore[balanceKey].toString(),
      balanceAfter: after[balanceKey].toString(),
      depositBalanceBefore: depositPrevious.toString(),
      depositBalanceAfter: depositCurrent.toString(),
      backendRecordAtDetection: structuredClone(found),
      backendRecordFinal: structuredClone(finalEntry),
      booking: { state: finalEntry.state, uid: trimmed.uid }
    }
    if (tools.caseShots.length) sell.screenshots = tools.caseShots
    evidence.txs.push(sell)
  } catch (error) {
    state.send.noteError(error)
    if (tools.kind === 'smart' && step === 'send') {
      let context = ''
      try {
        context = typeof error?.context === 'string' ? error.context : JSON.stringify(error?.context) ?? ''
      } catch {}
      const texts = [context, error?.cause?.message ?? '']
      const matches = texts.flatMap(text => [
        ...(String(text).match(/\bAA\d{2}\b/g) ?? []),
        ...(String(text).match(/-32\d{3}\b/g) ?? [])
      ])
      const detail = [...new Set(matches)].slice(0, 5).map(redact)
      emit({ step, asset: spec.asset, ok: false, error: 'Safe send failed', ...(detail.length ? { detail } : {}) })
      throw new Error('Safe send failed')
    }
    emit({ step, asset: spec.asset, ok: false, error: redact(error?.message ?? error) })
    throw error
  }
}

async function main () {
  installSignalHandlers()
  const options = parseArgs(process.argv.slice(2))
  const useSmart = options.account !== 'eoa'
  let allowedAddresses
  if (useSmart) {
    try {
      allowedAddresses = await readAllowedAddresses(options.addressesFile, 'sandbox')
    } catch (error) {
      throw new UsageError(error.message)
    }
  }
  rememberSecret(options.rpc)
  rememberSecret(options.bundler)
  const bundlerUrl = new URL(options.bundler)
  if (options.bundler !== DEFAULT_BUNDLER) {
    const path = bundlerUrl.pathname.split('/').filter(Boolean)
    for (const part of [path.at(-1), ...bundlerUrl.searchParams.values(), bundlerUrl.username, bundlerUrl.password]) {
      if (part?.length >= 16) rememberSecret(part)
    }
  }
  if (options.record) assertRecordPath(options.record, options.seedFile, options.out)
  if (options.lock) takeLock(options.lock)
  if (options.out) await openOut(options.out, options.seedFile)
  if (options.screenshots) prepareScreenshots(options.screenshots)
  assertModuleCopy()
  assertSingleWalletCopy()
  const seed = await readPrivateFile(options.seedFile, 'Seed file')
  rememberSecret(seed)
  rememberSecret(seed.trim().split(/\s+/).join(' '))
  const iban = inventedIban()
  rememberIban(iban)
  const smartIban = inventedIban(iban)
  rememberIban(smartIban)

  state.provider = new JsonRpcProvider(options.rpc, 11155111, { staticNetwork: true, cacheTimeout: -1 })
  let chainRaw
  try {
    chainRaw = await state.provider.send('eth_chainId', [])
  } catch (error) {
    throw new NotRunError(`not run: RPC unreachable (${error.message})`)
  }
  const chainId = quantity(chainRaw, 'eth_chainId')
  if (chainId !== CHAIN_ID) throw new Error(`chain id is ${chainId}; expected 11155111`)
  state.chainId = chainId
  emit({ step: 'chain', asset: null, ok: true, chainId: Number(chainId) })

  const started = await readVersion(true)
  const head = git(['rev-parse', 'HEAD'])
  if (options.send && !workingTreeIsClean()) throw new Error('the working tree is not clean or the Git index hides tracked files')
  assertModuleCopy()
  emit({ step: 'version', asset: null, ok: true, commit: started.commit, startedAt: started.startedAt })

  const wdk = new WDK(seed)
    .registerWallet('sepolia', WalletManagerEvm, { provider: options.rpc })
    .registerProtocol('sepolia', 'dfx', DfxProtocol, { environment: 'sandbox', network: 'sepolia' })
  const account = await wdk.getAccount('sepolia', 0)
  const accountAddress = getAddress(await account.getAddress())
  if (options.send) {
    state.accountLocks.push(await acquireAccountLock({ chainId, account: accountAddress, script: 'real-sell.mjs' }))
  }
  const fiat = account.getFiatProtocol('dfx')
  if (!(fiat instanceof DfxProtocol)) throw new Error('getFiatProtocol(\'dfx\') did not return the DFX module')
  const usdt = new Contract(USDT, ERC20_ABI, state.provider)
  const cases = CASES.filter(spec => options.asset === 'all' || spec.asset === options.asset)
  const useEoa = options.account !== 'smart'
  let smartAccount, smartAddress, smartFiat
  if (useSmart) {
    state.account = 'smart'
    const smartWdk = new WDK(seed)
      .registerWallet('sepolia', WalletManagerEvmErc4337, { chainId: 11155111, provider: options.rpc, bundlerUrl: options.bundler, safeModulesVersion: '0.3.0', useNativeCoins: true })
      .registerProtocol('sepolia', 'dfx', DfxProtocol, { environment: 'sandbox', network: 'sepolia' })
    smartAccount = await smartWdk.getAccount('sepolia', options.safeIndex)
    smartAddress = getAddress(await smartAccount.getAddress())
    if (!isAllowedAddress(allowedAddresses, smartAddress)) {
      throw new NotRunError('not run: Safe account is not listed for sandbox in --addresses-file')
    }
    await checkBundler(options.bundler)
    if (options.send) {
      state.accountLocks.push(await acquireAccountLock({ chainId, account: smartAddress, script: 'real-sell.mjs' }))
    }
    smartFiat = smartAccount.getFiatProtocol('dfx')
    if (!(smartFiat instanceof DfxProtocol)) throw new Error('Safe DFX module is missing')
    if ((await state.provider.getCode(smartAddress)) !== '0x') throw new Error(`Safe ${smartAddress} already has code`)
    emit({ step: 'safe-preflight', asset: null, ok: true, address: smartAddress, index: options.safeIndex, deployed: false })
  }
  state.account = 'eoa'
  if (options.send) {
    const multiplier = BigInt(Number(useEoa) + Number(useSmart))
    const usdtNeed = cases.reduce((sum, spec) => spec.asset === 'USDT' ? sum + spec.amount * multiplier : sum, 0n)
    const ethNeed = cases.reduce((sum, spec) => spec.asset === 'ETH' ? sum + spec.amount * multiplier : sum, ETH_RESERVE + (useSmart ? SAFE_GAS : 0n))
    const usdtBalance = await usdt.balanceOf(accountAddress)
    const ethBalance = await state.provider.getBalance(accountAddress)
    if (usdtBalance < usdtNeed || ethBalance < ethNeed) {
      throw new NotRunError(`not run: balance too small (USDT ${usdtBalance} need ${usdtNeed}, ETH ${ethBalance} need ${ethNeed})`)
    }
    emit({
      step: 'balance',
      asset: null,
      ok: true,
      usdt: usdtBalance.toString(),
      eth: ethBalance.toString(),
      usdtNeed: usdtNeed.toString(),
      ethNeed: ethNeed.toString()
    })
  }

  state.browser = await chromium.launch({ headless: true })
  const runId = `${Date.now()}-${randomBytes(3).toString('hex')}`
  emit({ step: 'ready', asset: null, ok: true, runId, address: accountAddress, send: options.send })
  const evidence = { txs: [], widgetOrigin: '' }
  const tools = { runId, fiat, account, accountAddress, iban, ibans: [iban, smartIban], provider: state.provider, usdt, browser: state.browser, send: options.send, kind: 'eoa', first: true, screenshots: options.screenshots, explorer: options.explorer, follow: options.follow, evidence }
  const eoaCases = []
  if (useEoa) for (const spec of cases) {
    eoaCases.push(await prepareCase(spec, tools, evidence))
    tools.first = false
  }
  const smartCases = []
  const smartTools = { ...tools, kind: 'smart', account: smartAccount, accountAddress: smartAddress, fiat: smartFiat, iban: smartIban, first: true }
  if (useSmart) {
    state.account = 'smart'
    for (const spec of cases) {
      smartCases.push(await prepareCase(spec, smartTools, evidence))
      smartTools.first = false
    }
  }
  state.account = 'eoa'
  for (const prepared of eoaCases) await runCase(prepared, tools, evidence)
  if (useSmart) {
    state.account = 'smart'
    if (options.send) {
      await fundSafe(account, smartAddress, cases, state.provider, usdt, evidence, { ...tools, kind: 'smart' })
      await checkSafePrefund(smartAccount, smartCases)
    }
    for (const prepared of smartCases) await runCase(prepared, smartTools, evidence)
  }

  const finished = await readVersion(false)
  if (finished.commit !== started.commit) {
    throw new Error(`Backend commit changed during the run (${started.commit} -> ${finished.commit})`)
  }
  const moduleHead = git(['rev-parse', 'HEAD'])
  if (moduleHead !== head) throw new Error('HEAD changed during the run')
  if (!options.send) {
    emit({ step: 'send', asset: null, ok: true, result: 'dry run: nothing sent' })
    return
  }
  if (!evidence.widgetOrigin) throw new Error('Sell URL origin was not measured')
  const workingTreeClean = workingTreeIsClean()
  if (state.retries > 0) throw new Error(`Run is not evidence: ${state.retries} read retries`)
  if (!workingTreeClean) throw new Error('Run is not evidence: the working tree changed during the run')
  const wallets = [{ name: '@tetherto/wdk-wallet-evm', version: packageVersion('@tetherto/wdk-wallet-evm') }]
  if (useSmart) wallets.push({ name: '@tetherto/wdk-wallet-evm-erc-4337', version: packageVersion('@tetherto/wdk-wallet-evm-erc-4337') })
  const record = {
    schema: 'dfx-real-run/v1',
    moduleHead,
    workingTreeClean,
    backendVersionStart: started.commit,
    backendVersionEnd: finished.commit,
    widgetOrigin: evidence.widgetOrigin,
    command: invocation(),
    chainId: Number(state.chainId),
    wallets,
    userInterface: false,
    clientReportedHash: false,
    readRetries: state.retries,
    explorerReloads: state.explorerReloads,
    notReal: ['WDK signs and sends from this script; no wallet user interface confirms the transaction.'],
    sandboxSwitches: ['dev.api.dfx.swiss sandbox: backend switches such as an AML skip cannot be read without admin rights and are not recorded'],
    transactions: evidence.txs
  }
  await writeRecord(options.record, record)
  emit({ step: 'record', asset: null, ok: true, path: options.record, head: moduleHead, backend: finished.commit })
}

try {
  await main()
} catch (error) {
  state.send.noteError(error)
  const message = redact(error?.message ?? error)
  const code = error instanceof UsageError ? 2 : error instanceof NotRunError || error instanceof AccountLockError ? 3 : 1
  try { emit({ step: 'error', ok: false, error: message, exitCode: code }) } catch { process.stdout.write(JSON.stringify({ step: 'error', error: 'Output failed', exitCode: code }) + '\n') }
  if (!(error instanceof AccountLockError)) console.error(`real-sell failed: ${message}`)
  process.exitCode = code
} finally {
  if (state.browser) await state.browser.close().catch(() => {})
  state.provider?.destroy()
  releaseLocks(error => {
    const message = redact(error.message)
    console.error(`real-sell failed: ${message}`)
    if (!process.exitCode) process.exitCode = 1
    try { emit({ step: 'error', ok: false, error: message, exitCode: process.exitCode }) } catch {}
  })
  if (state.out) await state.out.close().catch(() => {})
}
