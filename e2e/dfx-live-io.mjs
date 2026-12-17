// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

export async function readDfxText (response) {
  if (typeof response.body === 'function') {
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
      const { done, value } = await reader.read()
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

export async function readSigningSeed (path) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    const mode = stat.mode & 0o7777
    if (!stat.isFile() || stat.uid !== process.getuid() || (mode !== 0o600 && mode !== 0o400)) throw new Error()
    const seed = (await file.readFile('utf8')).trim()
    if (!seed) throw new Error()
    return seed
  } catch {
    throw new Error('--seed-file must be a non-empty regular file owned by the current user with mode 0600 or 0400 and must not be a symlink')
  } finally {
    if (file) await file.close().catch(() => {})
  }
}

export function isTransactionHash (value) {
  return typeof value === 'string' && value.length === 66 && /^0x[0-9a-fA-F]{64}$/.test(value)
}

export function profileHasAddress (profile, expected) {
  const evm = /^0x[0-9a-fA-F]{40}$/
  const same = value => typeof value === 'string' &&
    (evm.test(expected) && evm.test(value) ? value.toLowerCase() === expected.toLowerCase() : value === expected)
  return same(profile?.activeAddress?.address) ||
    (Array.isArray(profile?.addresses) && profile.addresses.some(entry => same(entry?.address)))
}
