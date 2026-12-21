// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs'
import { describe, expect, test } from '@jest/globals'

const source = readFileSync(new URL('../src/dfx-protocol.js', import.meta.url), 'utf8')
const declarations = readFileSync(new URL('../types/src/dfx-protocol.d.ts', import.meta.url), 'utf8')

// The `@throws` lines of every documented member, in order, keyed by member name and overload index.
function throwsByMember (text, memberPattern) {
  const members = new Map()
  const blockRe = /\/\*\*([\s\S]*?)\*\/\s*\n\s*([^\n]*)/g
  let match
  while ((match = blockRe.exec(text))) {
    const member = memberPattern.exec(match[2])
    if (!member) continue
    const lines = match[1].split('\n')
      .map(line => line.replace(/^\s*\*\s?/, '').trim())
      .filter(line => line.startsWith('@throws'))
    if (lines.length === 0) continue
    const name = member[1]
    const overloads = members.get(name) || []
    overloads.push(lines)
    members.set(name, overloads)
  }
  return members
}

// In the source the three constructor overloads are JSDoc blocks directly above each other.
function sourceThrows () {
  const members = throwsByMember(source, /^\s*(?:async\s+)?(constructor|[a-zA-Z]+)\s*\(/)
  const constructorBlocks = source.split('\n  constructor (')[0].split('Creates a new').slice(1)
    .map(block => block.split('\n').map(line => line.replace(/^\s*\*\s?/, '').trim()).filter(line => line.startsWith('@throws')))
  members.set('constructor', constructorBlocks)
  return members
}

const PLAIN_OBJECT = {
  constructor: '@throws {ValueError} If config is null, an array, a primitive or not a plain object.',
  buy: '@throws {ValueError} If options or options.config is null, an array, a primitive or not a plain object.',
  sell: '@throws {ValueError} If options or options.config is null, an array, a primitive or not a plain object.',
  quoteBuy: '@throws {ValueError} If options or options.config is null, an array, a primitive or not a plain object.',
  quoteSell: '@throws {ValueError} If options or options.config is null, an array, a primitive or not a plain object.',
  getTransactionDetail: '@throws {ValueError} If options is null, an array, a primitive or not a plain object.'
}

describe('type declarations', () => {
  const fromSource = sourceThrows()
  const fromDeclarations = throwsByMember(declarations, /^\s*(constructor|[a-zA-Z]+)\s*\(/)

  test.each(Object.keys(PLAIN_OBJECT))('%s documents its @throws lines in the source and the declarations alike', name => {
    expect(fromSource.get(name)).toBeDefined()
    expect(fromDeclarations.get(name)).toEqual(fromSource.get(name))
  })

  test.each(Object.entries(PLAIN_OBJECT))('%s documents the plain-object ValueError in every overload', (name, line) => {
    const overloads = fromDeclarations.get(name)
    expect(overloads.length).toBe(name === 'constructor' ? 3 : 1)
    for (const lines of overloads) expect(lines).toContain(line)
  })
})
