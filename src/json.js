// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

class JsonNumber {
  constructor (text) {
    this.text = text
    Object.freeze(this)
  }
}

export function numberText (value) {
  return value instanceof JsonNumber ? value.text : value
}

export function parseNumbers (text) {
  // Tag string and number values separately so no JSON string can imitate a number.
  const tagged = text.replace(/("(?:[^"\\]|\\[\s\S])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(\s*:)?/g, (token, value, key) => {
    if (key) return token
    return value.startsWith('"') ? '"s' + value.slice(1) : '"n' + value + '"'
  })
  return JSON.parse(tagged, (_key, value) => {
    if (typeof value !== 'string') return value
    return value.startsWith('n') ? new JsonNumber(value.slice(1)) : value.slice(1)
  })
}
