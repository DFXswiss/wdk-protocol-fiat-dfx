// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from 'node:crypto'
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export class AccountLockError extends Error {}

export function lockDirectory () {
  const parent = join(userInfo().homedir, '.wdk-protocol-fiat-dfx')
  const root = join(parent, 'locks')
  for (const dir of [parent, root]) {
    try {
      mkdirSync(dir, { mode: 0o700 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0) {
      throw new AccountLockError(`not run: lock directory ${dir} must be a directory owned by the current user without group or other write access`)
    }
  }
  return root
}

export function simulatorLockPath () {
  return join(lockDirectory(), 'wdk-wallet-ui-run.lock')
}

export function extraLockPath (path) {
  return join(lockDirectory(), `extra-${basename(path)}.lock`)
}

function accountLockPath (root, chainId, address) {
  return join(root, `wdk-real-sell-${chainId}-${address}.lock`)
}

function removalCommand (chainId, address, owner) {
  const purchase = owner.pendingPurchase === undefined ? '' : ` --purchase-resolved ${owner.pendingPurchase}`
  return `node e2e/account-lock.mjs --remove --chain-id ${chainId} --account ${address} --owner-pid ${owner.pid} --owner-started ${owner.startedAt} --confirm-stopped${purchase}`
}

function isExternalId (value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[^A-Za-z0-9._:-]/.test(value)
}

export function trackSend () {
  let pending = false
  let pendingPurchase
  const hashes = new Set()
  const noteHash = hash => {
    if (typeof hash === 'string' && /^0x[0-9a-f]{64}$/i.test(hash)) hashes.add(hash.toLowerCase())
  }
  return {
    begin () { pending = true },
    beginPurchase (externalId, lock) {
      if (!isExternalId(externalId) || !lock || pendingPurchase !== undefined) throw new Error('Cannot start purchase tracking')
      lock.updatePurchase(undefined, externalId)
      pendingPurchase = externalId
    },
    finishPurchase (lock) {
      lock.updatePurchase(pendingPurchase, undefined)
      pendingPurchase = undefined
    },
    noteHash,
    noteError (error) {
      if (!pending && pendingPurchase === undefined) return
      const causes = new Set([error])
      for (const cause of causes) {
        if (!cause || typeof cause !== 'object') continue
        noteHash(cause.hash)
        noteHash(cause.transactionHash)
        noteHash(cause.userOperationHash)
        noteHash(cause.userOpHash)
        noteHash(cause.receipt?.hash)
        noteHash(cause.receipt?.transactionHash)
        noteHash(cause.transaction?.hash)
        if (cause.cause) causes.add(cause.cause)
      }
    },
    finish (status) {
      if (status === 0 || status === 1 || status === 0n || status === 1n) pending = false
    },
    release (lock) { lock?.(pending || pendingPurchase !== undefined ? hashes : undefined, pendingPurchase) }
  }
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
      typeof owner.startedAt !== 'string' || new Date(owner.startedAt).toJSON() !== owner.startedAt ||
      (owner.pendingPurchase !== undefined && !isExternalId(owner.pendingPurchase))) return null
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
    recovery = `run ${removalCommand(chainId, address, owner)} from the repository root`
  }
  const pending = owner?.pendingPurchase === undefined
    ? 'A send or purchase by that run may still be pending.'
    : `A bank transfer may still be pending for external transaction ID ${owner.pendingPurchase}. Check the DFX purchase status and bank transfer before removing the lock.`
  return new AccountLockError(`not run: account lock ${lockPath} is held${location}${details}. ${pending} Confirm the run has stopped, check the account's pending transactions and, for a smart account, the bundler's pending user operations. Once all operations are resolved, ${recovery}.`)
}

function publishOwner (root, lockPath, owner, replace = false) {
  const pending = mkdtempSync(join(root, '.wdk-account-lock-'))
  try {
    const stagedOwner = join(pending, 'owner.json')
    writeFileSync(stagedOwner, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
    try {
      if (replace) renameSync(stagedOwner, lockPath)
      else linkSync(stagedOwner, lockPath)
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
  try {
    const root = lockDirectory()
    const lockPath = accountLockPath(root, chainId, address)
    const stat = lstatSync(lockPath, { throwIfNoEntry: false })
    if (stat) throw heldLockError(lockPath, chainId, address, stat)

    const owner = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      script,
      host: hostname(),
      token: randomBytes(16).toString('hex')
    }
    if (!publishOwner(root, lockPath, owner)) throw heldLockError(lockPath, chainId, address)

    const release = (pendingHashes, pendingPurchase) => {
      if (pendingPurchase !== undefined) {
        console.error(`Account lock ${JSON.stringify(lockPath)} retained because the purchase may still be pending. External transaction ID: ${pendingPurchase}.`)
        console.error(`After confirming the run has stopped and the purchase is resolved, run ${removalCommand(chainId, address, { ...owner, pendingPurchase })} from the repository root.`)
        return
      }
      if (pendingHashes !== undefined) {
        console.error(`Account lock ${JSON.stringify(lockPath)} retained because a send may still be pending. Known transaction or user-operation hashes: ${[...pendingHashes].join(', ') || 'none'}.`)
        console.error(`After confirming the run has stopped and no transaction or user operation is pending, run ${removalCommand(chainId, address, owner)} from the repository root.`)
        return
      }
      try {
        if (lockDirectory() !== root) throw new Error('Lock directory changed')
        const result = withGuard(`${lockPath}.guard`, () => {
          const current = readOwner(lockPath)
          if (current?.token === owner.token && current.pendingPurchase === undefined) unlinkSync(lockPath)
        })
        if (result === null) console.error(`Guard is held. Account lock ${JSON.stringify(lockPath)} was left for manual removal with account-lock.mjs.`)
      } catch {
        console.error(`Could not release account lock ${JSON.stringify(lockPath)}. Inspect the lock and its guard before recovery.`)
      }
    }
    release.updatePurchase = (previous, next) => {
      if (lockDirectory() !== root) throw new Error('Lock directory changed')
      const updated = withGuard(`${lockPath}.guard`, () => {
        const current = readOwner(lockPath)
        if (current?.token !== owner.token || current.pendingPurchase !== previous) return false
        return publishOwner(root, lockPath, { ...current, pendingPurchase: next }, true)
      })
      if (!updated) throw new Error('Could not update purchase tracking in the account lock')
    }
    return release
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
      case '--purchase-resolved':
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
  const purchaseResolved = options.get('--purchase-resolved')
  if (!options.has('--remove') || !options.has('--confirm-stopped') ||
      !/^(?:0|[1-9][0-9]*)$/.test(chainId) || !/^0x[0-9a-f]{40}$/i.test(account) ||
      !/^[0-9]+$/.test(ownerPidArg) || !Number.isSafeInteger(ownerPid) || ownerPid <= 0 ||
      new Date(ownerStarted).toJSON() !== ownerStarted ||
      (options.has('--purchase-resolved') && !isExternalId(purchaseResolved))) return null
  return { chainId, address: account.toLowerCase(), ownerPid, ownerStarted, purchaseResolved }
}

function removeAccountLock (args) {
  const options = parseRemovalArgs(args)
  if (!options) {
    console.error('Usage: node e2e/account-lock.mjs --remove --chain-id <id> --account <address> --owner-pid <pid> --owner-started <iso> --confirm-stopped [--purchase-resolved <external-id>]')
    return 2
  }

  let lockPath
  let guardPath
  try {
    lockPath = accountLockPath(lockDirectory(), options.chainId, options.address)
    guardPath = `${lockPath}.guard`
    const status = withGuard(guardPath, () => {
      const stat = lstatSync(lockPath, { throwIfNoEntry: false })
      if (!stat) {
        process.stdout.write(`No account lock exists at ${JSON.stringify(lockPath)}.\n`)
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
      if (owner.pendingPurchase !== undefined && options.purchaseResolved !== owner.pendingPurchase) {
        console.error(`A bank transfer may still be pending. After resolving the purchase, pass --purchase-resolved ${owner.pendingPurchase}.`)
        return 3
      }
      process.stdout.write(`Removing account lock ${JSON.stringify(lockPath)}${ownerDetails(owner)}.\n`)
      unlinkSync(lockPath)
      return 0
    })
    if (status !== null) return status
    console.error(`Guard ${JSON.stringify(guardPath)} is held. A release or removal may be running. If a crash left the guard, remove it by hand only after confirming that no run, release or removal is active.`)
  } catch (error) {
    if (error instanceof AccountLockError) console.error(error.message)
    else console.error(`Could not remove account lock ${JSON.stringify(lockPath)}. Inspect it and guard ${JSON.stringify(guardPath)} before recovery.`)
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
