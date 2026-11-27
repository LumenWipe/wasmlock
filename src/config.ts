import { isRecord } from "./json.ts";
import type { Network } from "./network.ts";

/** A bad option, environment variable or endpoint. Reported as a usage error (exit 4). */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Keyless public endpoints. No credentials are built in. */
export const DEFAULT_ENDPOINTS: Readonly<Record<Network, string>> = {
  mainnet: "https://mainnet.sorobanrpc.com",
  testnet: "https://soroban-testnet.stellar.org",
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Accepts https, and http only for a loopback host. Credentials in the URL are refused. */
export function validateEndpoint(text: string, source: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ConfigError(`${source} is not a valid URL`);
  }
  const secure = url.protocol === "https:";
  if (!secure && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new ConfigError(`${source} must be an https URL (http is accepted only for localhost)`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new ConfigError(`${source} must not carry credentials in the URL; use WASMLOCK_RPC_HEADERS`);
  }
  return url.toString();
}

/**
 * The endpoint: the `--rpc` flag, then `WASMLOCK_RPC_URL`, then the public default for the
 * network. It is never read from the lockfile.
 */
export function resolveEndpoint(
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  network: Network,
): string {
  if (flag !== undefined) return validateEndpoint(flag, "--rpc");
  const fromEnv = env["WASMLOCK_RPC_URL"];
  if (fromEnv !== undefined && fromEnv !== "") return validateEndpoint(fromEnv, "WASMLOCK_RPC_URL");
  return DEFAULT_ENDPOINTS[network];
}

const HEADER_NAME = /^[A-Za-z0-9-]+$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "content-type", "accept", "transfer-encoding", "connection"]);

/** `WASMLOCK_RPC_HEADERS`: a JSON object of header names to string values. Values are never echoed. */
export function parseHeaders(text: string | undefined): Record<string, string> {
  if (text === undefined || text === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConfigError("WASMLOCK_RPC_HEADERS is not valid JSON");
  }
  if (!isRecord(parsed)) throw new ConfigError("WASMLOCK_RPC_HEADERS must be a JSON object");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (!HEADER_NAME.test(name)) throw new ConfigError(`WASMLOCK_RPC_HEADERS: "${name}" is not a valid header name`);
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new ConfigError(`WASMLOCK_RPC_HEADERS: "${name}" is set by the tool and cannot be overridden`);
    }
    if (typeof value !== "string" || /[\r\n]/.test(value)) {
      throw new ConfigError(`WASMLOCK_RPC_HEADERS: the value of "${name}" must be a single-line string`);
    }
    headers[name] = value;
  }
  return headers;
}

export const MAX_TIMEOUT_MS = 120_000;

export function parseTimeout(text: string | undefined, fallback: number): number {
  if (text === undefined) return fallback;
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new ConfigError(`--timeout must be a whole number of milliseconds from 1 to ${String(MAX_TIMEOUT_MS)}`);
  }
  return value;
}
