// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { amountRenderings, assertEvidenceImage, purchaseEvidence } from '../e2e/dfx-live-io.mjs'

const width = 965
const height = 70
const header = Buffer.from(`P6\n${width} ${height}\n255\n`)
const box = { x: 2, y: 1, width: 3, height: 3 }
const name = 'booking-test.png'
let dir
let source

function chunk (type, data) {
  const block = Buffer.alloc(data.length + 12)
  block.writeUInt32BE(data.length)
  block.write(type, 4)
  data.copy(block, 8)
  block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4)
  return block
}

function png (color, badFilter = false) {
  const channels = color === 2 ? 3 : 4
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = color
  const stride = width * channels
  const raw = Buffer.alloc(height * (stride + 1))
  const rgb = Buffer.alloc(width * height * 3)
  let above = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(stride)
    const start = y * (stride + 1)
    const filter = y % 5
    raw[start] = badFilter ? 5 : filter
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < channels; c++) {
        const pos = x * channels + c
        let value = c === 3 ? 255 : (x * 53 + y * 97 + c * 71) % 256
        // At (1, 4), red ties left with above, green ties left with diagonal and blue ties above with diagonal.
        if (c < 3 && y === 3 && x === 0) value = 10
        if (c < 3 && y === 3 && x === 1) value = [8, 9, 12][c]
        if (c < 3 && y === 4 && x === 0) value = [12, 12, 9][c]
        row[pos] = value
        if (c < 3) rgb[(y * width + x) * 3 + c] = value
        const a = x ? row[pos - channels] : 0
        const b = above[pos]
        const d = x ? above[pos - channels] : 0
        const target = a + b - d
        const nearest = [a, b, d].reduce((best, n) => Math.abs(n - target) < Math.abs(best - target) ? n : best)
        const predictor = [0, a, b, (a + b) >> 1, nearest][filter]
        raw[start + 1 + pos] = (value - predictor) & 255
      }
    }
    above = row
  }
  const bytes = deflateSync(raw)
  return {
    rgb,
    bytes: Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
      chunk('IDAT', bytes.subarray(0, 5)), chunk('IDAT', bytes.subarray(5)), chunk('IEND', Buffer.alloc(0))
    ])
  }
}

const sample = png(2).bytes

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'evidence-image-'))
  source = join(dir, name)
  writeFileSync(source, sample, { mode: 0o600 })
})

afterEach(() => {
  try {
    expect(readdirSync(dir)).toEqual([name])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function scan ({ original = 'Completed misreadhash', masked = 'Completed', code = '', iban = '', references = [], values = [], file = name, rect = box, inspect } = {}) {
  const run = async (command, args) => {
    if (command === 'zbarimg') {
      expect(args.at(-1)).toBe(source)
      return { code: code ? 0 : 4, stdout: code }
    }
    expect(command).toBe('tesseract')
    if (args[0] === source) return { code: 0, stdout: original }
    inspect?.(args[0])
    return { code: 0, stdout: masked }
  }
  return assertEvidenceImage(file, source, values, run, message => { throw new Error(message) }, iban, undefined, references, rect)
}

describe('purchase evidence record', () => {
  test('keeps the purchase fields and drops the payer account and payment references', () => {
    const detail = {
      id: 357520,
      uid: 'TFAD32C0C6B68DE72',
      type: 'Buy',
      state: 'Completed',
      inputAsset: 'EUR',
      inputAmount: '11',
      outputAsset: 'USDC',
      outputAmount: '9.4358',
      outputBlockchain: 'Base',
      outputTxId: '0x' + 'ab'.repeat(32),
      externalTransactionId: 'wdk-e2e-buy-1',
      sourceAccount: 'CH9300762011623852957',
      chargebackTarget: 'CH9300762011623852957',
      remittanceInfo: 'ABCD-1234-EF56'
    }
    const kept = purchaseEvidence(detail)
    expect(kept).toEqual({
      id: 357520,
      uid: 'TFAD32C0C6B68DE72',
      type: 'Buy',
      state: 'Completed',
      inputAsset: 'EUR',
      inputAmount: '11',
      outputAsset: 'USDC',
      outputAmount: '9.4358',
      outputBlockchain: 'Base',
      outputTxId: '0x' + 'ab'.repeat(32),
      externalTransactionId: 'wdk-e2e-buy-1'
    })
    expect(JSON.stringify(kept)).not.toMatch(/CH93|ABCD-1234/)
  })

  test('keeps outputTxId only when it is a transaction hash', () => {
    expect(purchaseEvidence({ type: 'Sell', outputTxId: '1234-5678-9012' })).toEqual({ type: 'Sell', outputTxId: null })
  })
})

describe('booking evidence', () => {
  test.each([2, 6])('decodes all five filters for PNG type %i and changes exactly the verified pixels', async color => {
    const { bytes, rgb } = png(color)
    writeFileSync(source, bytes)
    let staged
    await scan({
      inspect (path) {
        staged = path
        expect(statSync(path).mode & 0o777).toBe(0o600)
        const ppm = readFileSync(path)
        expect(ppm.subarray(0, header.length)).toEqual(header)
        for (let y = 1; y <= 3; y++) {
          const start = (y * width + 2) * 3
          rgb.fill(255, start, start + 9)
        }
        expect(ppm.subarray(header.length).equals(rgb)).toBe(true)
      }
    })
    expect(staged).toBeDefined()
    expect(existsSync(staged)).toBe(false)
    expect(readFileSync(source).equals(bytes)).toBe(true)
  })

  test('Paeth selects the diagonal between opposite neighbours and prefers left then above over a tied diagonal', async () => {
    let pixel
    await scan({
      inspect (path) {
        const start = header.length + (4 * width + 1) * 3
        pixel = readFileSync(path).subarray(start, start + 3)
      }
    })
    expect(pixel).toEqual(Buffer.from([185, 0, 71]))
  })

  test.each([
    { x: -1 }, { y: -1 }, { x: width - 2 }, { y: 68 }, { width: 961 }, { height: 65 },
    { width: 0 }, { height: 0 }, { x: 1.2 }, { height: '3' }, { y: Number.MAX_SAFE_INTEGER + 1 }
  ])('refuses invalid box %j', async fields => {
    await expect(scan({ rect: { ...box, ...fields } })).rejects.toThrow(/box/)
  })

  test('allows the exact size limit and an edge aligned with the last pixel', async () => {
    await expect(scan({ rect: { x: 5, y: 6, width: 960, height: 64 } })).resolves.toBeUndefined()
  })

  test('accepts a 797 by 42 pixel booking hash box', async () => {
    await expect(scan({ rect: { ...box, width: 797, height: 42 } })).resolves.toBeUndefined()
  })

  test('rejects a box on an explorer screenshot', async () => {
    await expect(scan({ file: 'explorer-0123456789.png' })).rejects.toThrow(/box/)
  })

  test.each([[0, false], [3, false], [6, true]])('refuses unsupported type %i or invalid filter %s', async (color, badFilter) => {
    writeFileSync(source, png(color, badFilter).bytes)
    await expect(scan()).rejects.toThrow(/PNG/)
  })

  test('the original OCR still detects private references and payout tails', async () => {
    await expect(scan({ original: 'Completed bank-ref-ABCD', references: ['bankrefABCD'] })).rejects.toThrow(/private value/)
    await expect(scan({ original: 'Completed 7612 4398', iban: '76124398' })).rejects.toThrow(/refused OCR/)
  })

  test('refuses an all-digit bank reference shape on a DFX screen and keeps the explorer page out of it', async () => {
    await expect(scan({ original: 'Completed 1234-5678-9012', masked: 'Completed 1234-5678-9012' })).rejects.toThrow(/bank-reference-shaped/)
    await expect(scan({ original: 'Completed 1234–5678–9012', masked: 'Completed' })).rejects.toThrow(/bank-reference-shaped/)
    await expect(scan({ original: 'Completed 1234 − 5678 ‒ 9012', masked: 'Completed' })).rejects.toThrow(/bank-reference-shaped/)
    await expect(scan({ original: 'Completed 1234-5678-\n9012', masked: 'Completed' })).rejects.toThrow(/bank-reference-shaped/)
    const run = async command => command === 'zbarimg' ? { code: 4, stdout: '' } : { code: 0, stdout: 'Success 1234-5678-9012' }
    await expect(assertEvidenceImage('explorer-0123456789.png', source, [], run, message => { throw new Error(message) })).resolves.toBeUndefined()
  })

  test('accepts a booking date in both the original and masked OCR', async () => {
    const text = 'Completed 28.12.2026,'
    await expect(scan({ original: text, masked: text, rect: box })).resolves.toBeUndefined()
  })

  test.each([
    ['unapprovedword', /refused OCR token with letters/],
    ['981276345', /refused OCR token with numbers/],
    ['DE12 ABCD EFGH IJKL', /IBAN-shaped/]
  ])('refuses %s outside the verified box', async (masked, reason) => {
    await expect(scan({ original: 'Completed', masked })).rejects.toThrow(reason)
  })

  test('a QR code on the original is refused before masking', async () => {
    await expect(scan({ code: 'payment' })).rejects.toThrow(/scannable code/)
  })

  test('the original hash misread is refused without a verified box', async () => {
    const run = async command => command === 'zbarimg'
      ? { code: 4, stdout: '' }
      : { code: 0, stdout: 'Completed misreadhash' }
    await expect(assertEvidenceImage(name, source, [], run, message => { throw new Error(message) })).rejects.toThrow(/refused/)
  })

  test('refuses an IDAT with only its checksum corrupted', async () => {
    const corrupt = Buffer.from(sample)
    const type = corrupt.indexOf('IDAT')
    const length = corrupt.readUInt32BE(type - 4)
    corrupt[type + 4 + length] ^= 1
    writeFileSync(source, corrupt)
    await expect(scan()).rejects.toThrow(/PNG/)
  })

  test('refuses a PNG missing IEND', async () => {
    writeFileSync(source, sample.subarray(0, -12))
    await expect(scan()).rejects.toThrow(/PNG/)
  })

  test('an empty result from either OCR pass is refused', async () => {
    await expect(scan({ original: '' })).rejects.toThrow(/no tokens/)
    await expect(scan({ masked: '' })).rejects.toThrow(/no tokens/)
  })

  test('scanner failure also removes the staged image', async () => {
    await expect(scan({ inspect: () => { throw new Error('scanner unavailable') } })).rejects.toThrow(/scanner failure/)
  })
})

describe('wallet screen vocabulary', () => {
  test('accepts the send form the wallet shows again after a rejected review', async () => {
    const text = [
      '10:05', '< Send USDT', 'To', '0x91bedD5b263eAe1D8973846317eF8FCDT73605E6', 'Scan', 'Amount', '10.481234',
      'USDT Tl = $10.47', 'Available 10.481266 USDT Max', 'Review'
    ].join('\n')
    const run = async command => command === 'zbarimg' ? { code: 4, stdout: '' } : { code: 0, stdout: text }
    const values = ['USDT', 'EUR', 'POL', 'Polygon', '0x91bedD5b263eAe1D8973846317eF8FCD773605E6', ...amountRenderings('10.481234', 6)]
    await expect(assertEvidenceImage('send-rejected.png', source, values, run, message => { throw new Error(message) })).resolves.toBeUndefined()
  })
})
