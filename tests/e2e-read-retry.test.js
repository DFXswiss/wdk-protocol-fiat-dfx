// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, jest, test } from '@jest/globals'
import { InterruptedBodyError, readDfxText } from '../e2e/dfx-live-io.mjs'
import { retryRead, transientRead } from '../e2e/read-retry.mjs'

function clock (deadline = 60_000) {
  let time = 0
  return {
    deadline,
    check: 'backend-read',
    message: 'read failed',
    now: () => time,
    pause: jest.fn(async ms => { time += ms }),
    onRetry: jest.fn()
  }
}

function status (status) {
  return Object.assign(new Error('HTTP failure'), { status })
}

describe('evidence reads', () => {
  test.each([408, 425, 429, 500, 502, 503, 504])('repeats HTTP %i once when the next response succeeds', async code => {
    const read = jest.fn().mockRejectedValueOnce(status(code)).mockResolvedValue('ok')
    const options = clock()
    await expect(retryRead(read, options)).resolves.toBe('ok')
    expect(read).toHaveBeenCalledTimes(2)
    expect(options.onRetry).toHaveBeenCalledTimes(1)
    expect(options.now()).toBe(2000)
  })

  test.each([
    'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENETDOWN', 'ENETUNREACH',
    'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE', 'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH'
  ])('repeats a connection failure with cause %s', async code => {
    const error = new TypeError('fetch failed', { cause: { code } })
    const read = jest.fn().mockRejectedValueOnce(error).mockResolvedValue('ok')
    await expect(retryRead(read, clock())).resolves.toBe('ok')
    expect(read).toHaveBeenCalledTimes(2)
  })

  test.each(['TimeoutError', 'AbortError'])('repeats a transport %s before the deadline', async name => {
    const read = jest.fn().mockRejectedValueOnce({ name }).mockResolvedValue('ok')
    await expect(retryRead(read, clock())).resolves.toBe('ok')
    expect(read).toHaveBeenCalledTimes(2)
  })

  test('an interrupted body repeats, a complete but invalid JSON body fails', async () => {
    const cut = () => readDfxText(new Response(new ReadableStream({
      start (controller) { controller.error(new Error('cut')) }
    })))
    await expect(cut()).rejects.toBeInstanceOf(InterruptedBodyError)
    const read = jest.fn()
      .mockImplementationOnce(cut)
      .mockResolvedValue('ok')
    await expect(retryRead(read, clock())).resolves.toBe('ok')
    const invalid = jest.fn(() => JSON.parse('{"cut":'))
    await expect(retryRead(invalid, clock())).rejects.toMatchObject({ failedCheck: 'backend-read' })
    expect(invalid).toHaveBeenCalledTimes(1)
  })

  test.each([404, 403, 400, 401, 501])('ends on HTTP %i without a renewal callback', async code => {
    const read = jest.fn().mockRejectedValue(status(code))
    await expect(retryRead(read, clock())).rejects.toMatchObject({ failedCheck: 'backend-read' })
    expect(read).toHaveBeenCalledTimes(1)
  })

  test('renews once on 401 and uses the new session on the repeated read', async () => {
    const options = clock()
    let session = 'old'
    const renew = jest.fn(async () => { session = 'new' })
    const read = jest.fn(() => {
      if (session === 'old') throw status(401)
      return session
    })
    await expect(retryRead(read, { ...options, renew })).resolves.toBe('new')
    expect(renew).toHaveBeenCalledWith(options.deadline)
    expect(options.onRetry).toHaveBeenCalledTimes(1)
    expect(options.pause).not.toHaveBeenCalled()
  })

  test('a second 401 fails even after an intervening transient error', async () => {
    const renew = jest.fn()
    const read = jest.fn().mockRejectedValueOnce(status(401)).mockRejectedValueOnce(status(502)).mockRejectedValue(status(401))
    await expect(retryRead(read, { ...clock(), renew })).rejects.toMatchObject({ failedCheck: 'backend-read' })
    expect(renew).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(3)
  })

  test.each([401, 502])('strict mode stops on %i without renewal or backoff', async code => {
    const renew = jest.fn()
    const read = jest.fn().mockRejectedValue(status(code))
    await expect(retryRead(read, { ...clock(), strict: true, renew })).rejects.toMatchObject({ failedCheck: 'backend-read' })
    expect(read).toHaveBeenCalledTimes(1)
    expect(renew).not.toHaveBeenCalled()
  })

  test('valid pending receipts reset exponential backoff and count as polls', async () => {
    const options = clock()
    const read = jest.fn().mockRejectedValueOnce(status(502)).mockRejectedValueOnce(status(503))
      .mockResolvedValueOnce(null).mockRejectedValueOnce(status(504)).mockResolvedValue('booked')
    await expect(retryRead(read, { ...options, pending: 'pending' })).resolves.toBe('booked')
    expect(options.pause.mock.calls.map(([ms]) => ms)).toEqual([2000, 4000, 2000, 2000])
    expect(options.onRetry).toHaveBeenCalledTimes(4)
  })

  test('preserves the final second for a last read', async () => {
    const options = clock(2500)
    const read = jest.fn().mockRejectedValueOnce(status(503)).mockImplementation(() => options.now())
    await expect(retryRead(read, options)).resolves.toBe(1500)
    expect(options.onRetry).toHaveBeenCalledTimes(1)
  })

  test('refuses a result arriving at the deadline and starts no further read', async () => {
    const options = clock(1000)
    const read = jest.fn(async () => {
      await options.pause(1000)
      return 'late'
    })
    await expect(retryRead(read, { ...options, deadlineCheck: 'deadline' })).rejects.toMatchObject({ failedCheck: 'deadline' })
    await expect(retryRead(read, options)).rejects.toThrow('after 0 repeated reads')
    expect(read).toHaveBeenCalledTimes(1)
  })

  test('lagging nodes repeat only for RPC calls', () => {
    const error = { info: { error: { message: 'header not found' } } }
    expect(transientRead(error, true)).toBe(true)
    expect(transientRead(error, false)).toBe(false)
    expect(transientRead({ code: 'NETWORK_ERROR', event: 'changed' }, true)).toBe(false)
  })
})
