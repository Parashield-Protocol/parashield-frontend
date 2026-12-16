'use client';

import {
  Contract,
  Operation,
  TransactionBuilder,
  BASE_FEE,
  rpc as StellarRpc,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import type { Transaction, FeeBumpTransaction } from '@stellar/stellar-sdk';
import { SOROBAN_RPC_URL, POLICY_CONTRACT_ID, CLAIMS_CONTRACT_ID, NETWORK_PASSPHRASE } from './constants';
import { signTransaction } from './stellar';
import { ContractError, StateArchivedError } from './errors';
import { invalidatePolicyCache } from './policyCache';

// Cached singleton — avoids allocating a new HTTP connection pool on every
// contract call (issue #129). The URL it was built for is kept alongside it,
// so a different URL (a network switch, or a test pointing elsewhere) builds
// a fresh server instead of silently reusing the old endpoint (#903).
let _rpc: StellarRpc.Server | null = null;
let _rpcUrl = '';

export function getRpc(url: string = SOROBAN_RPC_URL): StellarRpc.Server {
  if (!_rpc || _rpcUrl !== url) {
    _rpc = new StellarRpc.Server(url);
    _rpcUrl = url;
  }
  return _rpc;
}

const RESTORE_TX_TIMEOUT_SECONDS = 60;

const STATE_ARCHIVED_MESSAGE =
  'Some contract data has expired on-chain and must be restored before this transaction can go through. Approve the restore request and try again.';

type RestorePreamble = StellarRpc.Api.SimulateTransactionRestoreResponse['restorePreamble'];

/**
 * Builds the RestoreFootprint transaction the simulation asked for. Fee is
 * BASE_FEE plus the preamble's minimum resource fee, per the Soroban docs.
 *
 * The account is re-fetched rather than reusing the caller's: building the
 * original transaction already consumed that object's sequence number, and the
 * restore goes out *first*, so it needs the account's next sequence number.
 */
async function buildRestoreFootprintTx(
  sourceAddress: string,
  preamble: RestorePreamble,
): Promise<Transaction> {
  const account = await getRpc().getAccount(sourceAddress);
  const fee     = (Number(BASE_FEE) + Number(preamble.minResourceFee)).toString();

  return new TransactionBuilder(account, { fee, networkPassphrase: NETWORK_PASSPHRASE })
    .setSorobanData(preamble.transactionData.build())
    .addOperation(Operation.restoreFootprint({}))
    .setTimeout(RESTORE_TX_TIMEOUT_SECONDS)
    .build();
}

/**
 * Simulate, then assemble — the single place that decides whether a simulation
 * result is usable.
 *
 * Assembling straight off a simulation ignores `restorePreamble`, which Soroban
 * returns when the call touches archived persistent state. The resulting
 * transaction fails at submission with an opaque "entry archived" error and no
 * recovery path (issue #230), so that case is surfaced as a StateArchivedError
 * carrying a ready-to-sign restore transaction instead.
 */
export async function simulateAndAssemble(
  tx: Transaction,
  simFailureMessage: string,
): Promise<Transaction> {
  // A transport failure (offline, timeout, unreachable RPC) would otherwise
  // surface as raw RPC/HTTP error text (#922).
  let simResult: StellarRpc.Api.SimulateTransactionResponse;
  try {
    simResult = await getRpc().simulateTransaction(tx);
  } catch (err) {
    throw new ContractError(
      'Unable to reach the Stellar network. Please check your connection and try again.',
      undefined,
      err,
    );
  }

  if (StellarRpc.Api.isSimulationError(simResult)) {
    throw new ContractError(simFailureMessage, undefined, simResult.error);
  }
  if (StellarRpc.Api.isSimulationRestore(simResult)) {
    const { restorePreamble } = simResult;
    const restoreTx = await buildRestoreFootprintTx(tx.source, restorePreamble);
    throw new StateArchivedError(
      STATE_ARCHIVED_MESSAGE,
      restoreTx.toXDR(),
      restorePreamble.minResourceFee,
    );
  }

  return StellarRpc.assembleTransaction(tx, simResult).build();
}

/**
 * Signs and submits the restore transaction carried by a StateArchivedError.
 * Resolves once the restore is confirmed, at which point the original call can
 * be retried.
 */
export async function restoreArchivedState(err: StateArchivedError): Promise<string> {
  const signedXdr = await signTransaction(err.restoreXdr);
  try {
    return await submitSignedTransaction(signedXdr);
  } catch (submitErr) {
    // The restore was built at simulation time with the account's next
    // sequence number. If another transaction landed in between (e.g. from a
    // second tab), that number is gone and the network answers txBadSeq
    // (#936). Rebuild once against a freshly fetched account and resubmit;
    // any other failure — or a second txBadSeq — surfaces as-is.
    if (!isBadSequenceError(submitErr)) throw submitErr;
    const rebuilt = await rebuildRestoreWithFreshSequence(err.restoreXdr);
    const resigned = await signTransaction(rebuilt.toXDR());
    return submitSignedTransaction(resigned);
  }
}

/**
 * True when a submission was rejected with `txBadSeq`. `sendTransaction`
 * surfaces the parsed `TransactionResult` as `errorResult`, which
 * submitSignedTransaction carries in ContractError.details.
 */
export function isBadSequenceError(err: unknown): boolean {
  if (!(err instanceof ContractError)) return false;
  const details = err.details as
    | { result?: () => { switch?: () => { name?: string } } }
    | undefined;
  try {
    return details?.result?.().switch?.().name === 'txBadSeq';
  } catch {
    return false;
  }
}

/** Same restore operation and resource footprint, with the account's current sequence number. */
async function rebuildRestoreWithFreshSequence(restoreXdr: string): Promise<Transaction> {
  const previous = TransactionBuilder.fromXDR(restoreXdr, NETWORK_PASSPHRASE) as Transaction;
  const sorobanData = previous.toEnvelope().v1().tx().ext().sorobanData();
  const account = await getRpc().getAccount(previous.source);
  // build() adds sorobanData's resource fee on top of the fee passed in, so
  // pass the previous inclusion fee only — the rebuilt total then matches.
  // Clamp: an unexpected envelope where resourceFee > fee would otherwise feed
  // a negative fee into TransactionBuilder and throw.
  const rawInclusionFee = BigInt(previous.fee) - BigInt(sorobanData.resourceFee().toString());
  const inclusionFee = rawInclusionFee < 0n ? BigInt(BASE_FEE) : rawInclusionFee;

  return new TransactionBuilder(account, { fee: inclusionFee.toString(), networkPassphrase: NETWORK_PASSPHRASE })
    .setSorobanData(sorobanData)
    .addOperation(Operation.restoreFootprint({}))
    .setTimeout(RESTORE_TX_TIMEOUT_SECONDS)
    .build();
}

export interface StateRestoreOptions {
  /** How many restore-and-retry rounds to attempt before giving up. */
  maxRestores?: number;
  /** Restore implementation; injectable for tests. */
  restore?: (err: StateArchivedError) => Promise<unknown>;
}

/**
 * Runs a contract interaction; if its simulation reported archived state, restores
 * the footprint and retries (issue #230). The restore costs the user one
 * extra signature, which is the only way back from an archived entry.
 *
 * Retries are bounded by `maxRestores` (default 1, issue #536): if the state is
 * archived again after the restore, we stop and surface a ContractError rather
 * than leaking a second StateArchivedError or looping on signature prompts.
 *
 * Retrying is safe: a StateArchivedError is always thrown at simulation time, so
 * nothing has been signed or submitted when it surfaces.
 */
export async function withStateRestore<T>(
  run: () => Promise<T>,
  { maxRestores = 1, restore = restoreArchivedState }: StateRestoreOptions = {},
): Promise<T> {
  let restores = 0;
  for (;;) {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof StateArchivedError)) throw err;
      if (restores >= maxRestores) {
        throw new ContractError(
          'Contract data was archived again after being restored. Please try again in a moment.',
          undefined,
          err,
        );
      }
      restores += 1;
      await restore(err);
    }
  }
}

export async function simulateContractCall(
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  callerAddress: string,
): Promise<xdr.ScVal | null> {
  const rpc     = getRpc();
  const account = await rpc.getAccount(callerAddress);
  const contract = new Contract(contractId);

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  let result: Awaited<ReturnType<typeof rpc.simulateTransaction>>;
  try {
    result = await rpc.simulateTransaction(tx);
  } catch (err) {
    throw new ContractError(
      'Network error — unable to reach the RPC node. Please check your connection and try again.',
      undefined,
      err,
    );
  }
  if (StellarRpc.Api.isSimulationError(result)) {
    throw new ContractError('Simulation failed. The transaction could not be processed.', undefined, result.error);
  }
  if (!result.result?.retval) return null;
  return result.result.retval;
}

export async function buildBuyPolicyTx(
  walletAddress: string,
  productId: string,
  coverageStroops: bigint,
  oracleKey: string,
  durationDays: number,
): Promise<string> {
  const rpc      = getRpc();
  const account  = await rpc.getAccount(walletAddress);
  const contract = new Contract(POLICY_CONTRACT_ID);

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      contract.call(
        'buy_policy',
        nativeToScVal(walletAddress,    { type: 'address' }),
        nativeToScVal(productId,        { type: 'string'  }),
        nativeToScVal(coverageStroops,  { type: 'i128'    }),
        // Oracle keys contain ':', ',' and '-' (see src/lib/oracle.ts), none of
        // which are legal in a Soroban ScSymbol ([A-Za-z0-9_] only). Encoding as
        // a symbol made every keyed product fail at simulation (issue #194).
        nativeToScVal(oracleKey,        { type: 'string'  }),
        nativeToScVal(BigInt(durationDays) * 86_400n, { type: 'u64' }),
      ),
    )
    .setTimeout(60)
    .build();

  const assembled = await simulateAndAssemble(tx, 'Unable to prepare this policy purchase. Please try again.');
  return assembled.toXDR();
}

const TX_POLL_INTERVAL_MS = 3_000;
/** One confirmation budget shared by every submit path (#904). */
export const TX_CONFIRM_TIMEOUT_MS = 30_000;

const SUBMIT_RETRY_DELAY_MS = 1_500;
const SUBMIT_MAX_RETRIES    = 3;

/**
 * Submits a signed transaction and returns the hash to pass to
 * confirmTransaction (#988). Handles all four statuses sendTransaction
 * can return:
 *  - PENDING   → normal path, hash is ready for polling
 *  - DUPLICATE → already in-flight; proceed with the same hash
 *  - ERROR     → network rejected; throw ContractError
 *  - TRY_AGAIN_LATER → queue full; back off and retry up to SUBMIT_MAX_RETRIES
 */
async function submitWithRetry(
  signedTx: Transaction | FeeBumpTransaction,
  errorMessage: string,
  retriesLeft = SUBMIT_MAX_RETRIES,
): Promise<string> {
  const submitResult = await getRpc().sendTransaction(signedTx);

  switch (submitResult.status) {
    case 'PENDING':
    case 'DUPLICATE':
      return submitResult.hash;
    case 'ERROR':
      throw new ContractError(errorMessage, submitResult.hash, submitResult.errorResult);
    case 'TRY_AGAIN_LATER':
      if (retriesLeft <= 0) {
        throw new ContractError(
          'The network is busy. Please try again in a moment.',
          submitResult.hash,
        );
      }
      await new Promise<void>((r) => setTimeout(r, SUBMIT_RETRY_DELAY_MS));
      return submitWithRetry(signedTx, errorMessage, retriesLeft - 1);
    default:
      throw new ContractError(
        `Unexpected submission status: ${(submitResult as { status: string }).status}`,
        submitResult.hash,
      );
  }
}

/**
 * Polls `getTransaction` until the transaction succeeds, fails, or
 * `timeoutMs` passes. The single confirmation routine for every submit path
 * (#904): same polling interval, same timeout, same error messages.
 */
export async function confirmTransaction(
  hash: string,
  timeoutMs: number = TX_CONFIRM_TIMEOUT_MS,
): Promise<string> {
  const rpc = getRpc();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await rpc.getTransaction(hash);
    if (status.status === StellarRpc.Api.GetTransactionStatus.SUCCESS) return hash;
    if (status.status === StellarRpc.Api.GetTransactionStatus.FAILED) {
      throw new ContractError('Transaction failed on-chain.', hash, status.resultXdr ?? status);
    }
    if (Date.now() + TX_POLL_INTERVAL_MS > deadline) break;
    await new Promise<void>((r) => setTimeout(r, TX_POLL_INTERVAL_MS));
  }
  throw new ContractError(`Transaction not confirmed after ${timeoutMs / 1_000}s — hash: ${hash}`, hash);
}

/**
 * Stages a signed contract call moves through, reported to callers so the UI
 * can say what is happening instead of showing a bare spinner.
 */
export type TxStage = 'preparing' | 'signing' | 'submitting' | 'confirming';
export type TxProgressHandler = (stage: TxStage) => void;

export interface BuyPolicyResult {
  txHash:    string;
  /** The signed envelope, so callers can hand it to the backend (issue #195). */
  signedXdr: string;
}

// invokeBuyPolicy reuses buildBuyPolicyTx so the buy_policy argument list
// lives in exactly one place — any future contract signature change only
// needs to be updated in buildBuyPolicyTx (issue #128).
export async function invokeBuyPolicy(
  walletAddress: string,
  productId: string,
  coverageStroops: bigint,
  oracleKey: string,
  durationDays: number,
  onProgress?: TxProgressHandler,
): Promise<BuyPolicyResult> {
  return withStateRestore(async () => {
    onProgress?.('preparing');
    const assembledXdr = await buildBuyPolicyTx(walletAddress, productId, coverageStroops, oracleKey, durationDays);
    onProgress?.('signing');
    const signedXdr    = await signTransaction(assembledXdr);
    const signedTx     = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
    onProgress?.('submitting');
    const hash = await submitWithRetry(signedTx, 'Transaction rejected by the network.');
    onProgress?.('confirming');
    const txHash = await confirmTransaction(hash);
    invalidatePolicyCache(); // #730 — the new policy must not be masked by cached reads
    return { txHash, signedXdr };
  });
}

export function invokeSubmitClaim(
  walletAddress: string,
  policyId: string,
  onProgress?: TxProgressHandler,
): Promise<string> {
  return withStateRestore(async () => {
    const txHash = await submitClaimOnce(walletAddress, policyId, onProgress);
    invalidatePolicyCache(policyId); // #730 — the claim changes the policy's state
    return txHash;
  });
}

async function submitClaimOnce(
  walletAddress: string,
  policyId: string,
  onProgress?: TxProgressHandler,
): Promise<string> {
  onProgress?.('preparing');
  const rpc      = getRpc();
  const account  = await rpc.getAccount(walletAddress);
  const contract = new Contract(CLAIMS_CONTRACT_ID);

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      contract.call(
        'submit_claim',
        nativeToScVal(walletAddress, { type: 'address' }),
        nativeToScVal(policyId,      { type: 'string'  }),
      ),
    )
    .setTimeout(60)
    .build();

  const assembled    = await simulateAndAssemble(tx, 'Unable to prepare claim submission. Please try again.');
  onProgress?.('signing');
  const signedXdr    = await signTransaction(assembled.toXDR());
  const signedTx     = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  onProgress?.('submitting');
  const hash = await submitWithRetry(signedTx, 'Claim transaction rejected by the network.');
  onProgress?.('confirming');
  return confirmTransaction(hash);
}

/**
 * Builds and simulates a pool deposit, restoring archived contract state and
 * rebuilding if the simulation reports it (#928). Wrapping here, like
 * invokeBuyPolicy/invokeSubmitClaim, means no caller can forget the restore:
 * StateArchivedError is only ever raised during simulation, so nothing has
 * been signed when the retry happens.
 */
export function buildDepositTx(poolId: string, amount: bigint, wallet: string): Promise<string> {
  return withStateRestore(() => buildDepositTxOnce(poolId, amount, wallet));
}

async function buildDepositTxOnce(
  poolId: string,
  amount: bigint,
  wallet: string,
): Promise<string> {
  const rpc      = getRpc();
  const account  = await rpc.getAccount(wallet);
  const contract = new Contract(poolId);

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      contract.call(
        'deposit',
        nativeToScVal(amount, { type: 'i128' }),
        nativeToScVal(wallet, { type: 'address' }),
      ),
    )
    .setTimeout(60)
    .build();

  const assembled = await simulateAndAssemble(tx, 'Unable to prepare this deposit. Please try again.');
  return assembled.toXDR();
}

/** Builds and simulates a pool withdrawal, with the same built-in state restore as buildDepositTx (#928). */
export function buildWithdrawTx(poolId: string, shares: bigint, wallet: string): Promise<string> {
  return withStateRestore(() => buildWithdrawTxOnce(poolId, shares, wallet));
}

async function buildWithdrawTxOnce(
  poolId: string,
  shares: bigint,
  wallet: string,
): Promise<string> {
  const rpc      = getRpc();
  const account  = await rpc.getAccount(wallet);
  const contract = new Contract(poolId);

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      contract.call(
        'withdraw',
        nativeToScVal(shares, { type: 'i128' }),
        nativeToScVal(wallet, { type: 'address' }),
      ),
    )
    .setTimeout(60)
    .build();

  const assembled = await simulateAndAssemble(tx, 'Unable to prepare this withdrawal. Please try again.');
  return assembled.toXDR();
}

export async function submitSignedTransaction(
  signedXdr: string,
  confirmTimeoutMs: number = TX_CONFIRM_TIMEOUT_MS,
): Promise<string> {
  const rpc          = getRpc();
  const signedTx     = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  const hash = await submitWithRetry(signedTx, 'Transaction rejected by the network.');
  return confirmTransaction(hash, confirmTimeoutMs);
}
