import { createHash } from "node:crypto";

export type Network = "mainnet" | "testnet";

export const NETWORK_PASSPHRASES: Readonly<Record<Network, string>> = {
  mainnet: "Public Global Stellar Network ; September 2015",
  testnet: "Test SDF Network ; September 2015",
};

/** The network id: sha256 of the passphrase, as lowercase hex. */
export function networkIdOf(passphrase: string): string {
  return createHash("sha256").update(passphrase, "utf8").digest("hex");
}

export function isNetwork(value: unknown): value is Network {
  return value === "mainnet" || value === "testnet";
}
