// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from 'node:crypto'
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync, openSync,
  readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export class AccountLockError extends Error {}

function accountLockPath (tempRoot, chainId, address) {
  return join(tempRoot, `wdk-real-sell-${chainId}-${address}.lock`)
}

function readRecord (path) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!fstatSync(fd).isFile()) return null
      return JSON.parse(readFileSync(fd, 'utf8'))
    } finally {
      closeSync(fd)
    }
  } catch {}
  return null
}

function readOwner (lockPath) {
  const owner = readRecord(lockPath)
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || typeof owner.host !== 'string' || typeof owner.script !== 'string' ||
      typeof owner.startedAt !== 'string' || new Date(owner.startedAt).toJSON() !== owner.startedAt) return null
  return owner
}

function ownerDetails (owner) {
  return ` (script ${JSON.stringify(owner.script)}, PID ${owner.pid}, host ${JSON.stringify(owner.host)}, started ${owner.startedAt})`
}

function heldLockError (lockPath, chainId, address, stat) {
  if (stat === undefined) {
    try { stat = lstatSync(lockPath) } catch {}
  }
  const isDirectory = stat?.isDirectory()
  const owner = stat?.isFile() ? readOwner(lockPath) : null
  const details = owner ? ownerDetails(owner) : ''
  const location = isDirectory ? ' (a directory exists at this path)' : ''
  let recovery = 'inspect the lock file and remove it by hand'
  if (isDirectory) {
    recovery = 'inspect the lock directory and remove it by hand'
  } else if (stat && !stat.isFile()) {
    recovery = 'inspect the non-regular entry and remove it by hand'
  } else if (owner) {
    recovery = `run node e2e/account-lock.mjs --remove --chain-id ${chainId} --account ${address} --owner-pid ${owner.pid} --owner-started ${owner.startedAt} --confirm-stopped from the repository root`
  }
  return new AccountLockError(`not run: account lock ${lockPath} is held${location}${details}. A send by that run may still be pending. Confirm the run has stopped, check the account's pending transactions and, for a smart account, the bundler's pending user operations. Once none are pending, ${recovery}.`)
}

function publishOwner (tempRoot, lockPath, owner) {
  const pending = mkdtempSync(join(tempRoot, '.wdk-account-lock-'))
  try {
    const stagedOwner = join(pending, 'owner.json')
    writeFileSync(stagedOwner, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
    try {
      linkSync(stagedOwner, lockPath)
      return true
    } catch (error) {
      if (error.code === 'EEXIST') return false
      throw error
    }
  } finally {
    try {
      rmSync(pending, { recursive: true, force: true })
    } catch {
      console.error(`Could not clean up staging directory ${JSON.stringify(pending)}.`)
    }
  }
}

function withGuard (guardPath, action) {
  const guard = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    host: hostname(),
    token: randomBytes(16).toString('hex')
  }
  let fd
  try {
    fd = openSync(guardPath, 'wx', 0o600)
  } catch (error) {
    if (error.code === 'EEXIST') return null
    throw error
  }
  try {
    try {
      writeFileSync(fd, JSON.stringify(guard))
    } finally {
      closeSync(fd)
    }
    return action()
  } finally {
    try {
      if (readRecord(guardPath)?.token === guard.token) unlinkSync(guardPath)
    } catch {
      console.error(`Could not remove guard ${JSON.stringify(guardPath)}.`)
    }
  }
}

export async function acquireAccountLock ({ chainId, account, script }) {
  const address = account.toLowerCase()
  const tempRoot = tmpdir()
  const lockPath = accountLockPath(tempRoot, chainId, address)
  try {
    const stat = lstatSync(lockPath, { throwIfNoEntry: false })
    if (stat) throw heldLockError(lockPath, chainId, address, stat)

    const owner = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      script,
      host: hostname(),
      token: randomBytes(16).toString('hex')
    }
    if (!publishOwner(tempRoot, lockPath, owner)) throw heldLockError(lockPath, chainId, address)

    return () => {
      try {
        const result = withGuard(`${lockPath}.guard`, () => {
          if (readOwner(lockPath)?.token === owner.token) unlinkSync(lockPath)
        })
        if (result === null) console.error(`Guard is held. Account lock ${JSON.stringify(lockPath)} was left for manual removal with account-lock.mjs.`)
      } catch {
        console.error(`Could not release account lock ${JSON.stringify(lockPath)}. Inspect the lock and its guard before recovery.`)
      }
    }
  } catch (error) {
    if (error instanceof AccountLockError) throw error
    throw new AccountLockError('not run: cannot acquire account lock', { cause: error })
  }
}

function parseRemovalArgs (args) {
  const options = new Map()
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    if (options.has(flag)) return null
    switch (flag) {
      case '--remove':
      case '--confirm-stopped':
        options.set(flag, true)
        break
      case '--chain-id':
      case '--account':
      case '--owner-pid':
      case '--owner-started':
        index += 1
        options.set(flag, args[index])
        break
      default:
        return null
    }
  }
  const chainId = options.get('--chain-id')
  const account = options.get('--account')
  const ownerPidArg = options.get('--owner-pid')
  const ownerPid = Number(ownerPidArg)
  const ownerStarted = options.get('--owner-started')
  if (!options.has('--remove') || !options.has('--confirm-stopped') ||
      !/^(?:0|[1-9][0-9]*)$/.test(chainId) || !/^0x[0-9a-f]{40}$/i.test(account) ||
      !/^[0-9]+$/.test(ownerPidArg) || !Number.isSafeInteger(ownerPid) || ownerPid <= 0 ||
      new Date(ownerStarted).toJSON() !== ownerStarted) return null
  return { chainId, address: account.toLowerCase(), ownerPid, ownerStarted }
}

function removeAccountLock (args) {
  const options = parseRemovalArgs(args)
  if (!options) {
    console.error('Usage: node e2e/account-lock.mjs --remove --chain-id <id> --account <address> --owner-pid <pid> --owner-started <iso> --confirm-stopped')
    return 2
  }

  const lockPath = accountLockPath(tmpdir(), options.chainId, options.address)
  const guardPath = `${lockPath}.guard`
  try {
    const status = withGuard(guardPath, () => {
      const stat = lstatSync(lockPath, { throwIfNoEntry: false })
      if (!stat) {
        console.log(`No account lock exists at ${JSON.stringify(lockPath)}.`)
        return 0
      }
      if (!stat.isFile()) {
        console.error(`The entry at ${JSON.stringify(lockPath)} is not a regular file. It must be inspected and removed by hand after the same checks.`)
        return 3
      }
      const owner = readOwner(lockPath)
      if (!owner) {
        console.error(`The owner of account lock ${JSON.stringify(lockPath)} cannot be confirmed. The file must be inspected and removed by hand after the same checks.`)
        return 3
      }
      if (owner.pid !== options.ownerPid || owner.startedAt !== options.ownerStarted) {
        console.error(`Account lock ${JSON.stringify(lockPath)} now belongs to a different run${ownerDetails(owner)}.`)
        return 3
      }
      console.log(`Removing account lock ${JSON.stringify(lockPath)}${ownerDetails(owner)}.`)
      unlinkSync(lockPath)
      return 0
    })
    if (status !== null) return status
    console.error(`Guard ${JSON.stringify(guardPath)} is held. A release or removal may be running. If a crash left the guard, remove it by hand only after confirming that no run, release or removal is active.`)
  } catch {
    console.error(`Could not remove account lock ${JSON.stringify(lockPath)}. Inspect it and guard ${JSON.stringify(guardPath)} before recovery.`)
  }
  return 3
}

function isEntryPoint () {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

if (isEntryPoint()) process.exitCode = removeAccountLock(process.argv.slice(2))
