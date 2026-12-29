// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { setTimeout as delay } from 'node:timers/promises'
import { InterruptedBodyError } from './dfx-live-io.mjs'

export class NotRunError extends Error {}

export class CheckError extends Error {
  constructor (failedCheck, message, failedStep) {
    super(message)
    this.failedCheck = failedCheck
    this.failedStep = failedStep
  }
}

export function isLagging (error) {
  const pending = [error]
  const seen = new Set()
  while (pending.length) {
    const item = pending.pop()
    if (!item || typeof item !== 'object' || seen.has(item)) continue
    seen.add(item)
    if (item.code === -32001 || (typeof item.message === 'string' && /(?:block|header) not found/i.test(item.message))) return true
    pending.push(item.error, item.info, item.cause)
  }
  return false
}

export async function readBeforeDeadline (deadline, read, now = Date.now) {
  const remaining = deadline - now()
  if (remaining <= 0) throw new ReadDeadlineError('RPC read deadline reached')
  const signal = AbortSignal.timeout(remaining)
  let onAbort
  const timeout = new Promise((resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const result = await Promise.race([read(), timeout])
    if (now() >= deadline) throw new ReadDeadlineError('RPC read deadline reached')
    return result
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export class ReadDeadlineError extends Error {}

const TRANSIENT_HTTP = new Set([408, 425, 429, 500, 502, 503, 504])
const CONNECTION_ERRORS = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENETDOWN', 'ENETUNREACH',
  'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH'
])

export function transientRead (error, rpc) {
  const status = error?.status ?? error?.statusCode ?? error?.response?.statusCode ?? error?.response?.status ?? error?.info?.response?.statusCode
  if (status != null) return TRANSIENT_HTTP.has(status)
  if (error instanceof CheckError || error instanceof SyntaxError || error?.cause instanceof SyntaxError) return false
  if (error instanceof InterruptedBodyError || error instanceof ReadDeadlineError) return true
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' ||
      CONNECTION_ERRORS.has(error?.code) || CONNECTION_ERRORS.has(error?.cause?.code)) return true
  if (error instanceof TypeError && (error.message === 'terminated' ||
      (error.message === 'fetch failed' && !error.cause))) return true
  if (!rpc) return false
  return error?.code === 'TIMEOUT' ||
    (error?.code === 'NETWORK_ERROR' && error.event !== 'changed') || isLagging(error)
}

// Only the read itself is inside the loop. A valid pending result has its own polling cadence.
export async function retryRead (read, {
  rpc = false, check, message, deadline: stop, onRetry = () => {}, noteError = () => {}, now = Date.now, pause = delay, pending, renew, strict = false, deadlineCheck = check, signal
}) {
  let renewed = false
  let repeats = 0
  let backoff = 2_000
  let reason = message
  const expired = () => new CheckError(deadlineCheck, `${reason} after ${repeats} repeated reads`)
  while (true) {
    signal?.throwIfAborted()
    if (now() >= stop) throw expired()
    if (repeats) onRetry()
    let wait = 0
    try {
      const attemptEnd = rpc ? Math.min(stop, now() + 30_000) : stop
      const result = await readBeforeDeadline(attemptEnd, () => read(attemptEnd), now)
      if (!pending || result !== null) return result
      reason = pending
      wait = 2_000
      backoff = 2_000
    } catch (error) {
      noteError(error)
      if (error instanceof CheckError || error instanceof NotRunError) throw error
      reason = message
      if (now() >= stop) throw expired()
      if (error?.status === 401 && renew && !strict && !renewed) {
        renewed = true
        await renew(stop)
      } else {
        if (strict || !transientRead(error, rpc)) throw new CheckError(check, message)
        wait = backoff
        backoff = Math.min(20_000, backoff * 2)
      }
    }
    const remaining = stop - now()
    if (remaining <= 0) throw expired()
    // Keep a final request slot when the normal backoff would consume the rest of the step.
    const waitMs = remaining > 1_000 ? Math.min(wait, remaining - 1_000) : Math.min(wait, remaining)
    if (waitMs) await pause(waitMs, undefined, { signal })
    if (now() >= stop) throw expired()
    repeats++
  }
}
