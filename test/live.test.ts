import { describe, expect, test } from "bun:test";
import { checkLockfile } from "../src/check.ts";
import { DEFAULT_ENDPOINTS } from "../src/config.ts";
import { createRpcTransport } from "../src/rpc.ts";
import { AGGREGATOR_HASH, AQUARIUS_ROUTER, lockfileOf, pin, ROUTER_HASH, SOROSWAP_AGGREGATOR } from "./support/fixtures.ts";

/**
 * Opt-in: talks to the real public mainnet RPC. Run with WASMLOCK_LIVE=1. A failure here can mean
 * the contract was upgraded since the pins below were written, which is the tool doing its job.
 */
describe.skipIf(process.env["WASMLOCK_LIVE"] !== "1")("live mainnet", () => {
  test("the Aquarius router and the Soroswap aggregator still run their pinned code", async () => {
    const transport = createRpcTransport({ url: process.env["WASMLOCK_RPC_URL"] ?? DEFAULT_ENDPOINTS.mainnet });
    const report = await checkLockfile(
      lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH), pin(SOROSWAP_AGGREGATOR, AGGREGATOR_HASH)]),
      transport,
    );
    expect(report.contracts.map((c) => [c.id, c.status])).toEqual([
      [AQUARIUS_ROUTER, "clean"],
      [SOROSWAP_AGGREGATOR, "clean"],
    ]);
    expect(report.exitCode).toBe(0);
  }, 30_000);
});
