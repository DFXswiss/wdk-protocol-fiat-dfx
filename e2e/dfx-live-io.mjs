// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, mkdtempSync, rmSync } from 'node:fs'
import { link, open, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { crc32, inflateSync } from 'node:zlib'

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
export const MAX_HASH_BOX_WIDTH = 960
export const MAX_HASH_BOX_HEIGHT = 64
const NUMBER_TOKEN = /^[+-]?\p{Sc}?(?:\d+(?:[.,'’]\d+)*|[.,]\d+)(?:[eE][+-]?\d+)?[%\p{Sc}]?$/u
const DATE_TOKEN = /^(?:\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4})(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i
const TIME_TOKEN = /^\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:am|pm|z)?$/i
const HEX_PART = /^(?:0x)?[\da-f]+$/i
const RUN_HEX_VALUE = /^0x(?:[\da-f]{40}|[\da-f]{64})$/i
const IBAN_SHAPED = /[a-z]{2}\d{2}[a-z0-9]{11,30}/i
const BANK_REFERENCE_SHAPED = /(?<![\p{L}\p{N}])[\da-f]{4}\s*[-‐‑‒–—−]\s*[\da-f]{4}\s*[-‐‑‒–—−]\s*[\da-f]{4}(?![\p{L}\p{N}])/iu
const PUNCTUATION_OR_SYMBOL = /[\p{P}\p{S}]/u
const TRUNCATION = /\.{2,3}|…/u
// Keep ellipses between potential hash fragments together for the hex check.
const EVIDENCE_PARTS = /[^\p{P}\p{S}]+(?:(?:\.{2,3}|…)[^\p{P}\p{S}]+)*/gu
const stagedEvidence = new Set()
const activeScanners = new Map()
let evidenceInterrupted = false

export class ObservedResponseLengthError extends Error {}

function screenshotKind (file) {
  if (/^explorer-[a-f0-9]{10}\.png$/.test(file)) return 'explorer'
  if (/^booking-[A-Za-z0-9_-]{1,128}\.png$/.test(file)) return 'booking'
  if (/^(?:buy-widget-open|sell-widget-open|send-review|send-success|send-rejected)\.png$/.test(file)) return file.slice(0, -4)
  return 'unknown'
}

export function shortenedTx (hash) {
  return (hash.slice(0, 24) + '...' + hash.slice(-22)).toLowerCase()
}

// Run values for a crypto amount given as a decimal text: the text itself, its base units and the
// decimal truncated and rounded half up to every number of decimals from 0 to the asset's decimals,
// each with and without trailing zeros. Wallet and DFX screens show one of these; an 18-decimal POL
// amount carries a fractional digit run of eight or more digits.
export function amountRenderings (text, decimals) {
  const match = typeof text === 'string' ? /^(\d+)(?:\.(\d+))?$/.exec(text) : null
  if (!match || !Number.isSafeInteger(decimals) || decimals < 0 || (match[2]?.length ?? 0) > decimals) return []
  const base = BigInt(match[1] + (match[2] ?? '').padEnd(decimals, '0'))
  const renderings = new Set([text, base.toString()])
  const decimal = (units, places) => {
    if (places === 0) return [units.toString()]
    const scale = 10n ** BigInt(places)
    const full = `${units / scale}.${(units % scale).toString().padStart(places, '0')}`
    return [full, full.replace(/0+$/, '').replace(/\.$/, '')]
  }
  for (let places = 0; places <= decimals; places++) {
    const cut = 10n ** BigInt(decimals - places)
    for (const units of [base / cut, (base + cut / 2n) / cut]) {
      for (const rendering of decimal(units, places)) renderings.add(rendering)
    }
  }
  return [...renderings]
}

function shortenedWalletHex (value) {
  const forms = []
  for (const prefix of [6, 8, 10, 12]) {
    for (const suffix of [4, 6, 8]) {
      forms.push(`${value.slice(0, prefix)}...${value.slice(-suffix)}`)
    }
  }
  return forms
}

// OCR can misread the slashed zero in the wallet's monospaced address font. Compare only
// whole tokens to this run's shortened values, collapsing zero runs on both sides (00 equals 0).
function canonicalShortHex (text) {
  return text.toLowerCase().replace(/…|\.{2,3}/gu, '...').replace(/[0oq@©]+/gu, '0')
}

function evidenceValues (values) {
  const allowed = new Set()
  for (const value of values) {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') continue
    const text = String(value).toLowerCase()
    if (text === '') continue
    allowed.add(text)
    for (const part of text.split(PUNCTUATION_OR_SYMBOL)) {
      if (part) allowed.add(part)
    }
    if (RUN_HEX_VALUE.test(text)) {
      allowed.add(shortenedTx(text))
      for (const form of shortenedWalletHex(text)) {
        allowed.add(form)
        allowed.add(form.replace('...', '…'))
      }
    }
  }
  return allowed
}

// Explorer pages show public chain data: any hex with digits, with or without a UI label attached.
function isHexEvidence (part, words) {
  if (!/\d/.test(part)) return false
  const isHex = value => HEX_PART.test(value.replace(/o/gi, '0'))
  return part.toLowerCase().split(TRUNCATION).every(piece =>
    isHex(piece) || words.some(word => piece.startsWith(word) && isHex(piece.slice(word.length))))
}

// Wallet and DFX screens: a hex piece passes only as a prefix or suffix of a run hex value,
// with the tolerance of matchesRunHex, optionally behind an approved UI word.
function isRunHexEvidence (part, words, hexValues) {
  if (!/\d/.test(part)) return false
  return part.toLowerCase().split(TRUNCATION).every(piece => matchesRunHex(piece, hexValues) ||
    words.some(word => word !== '' && piece.startsWith(word) && matchesRunHex(piece.slice(word.length), hexValues)))
}

// Digit runs of eight or more digits on wallet and DFX screens are refused unless they are
// a run value or a prefix or suffix of a run hex value.
const LONG_DIGITS = /\d{8,}/g

function matchesRunHex (part, hexValues, { forIbanCheck = false } = {}) {
  if (!/\d/.test(part)) return false
  const normal = part.toLowerCase().replace(/^[@©]/u, '').replace(/o/g, '0').replace(/^x/, '0x')
  if (normal.length < 4 || TRUNCATION.test(normal)) return false
  if (forIbanCheck && (normal.length < 8 || !/0x|[a-f]/.test(normal))) return false
  const maxDifferences = normal.length < 8 ? 0 : Math.floor(normal.length / 5)
  const matchesAt = (value, offset) => {
    let differences = 0
    for (let i = 0; i < normal.length; i++) {
      if (value[offset + i] === normal[i]) continue
      differences++
      if (differences > maxDifferences) return false
    }
    return true
  }
  return hexValues.some(value => normal.length <= value.length &&
    (matchesAt(value, 0) || matchesAt(value, value.length - normal.length)))
}

function tokenClass (token) {
  if (/^\p{L}+$/u.test(token)) return 'letters'
  if (/^\p{N}+$/u.test(token)) return 'numbers'
  if (/^[\p{L}\p{N}]+$/u.test(token)) return 'letters and numbers'
  if (/^[\p{P}\p{S}]+$/u.test(token)) return 'punctuation or symbols'
  return 'mixed characters'
}

// The refused part without its content: letters become A, digits 9, everything else stays.
export function maskedShape (part) {
  const text = String(part)
  const length = [...text].length
  return `(shape ${text.replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9')}, ${length} character${length === 1 ? '' : 's'})`
}

// One to seven digits directly followed by a unit of this list, in lower case: an amount, a time or an
// ordinal such as 24h, 7m, 10x or 1st. Printed IBAN groups can be all letters (NWBK) or mixed (X054,
// 01S), but IBANs are displayed in upper case, so a lower-case match is no IBAN group; dropping it still
// leaves the country code, the check digits and the other groups for the shape check, and the payout
// IBAN tail check is unaffected. Keep this pattern case-sensitive (lower case only) and never test it
// against a lower-cased part: that would remove an upper-case IBAN group such as 01S from the join.
const DIGITS_WITH_UNIT = /^\d{1,7}(?:h|m|s|d|x|min|st|nd|rd|th|eur|chf|usd|usdt|pol)$/u

// Wallet and DFX screens: a part of one or two letters and digits, or digits with a listed unit,
// cannot carry a run value.
function isUnitFragment (part) {
  if (!/^[\p{L}\p{N}]+$/u.test(part)) return false
  return [...part].length <= 2 || DIGITS_WITH_UNIT.test(part)
}

// A value the screenshot must not show, compared without whitespace, punctuation and symbols: from
// eight characters on anywhere in the joined OCR text, like the payout IBAN tail; a shorter value
// only as a whole word of the OCR text, so it does not match inside unrelated digits.
function showsPrivateValue (value, ocrText, compactOcr) {
  const compactValue = String(value).replace(/[\s\p{P}\p{S}]/gu, '').toUpperCase()
  if (compactValue === '') return false
  if (compactValue.length >= 8) return compactOcr.includes(compactValue)
  return ocrText.toUpperCase().split(/[\s\p{P}\p{S}]+/u).includes(compactValue)
}

function paeth (left, above, diagonal) {
  const p = left + above - diagonal
  const dl = Math.abs(p - left)
  const da = Math.abs(p - above)
  const dd = Math.abs(p - diagonal)
  if (dl <= da && dl <= dd) return left
  return da <= dd ? above : diagonal
}

// Chromium writes non-interlaced RGB or RGBA. Decode the entire row before whitening
// anything, since the next row's predictor depends on the original samples.
function bookingPpm (png, box) {
  const refuse = () => { throw new Error('Invalid booking PNG or verified hash box') }
  if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) refuse()
  const chunks = []
  let width, height, channels
  let ended = false
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset)
    const type = png.toString('latin1', offset + 4, offset + 8)
    const end = offset + 8 + length
    if (end + 4 > png.length || crc32(png.subarray(offset + 4, end)) !== png.readUInt32BE(end)) refuse()
    const data = png.subarray(offset + 8, end)
    if (offset === 8) {
      if (type !== 'IHDR' || length !== 13 || data[8] !== 8 || ![2, 6].includes(data[9]) ||
          data[10] || data[11] || data[12]) refuse()
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      channels = data[9] === 2 ? 3 : 4
      if (!width || !height || width * height > 16_000_000) refuse()
    } else if (type === 'IDAT') {
      chunks.push(data)
    } else if (type === 'IEND') {
      if (length || end + 4 !== png.length) refuse()
      ended = true
    } else if (!/^[a-z]/.test(type)) refuse()
    offset = end + 4
  }
  if (!ended || !chunks.length || !box || Array.isArray(box)) refuse()
  const { x, y, width: w, height: h } = box
  if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 ||
      w < 1 || h < 1 || w > MAX_HASH_BOX_WIDTH || h > MAX_HASH_BOX_HEIGHT || x + w > width || y + h > height) refuse()
  const stride = width * channels + 1
  const size = stride * height
  const raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: size })
  if (raw.length !== size) refuse()
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`)
  const ppm = Buffer.alloc(header.length + width * height * 3)
  header.copy(ppm)
  let out = header.length
  for (let row = 0; row < height; row++) {
    const start = row * stride
    const filter = raw[start]
    if (filter > 4) refuse()
    for (let i = start + 1; i < start + stride; i++) {
      const col = i - start - 1
      const left = col >= channels ? raw[i - channels] : 0
      const above = row ? raw[i - stride] : 0
      const diagonal = row && col >= channels ? raw[i - stride - channels] : 0
      if (filter === 1) raw[i] += left
      if (filter === 2) raw[i] += above
      if (filter === 3) raw[i] += Math.floor((left + above) / 2)
      if (filter === 4) raw[i] += paeth(left, above, diagonal)
      if (col % channels === 3) continue
      const pixel = Math.floor(col / channels)
      ppm[out++] = row >= y && row < y + h && pixel >= x && pixel < x + w ? 255 : raw[i]
    }
  }
  return ppm
}

async function bookingText (source, box, run) {
  const stage = createEvidenceStage(dirname(source))
  try {
    const file = join(stage, 'booking.ppm')
    const ppm = bookingPpm(await readFile(source), box)
    await writeFile(file, ppm, { flag: 'wx', mode: 0o600 })
    return await run('tesseract', [file, '-'])
  } finally {
    discardEvidenceStage(stage)
  }
}

export async function assertEvidenceImage (file, source, values, run, fail, iban = '', kind = screenshotKind(file), privateValues = [], verifiedHashBox) {
  let words
  let ocr
  let barcode
  try {
    const vocabulary = JSON.parse(await readFile(new URL('./wallet-ui/ocr-allowlist.json', import.meta.url), 'utf8'))
    words = vocabulary[kind]
    if (!Array.isArray(words)) throw new Error()
    ocr = await run('tesseract', [source, '-'])
    barcode = await run('zbarimg', ['--quiet', '--raw', source])
  } catch {
    fail(`${kind}: screenshot vocabulary or scanners unavailable`)
  }
  if (ocr.code !== 0 || (barcode.code !== 0 && barcode.code !== 4)) fail(`${kind}: screenshot scanners could not read the image`)
  // Only the length: the punctuation and line breaks of a payment code would show its field layout.
  if (barcode.code === 0 || barcode.stdout.length > 0) {
    const length = [...String(barcode.stdout).trim()].length
    fail(`${kind}: scannable code refused (${length} character${length === 1 ? '' : 's'} decoded)`)
  }
  const runValues = evidenceValues(values)
  const hexValues = values.filter(value => typeof value === 'string' && RUN_HEX_VALUE.test(value)).map(value => value.toLowerCase())
  const isRunValue = part => runValues.has(part.toLowerCase()) || matchesRunHex(part, hexValues)
  let tokens = ocr.stdout.match(/\S+/gu) ?? []
  if (tokens.length === 0) fail(`${kind}: screenshot OCR returned no tokens`)
  const compactOcr = tokens.join('').replace(/[\p{P}\p{S}]/gu, '').toUpperCase()
  // Every kind, first: private values such as the bank reference of a fiat payout.
  for (const value of [privateValues].flat()) {
    if (typeof value !== 'string' || !showsPrivateValue(value, ocr.stdout, compactOcr)) continue
    const compactValue = value.replace(/[\s\p{P}\p{S}]/gu, '').toUpperCase()
    fail(`${kind}: refused private value with ${tokenClass(compactValue)} ${maskedShape(compactValue)}`)
  }
  // Every kind, the explorer included: the known payout IBAN by its last eight characters
  // (the whole IBAN contains them).
  for (const value of [iban].flat()) {
    const tail = value.replace(/[\s\p{P}\p{S}]/gu, '').toUpperCase().slice(-8)
    if (tail && compactOcr.includes(tail)) fail(`${kind}: refused OCR token with ${tokenClass(tail)} ${maskedShape(tail)}`)
  }
  // DFX purchase bank references read XXXX-XXXX-XXXX in hex. An all-digit one would pass the word check
  // group by group, so the shape itself is refused outside the explorer page.
  if (kind !== 'explorer' && BANK_REFERENCE_SHAPED.test(ocr.stdout)) fail(`${kind}: refused bank-reference-shaped text`)
  if (verifiedHashBox !== undefined) {
    if (kind !== 'booking' || screenshotKind(file) !== 'booking') fail(`${kind}: unexpected verified hash box`)
    try {
      ocr = await bookingText(source, verifiedHashBox, run)
    } catch {
      fail(`${kind}: invalid verified hash box, PNG or scanner failure`)
    }
    if (ocr.code !== 0) fail(`${kind}: screenshot scanners could not read the image`)
    tokens = ocr.stdout.match(/\S+/gu) ?? []
    if (!tokens.length) fail(`${kind}: screenshot OCR returned no tokens`)
  }
  const explorer = kind === 'explorer'
  const shortRunHex = new Set()
  if (!explorer) {
    for (const value of hexValues) {
      shortRunHex.add(canonicalShortHex(shortenedTx(value)))
      for (const form of shortenedWalletHex(value)) shortRunHex.add(canonicalShortHex(form))
    }
  }
  const isShortRunHex = token => !explorer && shortRunHex.has(canonicalShortHex(token))
  // A misread run address can resemble an IBAN, so check every token before allowing short hex.
  // Lower-case units cannot be printed IBAN groups and can mimic check digits beside other words.
  if (!explorer) {
    const omitFromIbanCheck = part => !/^\d+$/.test(part) &&
      (DIGITS_WITH_UNIT.test(part) || runValues.has(part.toLowerCase()) || matchesRunHex(part, hexValues, { forIbanCheck: true }))
    const remaining = tokens.map(token => token.replace(EVIDENCE_PARTS, part => {
      if (omitFromIbanCheck(part)) return ''
      if (!TRUNCATION.test(part)) return part
      return part.split(TRUNCATION).map(piece => omitFromIbanCheck(piece) ? '' : piece).join('…')
    })).join('')
    const ibanShaped = IBAN_SHAPED.exec(remaining)
    if (ibanShaped) fail(`${kind}: IBAN-shaped text ${maskedShape(ibanShaped[0])}`)
  }
  const longDigitsAllowed = text => explorer || [...text.matchAll(LONG_DIGITS)]
    .every(([digits]) => runValues.has(digits) || matchesRunHex(digits, hexValues))
  const permitted = part => {
    if (words.includes(part.toLowerCase()) || /^\p{L}{1,3}$/u.test(part) || isRunValue(part)) return true
    // Up to seven digits are amount, date or time fragments; longer digit parts must be run values.
    if (/^\d+$/.test(part)) return part.length < 8 || longDigitsAllowed(part)
    if (explorer) return /^[\p{L}\p{N}]+$/u.test(part) || isHexEvidence(part, words)
    return isUnitFragment(part) || isRunHexEvidence(part, words, hexValues)
  }
  for (const token of tokens) {
    if (isShortRunHex(token)) continue
    if (NUMBER_TOKEN.test(token) || DATE_TOKEN.test(token) || TIME_TOKEN.test(token)) {
      if (!longDigitsAllowed(token.replace(/[^\d]+/gu, ' '))) fail(`${kind}: refused OCR token with numbers ${maskedShape(token)}`)
      continue
    }
    for (const part of token.match(EVIDENCE_PARTS) ?? []) {
      if (permitted(part)) continue
      for (const piece of part.split(TRUNCATION)) {
        if (!permitted(piece)) fail(`${kind}: refused OCR token with ${tokenClass(piece)} ${maskedShape(piece)}`)
      }
    }
  }
}

export function scanEvidenceImage (command, args) {
  if (evidenceInterrupted) return Promise.reject(new Error('Evidence scan interrupted'))
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error && typeof error.code !== 'number') reject(error)
      else resolve({ code: error?.code ?? 0, stdout })
    })
    const exited = new Promise(resolveExit => {
      child.once('exit', resolveExit)
      child.once('error', resolveExit)
    })
    activeScanners.set(child, exited)
    void exited.then(() => activeScanners.delete(child))
  })
}

export function createEvidenceStage (parent) {
  if (evidenceInterrupted) throw new Error('Evidence scan interrupted')
  const stage = mkdtempSync(join(parent, '.evidence-'))
  stagedEvidence.add(stage)
  return stage
}

export function discardEvidenceStage (stage) {
  if (!stagedEvidence.has(stage)) return
  rmSync(stage, { recursive: true, force: true })
  stagedEvidence.delete(stage)
}

export async function stopEvidenceScans () {
  evidenceInterrupted = true
  const scanners = [...activeScanners]
  try {
    for (const [child] of scanners) child.kill('SIGKILL')
    await Promise.all(scanners.map(([, exited]) => exited))
  } finally {
    for (const stage of stagedEvidence) discardEvidenceStage(stage)
  }
}

export async function captureEvidenceImage (file, kind, capture, values, iban, accept = () => true) {
  const stage = createEvidenceStage(dirname(file))
  try {
    const source = join(stage, 'capture.png')
    const bytes = await capture()
    if (evidenceInterrupted) return
    await writeFile(source, bytes, { flag: 'wx', mode: 0o600 })
    await assertEvidenceImage(file, source, values, scanEvidenceImage, message => { throw new Error(message) }, iban, kind)
    if (!await accept() || evidenceInterrupted) return
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    await link(source, file)
    return sha256
  } finally {
    discardEvidenceStage(stage)
  }
}

export class InterruptedBodyError extends Error {}

export async function readDfxText (response) {
  if (typeof response.body === 'function') {
    const headers = typeof response.headers === 'function' ? response.headers() : undefined
    const length = headers?.['content-length']
    if (typeof length !== 'string' || length === '' || /[^0-9]/.test(length) || Number(length) > MAX_RESPONSE_BYTES) {
      throw new ObservedResponseLengthError('Observed DFX response requires a decimal content-length of at most 8 MiB')
    }
    const encoding = headers?.['content-encoding']
    if (encoding !== undefined && (typeof encoding !== 'string' || encoding.trim().toLowerCase() !== 'identity')) {
      throw new ObservedResponseLengthError('Observed DFX response requires absent or identity content-encoding')
    }
    const body = await response.body()
    if (body.byteLength > MAX_RESPONSE_BYTES) throw new Error('DFX response exceeded 8 MiB')
    return body.toString('utf8')
  }
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read().catch(cause => {
        throw new InterruptedBodyError('DFX response body interrupted', { cause })
      })
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) {
        reader.cancel().catch(() => {})
        throw new Error('DFX response exceeded 8 MiB')
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

export async function readDfxJson (response) {
  const text = await readDfxText(response)
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new Error('DFX response was not JSON', { cause })
  }
}

export class PrivateFileError extends Error {}

// Opens without blocking and without following a symlink, then checks the type before reading,
// so a FIFO or device fails at once instead of hanging the open.
export async function readPrivateBytes (path, option) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    const mode = stat.mode & 0o7777
    if (!stat.isFile() || stat.uid !== process.getuid() || (mode !== 0o600 && mode !== 0o400)) throw new Error()
    const bytes = await file.readFile()
    if (bytes.toString('utf8').trim() === '') {
      bytes.fill(0)
      throw new Error()
    }
    return bytes
  } catch {
    throw new PrivateFileError(`${option} must be a non-empty regular file owned by the current user with mode 0600 or 0400 and must not be a symlink`)
  } finally {
    if (file) await file.close().catch(() => {})
  }
}

async function readPrivateText (path, option) {
  const bytes = await readPrivateBytes(path, option)
  try {
    return bytes.toString('utf8').trim()
  } finally {
    bytes.fill(0)
  }
}

// One JSON-RPC POST with a deadline that also covers the body, read as a stream of at most 8 MiB.
export async function postJsonRpc (url, payload, { timeout, headers = {} } = {}) {
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('JSON-RPC deadline reached')
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(timeout)
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    const error = new Error(`JSON-RPC returned HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  return readDfxJson(response)
}

export function readSigningSeed (path) {
  return readPrivateText(path, '--seed-file')
}

export async function readAllowedAddresses (path, environment) {
  const text = await readPrivateText(path, '--addresses-file')
  try {
    const file = JSON.parse(text)
    if (!file || typeof file !== 'object' || Array.isArray(file) || !Object.hasOwn(file, environment) ||
        Object.values(file).some(addresses => !Array.isArray(addresses) ||
          addresses.some(address => typeof address !== 'string' || !address || address.trim() !== address))) {
      throw new Error()
    }
    return file[environment]
  } catch {
    throw new Error(`--addresses-file must list addresses in a JSON array for ${environment}`)
  }
}

// The authenticated purchase detail also names the payer's bank account and payment references.
// A kept record holds only the fields that identify and check the purchase.
const PURCHASE_EVIDENCE_FIELDS = Object.freeze([
  'id', 'uid', 'type', 'state', 'inputAsset', 'inputAmount', 'outputAsset', 'outputAmount',
  'outputBlockchain', 'outputTxId', 'externalTransactionId'
])

export function purchaseEvidence (row) {
  const kept = {}
  for (const field of PURCHASE_EVIDENCE_FIELDS) {
    if (Object.hasOwn(row, field)) kept[field] = structuredClone(row[field])
  }
  // A fiat payout puts a bank reference into outputTxId; only a transaction hash is kept.
  if (Object.hasOwn(kept, 'outputTxId') && !isTransactionHash(kept.outputTxId)) kept.outputTxId = null
  return kept
}

export function isTransactionHash (value) {
  return typeof value === 'string' && value.length === 66 && /^0x[0-9a-fA-F]{64}$/.test(value)
}

export function operationStart (boundaries, event, beforeExecutionTopic, readIndex, fail) {
  let previous
  let start
  if (boundaries[0]?.topics[0]?.toLowerCase() !== beforeExecutionTopic) {
    fail('EntryPoint BeforeExecution is missing before the first UserOperationEvent')
  }
  for (const log of boundaries) {
    const index = readIndex(log)
    if (index == null || index < 0 || (previous !== undefined && index <= previous)) {
      fail('EntryPoint boundary logs are missing indices or are out of order')
    }
    if (log === event) start = previous
    previous = index
  }
  return start
}

function sameAddress (value, expected) {
  const evm = /^0x[0-9a-fA-F]{40}$/
  return typeof value === 'string' && typeof expected === 'string' &&
    (evm.test(expected) && evm.test(value) ? value.toLowerCase() === expected.toLowerCase() : value === expected)
}

export function isAllowedAddress (addresses, expected) {
  return addresses.some(address => sameAddress(address, expected))
}

export function profileHasAddress (profile, expected) {
  const same = value => sameAddress(value, expected)
  return same(profile?.activeAddress?.address) ||
    (Array.isArray(profile?.addresses) && profile.addresses.some(entry => same(entry?.address)))
}
