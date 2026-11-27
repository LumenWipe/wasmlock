import { createHash } from "node:crypto";
import { Account, Address, Keypair, Networks, Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk/base";
import { accountKey } from "../../src/upgrade.ts";
import type { RawEvent, RawLedgerEntry, RawTransaction } from "../../src/rpc.ts";
import { eventId } from "./fake.ts";

/** Builders for synthetic upgrade events, transactions and account entries. Everything built here is synthetic. */

/** A keypair derived from a label, so synthetic accounts are stable. */
export function keypairOf(label: string): Keypair {
  return Keypair.fromRawEd25519Seed(createHash("sha256").update(`wasmlock synthetic account ${label}`).digest());
}

const upgradeScVal = (hash: string): string =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Wasm"), xdr.ScVal.scvBytes(Buffer.from(hash, "hex"))]).toXdr("base64");

export interface EventOptions {
  readonly contractId: string;
  readonly ledger: number;
  readonly from: string;
  readonly to: string;
  readonly txHash: string;
  readonly transactionIndex?: number;
  readonly eventIndex?: number;
  readonly operationIndex?: number;
}

/** An `executable_update` event in the shape recorded from mainnet. */
export function upgradeEventOf(options: EventOptions): RawEvent {
  return {
    type: "system",
    ledger: options.ledger,
    ledgerClosedAt: "2026-11-25T11:09:58Z",
    contractId: options.contractId,
    id: eventId(options.ledger, options.transactionIndex ?? 0, options.eventIndex ?? 0),
    operationIndex: options.operationIndex ?? 0,
    txHash: options.txHash,
    topic: [xdr.ScVal.scvSymbol("executable_update").toXdr("base64"), upgradeScVal(options.from), upgradeScVal(options.to)],
    value: xdr.ScVal.scvVec([]).toXdr("base64"),
  };
}

export type AuthSpec =
  | { readonly kind: "source" }
  | { readonly kind: "address"; readonly address: string };

function authEntry(spec: AuthSpec, contractId: string, functionName: string): xdr.SorobanAuthorizationEntry {
  const credentials =
    spec.kind === "source"
      ? xdr.SorobanCredentials.sorobanCredentialsSourceAccount()
      : xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: new Address(spec.address).toScAddress(),
            nonce: 1n,
            signatureExpirationLedger: 5,
            signature: xdr.ScVal.scvVoid(),
          }),
        );
  return new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName, args: [] }),
      ),
      subInvocations: [],
    }),
  });
}

export interface TxOptions {
  readonly source: Keypair;
  /** The contract the transaction invokes at the top level. */
  readonly contractId: string;
  readonly functionName: string;
  readonly auth?: readonly AuthSpec[];
  /** How many envelope signatures to attach (all made by `source`, which is enough for a test). */
  readonly signatures?: number;
  readonly passphrase?: string;
}

export interface BuiltTx {
  readonly envelopeXdr: string;
  readonly hash: string;
}

export function buildTx(options: TxOptions): BuiltTx {
  const passphrase = options.passphrase ?? Networks.PUBLIC;
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({ contractAddress: new Address(options.contractId).toScAddress(), functionName: options.functionName, args: [] }),
  );
  const auth = (options.auth ?? [{ kind: "source" as const }]).map((spec) => authEntry(spec, options.contractId, options.functionName));
  const tx = new TransactionBuilder(new Account(options.source.publicKey(), "1"), { fee: "100", networkPassphrase: passphrase })
    .addOperation(Operation.invokeHostFunction({ func, auth }))
    .setTimeout(0)
    .build();
  for (let index = 0; index < (options.signatures ?? 1); index++) tx.sign(options.source);
  return { envelopeXdr: tx.toEnvelope().toXdr("base64"), hash: Buffer.from(tx.hash()).toString("hex") };
}

export function successOf(tx: BuiltTx, ledger: number): RawTransaction {
  return { status: "SUCCESS", txHash: tx.hash, ledger, createdAt: 1_795_604_998, envelopeXdr: tx.envelopeXdr };
}

/** An account ledger entry with the given thresholds ([master, low, medium, high]) and signers. */
export function accountEntryOf(
  account: Keypair | string,
  thresholds: readonly [number, number, number, number],
  signers: readonly { readonly key: Keypair; readonly weight: number }[],
  lastModified: number,
): RawLedgerEntry {
  const address = typeof account === "string" ? account : account.publicKey();
  const data = xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(address)),
      balance: 100n,
      seqNum: 1n,
      numSubEntries: signers.length,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: Buffer.from(thresholds),
      signers: signers.map((signer) => new xdr.Signer({ key: xdr.SignerKey.signerKeyTypeEd25519(StrKey.decodeEd25519PublicKey(signer.key.publicKey())), weight: signer.weight })),
      ext: xdr.AccountEntryExt.v0(),
    }),
  );
  return { key: accountKey(address), xdr: data.toXdr("base64"), lastModifiedLedgerSeq: lastModified };
}
