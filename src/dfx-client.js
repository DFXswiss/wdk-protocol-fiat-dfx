// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { NoSuchElementError, ProviderError, ValueError } from '@tetherto/wdk-wallet/protocols'
import { ProviderErrorReason } from '@tetherto/wdk-wallet'
import { parseNumbers } from './json.js'
import { unexpected } from './amounts.js'
import { INPUT_ERRORS } from './constants.js'

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

class ResponseTooLargeError extends Error {}

async function readBody (body) {
  if (body === null) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) throw new ResponseTooLargeError('DFX response exceeded 8 MiB')
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

function attributableInput (data, detail) {
  const code = data?.errors?.[0]?.error ?? data?.error
  if (INPUT_ERRORS.has(code)) return true
  if (code && code !== 'Bad Request' && code !== 'Unprocessable Entity') return false
  const messages = Array.isArray(data?.message) ? data.message : [data?.message]
  const field = detail ? 'uid' : '(?:amount|targetAmount|asset|currency)'
  // Accept explicit field validation, not arbitrary errors from an input-taking endpoint.
  const validation = new RegExp(`^(?:${field}\\b.*\\b(?:must|should)\\b|invalid ${field}\\b)`, 'i')
  return messages.some(message => typeof message === 'string' && validation.test(message))
}

export default class DfxClient {
  /** @internal */
  constructor (config) {
    /** @private */
    this._fetch = config.fetch ?? globalThis.fetch
    /** @private */
    this._timeout = config.timeout ?? 30000
    /** @private */
    this._base = config.environment === 'local' ? config.apiUrl : config.environment === 'sandbox' ? 'https://dev.api.dfx.swiss' : 'https://api.dfx.swiss'
  }

  /** @internal */
  async _request (path, { method = 'GET', body, token, input = false, detail = false } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this._timeout)
    const headers = { Accept: 'application/json' }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (token !== undefined) headers.Authorization = `Bearer ${token}`
    try {
      let response
      let text
      let redirected
      try {
        response = await this._fetch.call(globalThis, `${this._base}${path}`, { method, headers, body, signal: controller.signal, redirect: 'error' })
        redirected = response.redirected === true ||
          (typeof response.url === 'string' && response.url !== '' && new URL(response.url).origin !== new URL(this._base).origin)
        if (!redirected) text = await readBody(response.body)
      } catch (cause) {
        const timedOut = controller.signal.aborted
        if (cause instanceof ResponseTooLargeError) controller.abort()
        throw new ProviderError(timedOut ? 'DFX request timed out' : 'DFX network request failed', {
          reason: timedOut ? ProviderErrorReason.REQUEST_TIMEOUT : ProviderErrorReason.NETWORK_ERROR,
          cause
        })
      }
      if (redirected) throw new ProviderError('DFX network request failed', { reason: ProviderErrorReason.NETWORK_ERROR })
      let data
      try {
        data = parseNumbers(text)
      } catch (cause) {
        if (response.ok) throw unexpected('Invalid JSON in DFX response', cause)
      }
      if (!response.ok) {
        const message = typeof data?.message === 'string' && data.message.length > 0
          ? data.message
          : Array.isArray(data?.message) && data.message.length > 0 && data.message.every(item => typeof item === 'string' && item.length > 0)
            ? data.message.join('; ')
            : `DFX HTTP ${response.status}`
        if (path === '/v1/auth' && method === 'POST' && (response.status === 401 || (response.status === 400 && data?.message === 'Invalid signature'))) {
          throw new ProviderError(message, { reason: ProviderErrorReason.UNAUTHORIZED })
        }
        if (response.status === 404 && detail) throw new NoSuchElementError(message)
        if ((response.status === 400 || response.status === 422) && input && attributableInput(data, detail)) throw new ValueError(message)
        const reason = {
          401: ProviderErrorReason.UNAUTHORIZED,
          403: ProviderErrorReason.FORBIDDEN,
          408: ProviderErrorReason.REQUEST_TIMEOUT
        }[response.status] ?? ProviderErrorReason.INTERNAL_SERVER_ERROR
        throw new ProviderError(message, { reason })
      }
      return data
    } finally {
      clearTimeout(timer)
    }
  }
}
