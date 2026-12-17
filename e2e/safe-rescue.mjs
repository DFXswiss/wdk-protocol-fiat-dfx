// Copyright 2026 DFX AG
// SPDX-License-Identifier: Apache-2.0

import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import {
  AbiCoder,
  Contract,
  Interface,
  JsonRpcProvider,
  ZeroAddress,
  formatEther,
  formatUnits,
  getAddress,
  isAddress,
  keccak256,
  parseUnits,
  toBeHex,
  zeroPadValue
} from 'ethers'
import { SafeAccountV0_3_0 } from 'abstractionkit'
import WalletManagerEvm from '@tetherto/wdk-wallet-evm'
import WalletManagerEvmErc4337, { WalletAccountReadOnlyEvmErc4337 } from '@tetherto/wdk-wallet-evm-erc-4337'
import { acquireAccountLock, AccountLockError, trackSend } from './account-lock.mjs'
import { isTransactionHash } from './dfx-live-io.mjs'

const DEFAULT_TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

class UsageError extends Error {}
class NotRunError extends Error {}
const BASE_GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F'
const CHAIN_ID = 8453n
const SAFE_CONFIG = {
  chainId: Number(CHAIN_ID),
  safeModulesVersion: '0.3.0',
  bundlerUrl: 'https://bundler.invalid',
  useNativeCoins: true
}
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function transfer(address,uint256) returns (bool)'
]
const SAFE_ABI = [
  'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures) returns (bool success)'
]
const GAS_PRICE_ORACLE_ABI = [
  'function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)'
]
const erc20Interface = new Interface(ERC20_ABI)
const safeInterface = new Interface(SAFE_ABI)
const gasPriceOracleInterface = new Interface(GAS_PRICE_ORACLE_ABI)
const coder = AbiCoder.defaultAbiCoder()
// Safe execution cannot be estimated by an RPC while the counterfactual Safe has no code.
// This conservative allowance covers the Safe call path plus a standard ERC-20 transfer.
const UNDEPLOYED_TRANSFER_GAS_ESTIMATE = 180_000n

function parseArgs (args) {
  const options = { rpc: undefined, token: DEFAULT_TOKEN, send: false, native: false, tokenProvided: false, receiptTimeoutMinutes: '10' }
  const valued = new Map([
    ['--rpc', 'rpc'], ['--seed-file', 'seedFile'], ['--to', 'to'], ['--token', 'token'],
    ['--fork-fund', 'forkFund'], ['--confirm', 'confirm'],
    ['--priority-fee-gwei', 'priorityFeeGwei'], ['--receipt-timeout-minutes', 'receiptTimeoutMinutes']
  ])
  const seen = new Set()
  for (let i = 0; i < args.length; i++) {
    const name = args[i]
    if (name === '--send') {
      if (seen.has(name)) throw new Error('Duplicate argument: --send')
      seen.add(name)
      options.send = true
    } else if (name === '--native') {
      if (seen.has(name)) throw new Error('Duplicate argument: --native')
      seen.add(name)
      options.native = true
    } else if (valued.has(name)) {
      if (seen.has(name)) throw new Error(`Duplicate argument: ${name}`)
      seen.add(name)
      const value = args[++i]
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`)
      options[valued.get(name)] = value
      if (name === '--token') options.tokenProvided = true
    } else {
      throw new Error('Unknown argument')
    }
  }
  if (!options.rpc) throw new UsageError('Required argument missing: --rpc <url>')
  options.receiptTimeoutMs = Number(options.receiptTimeoutMinutes) * 60_000
  if (!/^[1-9]\d*$/.test(options.receiptTimeoutMinutes) || options.receiptTimeoutMs > 2_147_483_647) {
    throw new UsageError('--receipt-timeout-minutes must be an integer from 1 to 35791')
  }
  if (!options.to) throw new Error('Required argument missing: --to <address>')
  if (!isAddress(options.to)) throw new Error('--to must be a valid EVM address')
  if (!isAddress(options.token)) throw new Error('--token must be a valid EVM address')
  options.to = getAddress(options.to)
  if (options.to === ZeroAddress) throw new Error('--to cannot be the zero address')
  if (!options.native && options.to === getAddress(options.token)) {
    throw new Error('--to cannot be the token contract address')
  }
  options.token = getAddress(options.token)
  if (options.native && options.tokenProvided) throw new Error('--native cannot be used together with --token')
  options.local = ['127.0.0.1', 'localhost'].includes(new URL(options.rpc).hostname.toLowerCase())
  if (options.forkFund !== undefined && !options.local) throw new Error('--fork-fund is allowed only with a local RPC host')
  if (!options.native && options.forkFund !== undefined && options.token !== getAddress(DEFAULT_TOKEN)) {
    throw new Error('--fork-fund supports only Base USDC')
  }
  if (options.priorityFeeGwei !== undefined) {
    if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(options.priorityFeeGwei)) {
      throw new Error('--priority-fee-gwei must be a decimal gwei amount')
    }
    options.priorityFeeWei = parseUnits(options.priorityFeeGwei, 9)
    if (options.priorityFeeWei <= 0n || options.priorityFeeWei > 1_000_000_000n) {
      throw new Error('--priority-fee-gwei must be greater than 0 and at most 1')
    }
  }
  return options
}

async function readSeedFile (path) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error()
    const seed = (await file.readFile('utf8')).trim()
    if (!seed) throw new Error()
    return seed
  } catch {
    throw new Error('Seed file must be a non-empty regular file owned by the current user with owner-only permissions (for example 0600), and must not be a symlink.')
  } finally {
    if (file) await file.close().catch(() => {})
  }
}

const secrets = []

function rememberUrl (value) {
  if (!value) return
  secrets.push(value)
  try {
    const url = new URL(value)
    const rawQueryValues = url.search.slice(1).split('&').map(pair => pair.slice(pair.indexOf('=') + 1))
    for (const part of [...url.pathname.split('/'), ...url.searchParams.values(), ...rawQueryValues, url.username, url.password]) {
      if (part.length >= 16) {
        secrets.push(part)
        try { secrets.push(decodeURIComponent(part)) } catch {}
      }
    }
  } catch {}
}

function maskSensitiveText (value, seed) {
  let message = String(value ?? 'Unknown error')
  if (seed) message = message.split(seed).join('[REDACTED SEED]')
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    message = message.split(secret).join('[REDACTED]')
  }
  return message.replace(/https?:\/\/[^\s<>"']+/gi, '[URL REDACTED]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[TOKEN REDACTED]')
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/((?:session|token|authorization)["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi, '$1[REDACTED]')
    .replace(/\b(?:0x)?[0-9a-fA-F]{64}\b/g, '[REDACTED KEY]')
}

function asBytes32 (value) {
  return zeroPadValue(toBeHex(value), 32)
}

function withGasBuffer (estimate) {
  return (estimate * 120n + 99n) / 100n
}

async function l1FeeUpperBound (provider, data) {
  const unsignedTxSize = BigInt((data.length - 2) / 2 + 200)
  const result = await provider.call({
    to: BASE_GAS_PRICE_ORACLE,
    data: gasPriceOracleInterface.encodeFunctionData('getL1FeeUpperBound', [unsignedTxSize])
  })
  return BigInt(gasPriceOracleInterface.decodeFunctionResult('getL1FeeUpperBound', result)[0])
}

async function receiptCost (provider, confirmed) {
  const hash = confirmed.hash
  const raw = await provider.send('eth_getTransactionReceipt', [hash])
  if (typeof raw?.transactionHash !== 'string' || raw.transactionHash.toLowerCase() !== hash.toLowerCase()) {
    throw new Error(`Receipt does not match transaction ${hash}`)
  }
  const quantityMatches = (field, expected) => typeof raw[field] === 'string' &&
    /^0x[0-9a-f]+$/i.test(raw[field]) && BigInt(raw[field]) === BigInt(expected)
  if (!isTransactionHash(raw.blockHash) || !isTransactionHash(confirmed.blockHash) ||
      raw.blockHash.toLowerCase() !== confirmed.blockHash.toLowerCase() ||
      !quantityMatches('blockNumber', confirmed.blockNumber) || !quantityMatches('status', confirmed.status)) {
    throw new Error(`Fee receipt for ${hash} differs from the confirmed block or status`)
  }
  // This runner requires Base, where a receipt includes its OP Stack L1 fee.
  for (const field of ['effectiveGasPrice', 'gasUsed', 'l1Fee']) {
    if (typeof raw[field] !== 'string' || !/^0x[0-9a-f]+$/i.test(raw[field])) {
      throw new Error(`Receipt for ${hash} has no usable ${field}`)
    }
  }
  const l2 = BigInt(raw.gasUsed) * BigInt(raw.effectiveGasPrice)
  const l1 = BigInt(raw.l1Fee)
  return { l2, l1, total: l2 + l1 }
}

function requireStatusOne (receipt, label) {
  if (!receipt || receipt.status !== 1) throw new Error(`${label} transaction failed (receipt status was not 1)`)
}

function acceptedHash (sent) {
  if (typeof sent?.hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(sent.hash)) throw new Error('RPC did not return a transaction hash')
  return sent.hash
}

class ReceiptTimeout extends Error {
  constructor (hash) {
    super('Receipt deadline reached')
    this.hash = hash
  }
}

async function waitForReceipt (provider, hash, timeout, send, owner, nonce) {
  const deadline = Date.now() + timeout
  let timer
  try {
    const timedOut = new Promise(resolve => { timer = setTimeout(resolve, timeout, null) })
    const receipt = await Promise.race([provider.waitForTransaction(hash, 1, timeout), timedOut])
    if (receipt && Date.now() < deadline) {
      if (!isTransactionHash(receipt.hash) || receipt.hash.toLowerCase() !== hash.toLowerCase() || receipt.logs.some(log => log.removed === true)) {
        throw new Error('Receipt has an unexpected hash or removed log')
      }
      if (getAddress(receipt.from) !== owner) throw new Error('Receipt from is not the owner')
      const tx = await Promise.race([provider.getTransaction(hash), timedOut])
      if (Date.now() < deadline) {
        if (!isTransactionHash(tx?.hash) || tx.hash.toLowerCase() !== hash.toLowerCase() ||
          getAddress(tx.from) !== owner || tx.nonce !== nonce) {
          throw new Error('Transaction does not match the owner and pending nonce of the send')
        }
        return receipt
      }
    }
  } catch (error) {
    if (error.code !== 'TIMEOUT') throw error
    send.noteError(error)
  } finally {
    clearTimeout(timer)
  }
  throw new ReceiptTimeout(hash)
}

async function main () {
  let seed
  let provider
  const locks = []
  const send = trackSend()
  const releaseLock = () => {
    let failure
    while (locks.length) {
      try { send.release(locks.pop()) } catch (error) { failure ??= error }
    }
    if (failure) throw failure
  }
  const onSignal = signal => {
    try { releaseLock() } catch { console.error('safe-rescue failed: lock cleanup failed') }
    process.exit(signal === 'SIGINT' ? 130 : 143)
  }
  const onInterrupt = () => onSignal('SIGINT')
  const onTerminate = () => onSignal('SIGTERM')
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--rpc') rememberUrl(args[i + 1])
  }
  try {
    const options = parseArgs(args)
    const rpcUrl = new URL(options.rpc)
    if (!['http:', 'https:'].includes(rpcUrl.protocol)) throw new Error('--rpc must use HTTP or HTTPS')
    provider = new JsonRpcProvider(options.rpc, undefined, { cacheTimeout: -1 })
    const chainId = (await provider.getNetwork()).chainId
    if (chainId !== CHAIN_ID) throw new Error(`RPC chain id is ${chainId}; expected ${CHAIN_ID}`)

    const seedFile = options.seedFile || process.env.WALLET_SIM_SEED_FILE
    if (!seedFile) throw new UsageError('Required argument missing: --seed-file <path> or WALLET_SIM_SEED_FILE')
    seed = await readSeedFile(seedFile)

    const ownerManager = new WalletManagerEvm(seed, { provider: options.rpc })
    const ownerAccount = await ownerManager.getAccount(0)
    const safeManager = new WalletManagerEvmErc4337(seed, { ...SAFE_CONFIG, provider: options.rpc })
    const safeAccount = await safeManager.getAccount(0)
    const owner = getAddress(await ownerAccount.getAddress())
    const safe = getAddress(await safeAccount.getAddress())
    if (options.send && options.confirm?.toLowerCase() !== safe.toLowerCase()) throw new Error('--send requires --confirm with the exact Safe address')
    if (options.send || options.forkFund !== undefined) {
      process.once('SIGINT', onInterrupt)
      process.once('SIGTERM', onTerminate)
      for (const address of new Set([owner, safe])) {
        locks.push(await acquireAccountLock({ chainId, account: address, script: 'safe-rescue.mjs' }))
      }
    }
    const sendingSigner = getAddress(await ownerAccount.getAddress())
    const safeOwnerAccount = safeAccount._ownerAccount
    if (!safeOwnerAccount) throw new Error('WDK did not expose the ERC-4337 owner account for verification')
    const safeOwner = getAddress(await safeOwnerAccount.getAddress())
    if (owner.toLowerCase() !== sendingSigner.toLowerCase() || owner.toLowerCase() !== safeOwner.toLowerCase()) {
      throw new Error('The WDK owner does not match the address used for transaction signing')
    }
    if (safe.toLowerCase() === owner.toLowerCase()) throw new Error('The predicted Safe address equals its owner')
    if (options.to.toLowerCase() === safe.toLowerCase() || options.to.toLowerCase() === owner.toLowerCase()) {
      throw new Error('--to must differ from both the Safe and its owner')
    }

    const initOverrides = WalletAccountReadOnlyEvmErc4337._getInitCodeOverrides(SAFE_CONFIG)
    const predicted = getAddress(SafeAccountV0_3_0.createAccountAddress([owner], initOverrides))
    const [factory, factoryData] = SafeAccountV0_3_0.createFactoryAddressAndData([owner], initOverrides)
    if (predicted.toLowerCase() !== safe.toLowerCase()) {
      throw new Error(`Safe prediction mismatch: WDK ${safe}; abstractionkit ${predicted}`)
    }

    const code = await provider.getCode(safe)
    let deployed = code !== '0x'
    const token = options.native ? undefined : new Contract(options.token, ERC20_ABI, provider)
    const decimals = options.native ? 18 : Number(await token.decimals())
    const readBalance = address => options.native ? provider.getBalance(address) : token.balanceOf(address)
    if (!options.native && (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)) {
      throw new Error('Token returned invalid decimals')
    }

    if (options.forkFund !== undefined) {
      if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(options.forkFund)) throw new Error('--fork-fund must be a decimal asset amount')
      const amount = parseUnits(options.forkFund, decimals)
      if (amount <= 0n) throw new Error('--fork-fund must be greater than zero')
      if (options.native) {
        await provider.send('anvil_setBalance', [safe, toBeHex(amount)])
      } else {
        const slot = keccak256(coder.encode(['address', 'uint256'], [safe, 9]))
        const storageValue = asBytes32(amount)
        await provider.send('anvil_setStorageAt', [options.token, slot, storageValue])
      }
      const fundedBalance = await readBalance(safe)
      if (fundedBalance !== amount) throw new Error(`Fork funding verification failed: expected ${formatUnits(amount, decimals)}, got ${formatUnits(fundedBalance, decimals)}`)
    }

    const balance = await readBalance(safe)
    const destinationBalanceBefore = await readBalance(options.to)
    if (balance === 0n && options.send) {
      throw new Error(`Safe ${options.native ? 'ETH' : 'token'} balance is zero; refusing to send or deploy`)
    }
    const ownerEthBefore = await provider.getBalance(owner)
    const block = await provider.getBlock('latest')
    if (block?.baseFeePerGas == null) throw new Error('Latest block does not provide baseFeePerGas')
    const priorityFeeWei = options.priorityFeeWei ?? BigInt(await provider.send('eth_maxPriorityFeePerGas', []))
    if (priorityFeeWei <= 0n) throw new Error('RPC returned a non-positive priority fee')
    if (priorityFeeWei > 1_000_000_000n) throw new Error('Priority fee exceeds 1 gwei; specify --priority-fee-gwei')
    const maxFeePerGas = 2n * block.baseFeePerGas + priorityFeeWei

    let deployGas = 0n
    let deployL1Fee = 0n
    if (!deployed) {
      deployGas = await provider.estimateGas({ from: owner, to: factory, data: factoryData, value: 0n })
      deployL1Fee = await l1FeeUpperBound(provider, factoryData)
    }
    const transferData = options.native ? '0x' : erc20Interface.encodeFunctionData('transfer', [options.to, balance])
    const safeTransactionTarget = options.native ? options.to : options.token
    const safeTransactionValue = options.native ? balance : 0n
    // Safe accepts this pre-approved signature without approveHash when the caller is the owner;
    // execTransaction is sent by the owner account.
    const signature = `0x${owner.slice(2).padStart(64, '0')}${'00'.repeat(32)}01`
    const execData = safeInterface.encodeFunctionData('execTransaction', [
      safeTransactionTarget, safeTransactionValue, transferData, 0, 0n, 0n, 0n, ZeroAddress, ZeroAddress, signature
    ])
    let transferGasEstimate
    if (deployed) {
      transferGasEstimate = await provider.estimateGas({ from: owner, to: safe, data: execData, value: 0n })
    } else {
      transferGasEstimate = UNDEPLOYED_TRANSFER_GAS_ESTIMATE
    }
    const transferGas = deployed ? withGasBuffer(transferGasEstimate) : transferGasEstimate
    const transferL1Fee = await l1FeeUpperBound(provider, execData)

    const estimatedDeploymentCost = deployGas * maxFeePerGas + deployL1Fee
    const estimatedTransferCost = transferGas * maxFeePerGas + transferL1Fee
    const estimatedTotalCost = estimatedDeploymentCost + estimatedTransferCost
    process.stdout.write(`chainId: ${chainId}` + '\n')
    process.stdout.write(`Owner: ${owner}` + '\n')
    process.stdout.write(`Safe: ${safe}` + '\n')
    process.stdout.write(`Safe deployed: ${deployed ? 'yes' : 'no'}` + '\n')
    process.stdout.write((options.native ? 'Asset: native ETH' : `Token: ${options.token}`) + '\n')
    process.stdout.write(`Safe ${options.native ? 'ETH' : 'token'} balance: ${formatUnits(balance, decimals)}` + '\n')
    process.stdout.write(`Destination ${options.native ? 'ETH' : 'token'} balance: ${formatUnits(destinationBalanceBefore, decimals)}` + '\n')
    if (balance === 0n) process.stdout.write(`No ${options.native ? 'ETH' : 'token'} balance to recover; --send would stop before any transaction.` + '\n')
    process.stdout.write(`Owner ETH balance: ${formatEther(ownerEthBefore)}` + '\n')
    process.stdout.write(`Estimated deployment gas: ${deployed ? 'not needed (already deployed)' : deployGas}` + '\n')
    process.stdout.write(`Estimated transfer gas: ${deployed ? transferGas : `approximately ${transferGas} (Safe is undeployed; conservative allowance)`}` + '\n')
    process.stdout.write(`Priority fee: ${formatUnits(priorityFeeWei, 9)} gwei` + '\n')
    process.stdout.write(`Max fee per gas: ${formatUnits(maxFeePerGas, 9)} gwei` + '\n')
    process.stdout.write(`Deployment L1 fee upper bound: ${formatEther(deployL1Fee)} ETH` + '\n')
    process.stdout.write(`Transfer L1 fee upper bound: ${formatEther(transferL1Fee)} ETH` + '\n')
    process.stdout.write(`Estimated deployment cost: ${formatEther(estimatedDeploymentCost)} ETH` + '\n')
    process.stdout.write(`Estimated transfer cost: ${formatEther(estimatedTransferCost)} ETH` + '\n')
    process.stdout.write(`Estimated total cost: ${formatEther(estimatedTotalCost)} ETH` + '\n')

    if (!options.send) {
      process.stdout.write('Dry run only; no transaction was sent.' + '\n')
      return
    }
    if (options.confirm?.toLowerCase() !== safe.toLowerCase()) {
      throw new Error('--send requires --confirm with the exact Safe address')
    }
    const preflightLimit = 2n * estimatedTotalCost
    if (ownerEthBefore < preflightLimit) {
      throw new Error(`Owner ETH balance ${formatEther(ownerEthBefore)} is below the buffered preflight estimate ${formatEther(preflightLimit)}`)
    }

    let deploymentHash
    let deploymentCost = { l2: 0n, l1: 0n, total: 0n }
    if (!deployed) {
      const deploymentNonce = await provider.getTransactionCount(owner, 'pending')
      send.begin()
      const sent = await ownerAccount.sendTransaction({
        to: factory,
        data: factoryData,
        value: 0n,
        nonce: deploymentNonce,
        type: 2,
        maxFeePerGas,
        maxPriorityFeePerGas: priorityFeeWei
      })
      deploymentHash = acceptedHash(sent)
      send.noteHash(deploymentHash)
      process.stdout.write(`Deployment transaction: ${deploymentHash}` + '\n')
      const deploymentReceipt = await waitForReceipt(provider, deploymentHash, options.receiptTimeoutMs, send, owner, deploymentNonce)
      deploymentCost = await receiptCost(provider, deploymentReceipt)
      send.finish(deploymentReceipt.status)
      requireStatusOne(deploymentReceipt, 'Safe deployment')
      let deployedCode = '0x'
      for (let attempt = 0; attempt < 10; attempt++) {
        deployedCode = await provider.getCode(safe)
        if (deployedCode !== '0x') break
        if (attempt < 9) await new Promise(resolve => setTimeout(resolve, 1_000))
      }
      if (deployedCode === '0x') throw new Error('Safe deployment receipt succeeded, but the Safe still has no code')
      deployed = true
    }

    const sendBalance = await readBalance(safe)
    if (sendBalance === 0n) throw new Error(`Safe ${options.native ? 'ETH' : 'token'} balance is zero; nothing to send`)
    const sendTransferData = options.native ? '0x' : erc20Interface.encodeFunctionData('transfer', [options.to, sendBalance])
    const sendTarget = options.native ? options.to : options.token
    const sendValue = options.native ? sendBalance : 0n
    const sendExecData = safeInterface.encodeFunctionData('execTransaction', [
      sendTarget, sendValue, sendTransferData, 0, 0n, 0n, 0n, ZeroAddress, ZeroAddress, signature
    ])
    const exactTransferGasEstimate = await provider.estimateGas({ from: owner, to: safe, data: sendExecData, value: 0n })
    const transferGasLimit = withGasBuffer(exactTransferGasEstimate)
    const currentOwnerBalance = await provider.getBalance(owner)
    const transferEstimatedCost = transferGasLimit * maxFeePerGas + transferL1Fee
    const transferPreflightLimit = 2n * transferEstimatedCost
    if (currentOwnerBalance < transferPreflightLimit) {
      throw new Error(`Insufficient owner ETH after Safe deployment for transfer; no transfer was sent and the Safe asset balance remains unchanged. Available ${formatEther(currentOwnerBalance)}, required ${formatEther(transferPreflightLimit)}`)
    }
    process.stdout.write(`Pre-transfer gas estimate: ${exactTransferGasEstimate}; gas limit with 20% buffer: ${transferGasLimit}` + '\n')
    process.stdout.write(`Pre-transfer L1 fee upper bound: ${formatEther(transferL1Fee)} ETH` + '\n')
    process.stdout.write(`Pre-transfer estimated cost: ${formatEther(transferEstimatedCost)} ETH` + '\n')
    const transferNonce = await provider.getTransactionCount(owner, 'pending')
    send.begin()
    const transferSent = await ownerAccount.sendTransaction({
      to: safe,
      data: sendExecData,
      value: 0n,
      gasLimit: transferGasLimit,
      nonce: transferNonce,
      type: 2,
      maxFeePerGas,
      maxPriorityFeePerGas: priorityFeeWei
    })
    const transferHash = acceptedHash(transferSent)
    send.noteHash(transferHash)
    process.stdout.write(`Transfer transaction: ${transferHash}` + '\n')
    const transferReceipt = await waitForReceipt(provider, transferHash, options.receiptTimeoutMs, send, owner, transferNonce)
    const transferCost = await receiptCost(provider, transferReceipt)
    send.finish(transferReceipt.status)
    requireStatusOne(transferReceipt, 'Safe asset transfer')

    const safeBalanceAfter = await readBalance(safe)
    const destinationBalanceAfter = await readBalance(options.to)
    const expectedDestinationBalance = destinationBalanceBefore + sendBalance
    if (safeBalanceAfter !== 0n) throw new Error(`Post-transfer Safe ${options.native ? 'ETH' : 'token'} balance is ${formatUnits(safeBalanceAfter, decimals)}; expected 0`)
    if (destinationBalanceAfter !== expectedDestinationBalance) {
      throw new Error(`Post-transfer destination ${options.native ? 'ETH' : 'token'} balance is ${formatUnits(destinationBalanceAfter, decimals)}; expected ${formatUnits(expectedDestinationBalance, decimals)}`)
    }

    const ownerEthAfter = await provider.getBalance(owner)
    const actualGasCost = deploymentCost.total + transferCost.total
    const ownerEthSpent = ownerEthBefore - ownerEthAfter
    const maximumExpectedCost = estimatedTotalCost + actualGasCost
    if (ownerEthSpent < actualGasCost || ownerEthSpent > maximumExpectedCost) {
      throw new Error(`Owner ETH spent ${formatEther(ownerEthSpent)}; expected between receipt cost ${formatEther(actualGasCost)} and ${formatEther(maximumExpectedCost)}`)
    }
    if (!deploymentHash) process.stdout.write('Deployment transaction: already deployed' + '\n')
    process.stdout.write(`Safe ${options.native ? 'ETH' : 'token'} balance after: ${formatUnits(safeBalanceAfter, decimals)} (expected 0)` + '\n')
    process.stdout.write(`Destination ${options.native ? 'ETH' : 'token'} balance after: ${formatUnits(destinationBalanceAfter, decimals)} (expected ${formatUnits(expectedDestinationBalance, decimals)})` + '\n')
    process.stdout.write(`L2 gas cost: ${formatEther(deploymentCost.l2 + transferCost.l2)} ETH` + '\n')
    process.stdout.write(`L1 data fee: ${formatEther(deploymentCost.l1 + transferCost.l1)} ETH` + '\n')
    process.stdout.write(`Total receipt cost: ${formatEther(actualGasCost)} ETH` + '\n')
    process.stdout.write(`Unreported difference: ${formatEther(ownerEthSpent - actualGasCost)} ETH` + '\n')
    process.stdout.write(`Owner ETH spent: ${formatEther(ownerEthSpent)} ETH` + '\n')
  } catch (error) {
    send.noteError(error)
    const notRun = error instanceof NotRunError || error instanceof AccountLockError
    const unresolved = error instanceof ReceiptTimeout
    if (unresolved) console.error(`safe-rescue failed: receipt deadline reached for unresolved transaction ${error.hash}`)
    else console.error((notRun ? '' : 'safe-rescue failed: ') + maskSensitiveText(error?.message ?? error, seed))
    process.exitCode = error instanceof UsageError ? 2 : notRun ? 3 : unresolved ? 4 : 1
  } finally {
    provider?.destroy()
    try { releaseLock() } catch { console.error('safe-rescue failed: lock cleanup failed'); process.exitCode ||= 1 }
    process.removeListener('SIGINT', onInterrupt)
    process.removeListener('SIGTERM', onTerminate)
  }
}

await main()
