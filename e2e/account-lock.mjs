// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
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

// The patched starter's count of signed and submitted user operations, as JSON text
// {"account": "<address>", "count": <n>}: the count for that account, or null for any other content.
export function parseUserOperationCount (text, account) {
  let saved
  try {
    saved = JSON.parse(text)
  } catch {
    return null
  }
  const address = /^0x[0-9a-fA-F]{40}$/
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) || Object.keys(saved).length !== 2 ||
      typeof saved.account !== 'string' || !address.test(saved.account) || typeof account !== 'string' || !address.test(account) ||
      saved.account.toLowerCase() !== account.toLowerCase() || !Number.isSafeInteger(saved.count) || saved.count < 0) return null
  return saved.count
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
    // A rejected transfer: called only after the nonces, the balances and the backend list
    // showed that nothing was sent. Those reads cannot see a user operation that a bundler still
    // holds, so the wallet's count of signed and submitted user operations must also be unchanged:
    // two equal non-negative safe integers. Any other outcome keeps the attempt pending.
    settleRejected (userOperationsBefore, userOperationsAfter) {
      const count = value => Number.isSafeInteger(value) && value >= 0
      if (!count(userOperationsBefore) || !count(userOperationsAfter) || userOperationsBefore !== userOperationsAfter) return false
      pending = false
      return true
    },
    // A rejected transfer of a plain account (Sepolia): no bundler is involved, and the pending
    // nonce the caller compared already covers a transaction in the node's pool.
    settleRejectedPlainAccount () { pending = false },
    get pending () { return pending },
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

function syncDirectory (dir) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

// The owner record is on disk before it is published, and the publication is on disk
// before this returns: fsync of the staged file, link or rename, then fsync of the lock directory.
function publishOwner (root, lockPath, owner, replace = false) {
  const pending = mkdtempSync(join(root, '.wdk-account-lock-'))
  try {
    const stagedOwner = join(pending, 'owner.json')
    const fd = openSync(stagedOwner, 'wx', 0o600)
    try {
      writeFileSync(fd, JSON.stringify(owner))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      if (replace) renameSync(stagedOwner, lockPath)
      else linkSync(stagedOwner, lockPath)
    } catch (error) {
      if (error.code === 'EEXIST') return false
      throw error
    }
    syncDirectory(root)
    return true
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

// Start time of a process as the operating system reports it, or null when no such process runs.
export function processStartTime (pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      env: { ...process.env, LC_ALL: 'C' }
    }).trim().replace(/\s+/g, ' ')
    return text === '' ? null : text
  } catch (error) {
    if (error?.status === 1) return null
    throw new AccountLockError('not run: the process list cannot be read to check the simulator lock owner')
  }
}

function readSimulatorOwner (lockPath) {
  const owner = readRecord(lockPath)
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || typeof owner.host !== 'string' ||
      typeof owner.script !== 'string' || typeof owner.processStart !== 'string' || owner.processStart === '' ||
      typeof owner.token !== 'string') return null
  return owner
}

function heldSimulatorLock (lockPath, reason) {
  return new AccountLockError(`not run: simulator lock ${lockPath} is held (${reason}). Confirm that no wallet UI run or build is active before removing it by hand.`)
}

// One simulator lock for run-sale.mjs and build.sh: a file with the owner's PID, the start time
// the operating system reports for that PID, host, script and token. A lock whose owner PID no
// longer runs with that start time on this host is recovered under the guard file.
export function acquireSimulatorLock ({ pid = process.pid, script }) {
  const root = lockDirectory()
  const lockPath = simulatorLockPath()
  const processStart = processStartTime(pid)
  if (processStart === null) throw new AccountLockError(`not run: process ${pid} does not run`)
  const owner = { pid, processStart, host: hostname(), script, token: randomBytes(16).toString('hex') }
  const release = () => {
    const result = withGuard(`${lockPath}.guard`, () => {
      if (readSimulatorOwner(lockPath)?.token !== owner.token) return false
      unlinkSync(lockPath)
      syncDirectory(root)
      return true
    })
    if (result !== true) throw new Error(`simulator lock ${lockPath} was not released`)
  }
  if (publishOwner(root, lockPath, owner)) return { lockPath, token: owner.token, release }
  const recovered = withGuard(`${lockPath}.guard`, () => {
    const stat = lstatSync(lockPath, { throwIfNoEntry: false })
    if (stat && stat.isDirectory()) throw heldSimulatorLock(lockPath, 'an older lock directory exists at this path; remove it with rmdir')
    if (stat && !stat.isFile()) throw heldSimulatorLock(lockPath, 'a non-regular entry exists at this path')
    if (stat) {
      const current = readSimulatorOwner(lockPath)
      if (!current) throw heldSimulatorLock(lockPath, 'the owner record cannot be read')
      const details = `script ${JSON.stringify(current.script)}, PID ${current.pid}, host ${JSON.stringify(current.host)}`
      if (current.host !== hostname()) throw heldSimulatorLock(lockPath, `${details}; owner is on another host`)
      if (processStartTime(current.pid) === current.processStart) throw heldSimulatorLock(lockPath, `${details}; owner is running`)
      unlinkSync(lockPath)
      syncDirectory(root)
      console.error(`Recovered simulator lock ${JSON.stringify(lockPath)}: owner ${details} no longer runs.`)
    }
    return publishOwner(root, lockPath, owner)
  })
  if (recovered === null) throw heldSimulatorLock(lockPath, 'its guard is held')
  if (!recovered) throw heldSimulatorLock(lockPath, 'another run took it')
  return { lockPath, token: owner.token, release }
}

function simulatorLockCli (args) {
  const [action, ...rest] = args
  const options = new Map()
  for (let index = 0; index < rest.length; index += 2) {
    if (options.has(rest[index]) || rest[index + 1] === undefined) return 2
    options.set(rest[index], rest[index + 1])
  }
  const pid = Number(options.get('--owner-pid'))
  if (!/^[1-9][0-9]*$/.test(options.get('--owner-pid') ?? '') || !Number.isSafeInteger(pid)) return 2
  try {
    if (action === 'acquire' && options.size === 2 && /^[A-Za-z0-9._-]{1,64}$/.test(options.get('--script') ?? '')) {
      const lock = acquireSimulatorLock({ pid, script: options.get('--script') })
      process.stdout.write(`${lock.token}\n`)
      return 0
    }
    if (action === 'release' && options.size === 2 && /^[0-9a-f]{32}$/.test(options.get('--token') ?? '')) {
      const lockPath = simulatorLockPath()
      const result = withGuard(`${lockPath}.guard`, () => {
        const current = readSimulatorOwner(lockPath)
        if (current?.token !== options.get('--token') || current.pid !== pid) return false
        unlinkSync(lockPath)
        syncDirectory(lockDirectory())
        return true
      })
      if (result === true) return 0
      console.error(`Simulator lock ${JSON.stringify(lockPath)} was not released: it is not held by this owner, or its guard is held.`)
      return 1
    }
  } catch (error) {
    console.error(error instanceof AccountLockError ? error.message : 'simulator lock failed')
    return 1
  }
  return 2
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

if (isEntryPoint()) {
  const args = process.argv.slice(2)
  if (args[0] === '--simulator-lock') {
    process.exitCode = simulatorLockCli(args.slice(1))
    if (process.exitCode === 2) console.error('Usage: node e2e/account-lock.mjs --simulator-lock acquire --owner-pid <pid> --script <name> | release --owner-pid <pid> --token <token>')
  } else {
    process.exitCode = removeAccountLock(args)
  }
}
