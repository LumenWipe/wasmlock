import { describe, expect, test } from "bun:test";
import { createRpcTransport, MAX_EVENTS_PER_CALL, type FetchLike } from "../src/rpc.ts";
import { failure } from "./support/failure.ts";

/** getHealth, getEvents and getTransaction of the transport: what it sends, what it accepts, how it fails. */

function transportWith(answer: unknown, status = 200): { transport: ReturnType<typeof createRpcTransport>; sent: unknown[] } {
  const sent: unknown[] = [];
  const fetchImpl: FetchLike = (_url, init) => {
    const body = JSON.parse(init.body as string) as { id: number };
    sent.push(body);
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: answer }), { status }));
  };
  return { transport: createRpcTransport({ url: "https://rpc.example", fetch: fetchImpl, sleep: () => Promise.resolve() }), sent };
}

const event = {
  type: "system",
  ledger: 7,
  ledgerClosedAt: "2026-11-25T11:09:58Z",
  contractId: "C",
  id: "0000000000000000001-0000000000",
  operationIndex: 0,
  transactionIndex: 3,
  txHash: "ab".repeat(32),
  topic: ["t"],
  value: "v",
};

describe("getHealth", () => {
  test("returns the retained ledger range", async () => {
    const { transport, sent } = transportWith({ status: "healthy", latestLedger: 90, oldestLedger: 10, ledgerRetentionWindow: 80 });
    expect(await transport.getHealth()).toEqual({ latestLedger: 90, oldestLedger: 10 });
    expect(sent[0]).toMatchObject({ method: "getHealth" });
  });

  test("an answer without the range is malformed", async () => {
    const { transport } = transportWith({ status: "healthy", latestLedger: 90 });
    expect(await failure(transport.getHealth())).toMatchObject({ kind: "malformed" });
  });
});

describe("getEvents", () => {
  const query = { contractId: "CABC", topics: ["T", "*", "*"], limit: 200 } as const;

  test("a first call names the contract, the topics and the start ledger, and asks for system events", async () => {
    const { transport, sent } = transportWith({ events: [event], cursor: "c1", latestLedger: 90 });
    const page = await transport.getEvents({ ...query, start: { startLedger: 10 } });
    const { transactionIndex, ...kept } = event;
    expect(transactionIndex).toBe(3);
    expect(page).toEqual({ events: [kept], cursor: "c1", latestLedger: 90 });
    expect(sent[0]).toMatchObject({
      method: "getEvents",
      params: { startLedger: 10, filters: [{ type: "system", contractIds: ["CABC"], topics: [["T", "*", "*"]] }], pagination: { limit: 200 } },
    });
    expect((sent[0] as { params: { pagination: object } }).params.pagination).not.toHaveProperty("cursor");
  });

  test("a later call sends the cursor and no start ledger", async () => {
    const { transport, sent } = transportWith({ events: null, cursor: "c2", latestLedger: 90 });
    expect((await transport.getEvents({ ...query, start: { cursor: "c1" } })).events).toEqual([]);
    const params = (sent[0] as { params: Record<string, unknown> }).params;
    expect(params["startLedger"]).toBeUndefined();
    expect(params["pagination"]).toEqual({ limit: 200, cursor: "c1" });
  });

  test("a missing cursor is null", async () => {
    const { transport } = transportWith({ events: [], latestLedger: 90 });
    expect((await transport.getEvents({ ...query, start: { startLedger: 1 } })).cursor).toBeNull();
  });

  test("a limit outside the provider's range is refused before any request", async () => {
    const { transport, sent } = transportWith({});
    expect(await failure(transport.getEvents({ ...query, limit: 0, start: { startLedger: 1 } }))).toBeInstanceOf(RangeError);
    expect(await failure(transport.getEvents({ ...query, limit: MAX_EVENTS_PER_CALL + 1, start: { startLedger: 1 } }))).toBeInstanceOf(RangeError);
    expect(sent).toEqual([]);
  });

  test("an event with a missing or mistyped field, or a bad list, is malformed", async () => {
    for (const bad of [{ ...event, txHash: 5 }, { ...event, topic: [1] }, { ...event, operationIndex: -1 }, { ...event, ledger: "7" }, "not an object"]) {
      const { transport } = transportWith({ events: [bad], cursor: "c", latestLedger: 9 });
      expect(await failure(transport.getEvents({ ...query, start: { startLedger: 1 } }))).toMatchObject({ kind: "malformed" });
    }
    for (const answer of [{ events: {}, latestLedger: 9 }, { events: [], latestLedger: "x" }, { events: [], cursor: 4, latestLedger: 9 }]) {
      const { transport } = transportWith(answer);
      expect(await failure(transport.getEvents({ ...query, start: { startLedger: 1 } }))).toMatchObject({ kind: "malformed" });
    }
  });

  test("a failing provider is a typed failure, not a thrown surprise", async () => {
    const { transport } = transportWith({}, 503);
    expect(await failure(transport.getEvents({ ...query, start: { startLedger: 1 } }))).toMatchObject({ kind: "server-error" });
  });
});

describe("getTransaction", () => {
  const hash = "ab".repeat(32);

  test("returns the status, ledger, time and envelope", async () => {
    const { transport, sent } = transportWith({ status: "SUCCESS", txHash: hash, ledger: 5, createdAt: "1795604998", envelopeXdr: "AAAA", resultMetaXdr: "ignored" });
    expect(await transport.getTransaction(hash)).toEqual({ status: "SUCCESS", txHash: hash, ledger: 5, createdAt: 1_795_604_998, envelopeXdr: "AAAA" });
    expect(sent[0]).toMatchObject({ method: "getTransaction", params: { hash } });
  });

  test("NOT_FOUND carries no envelope", async () => {
    const { transport } = transportWith({ status: "NOT_FOUND", latestLedger: 9 });
    expect(await transport.getTransaction(hash)).toEqual({ status: "NOT_FOUND" });
  });

  test("an unknown status or a mistyped field is malformed, and a bad hash is refused before any request", async () => {
    expect(await failure(transportWith({ status: "PENDING" }).transport.getTransaction(hash))).toMatchObject({ kind: "malformed" });
    expect(await failure(transportWith({ status: "SUCCESS", ledger: "5" }).transport.getTransaction(hash))).toMatchObject({ kind: "malformed" });
    expect(await failure(transportWith({ status: "SUCCESS", createdAt: "soon" }).transport.getTransaction(hash))).toMatchObject({ kind: "malformed" });
    expect(await failure(transportWith({ status: "SUCCESS", envelopeXdr: 5 }).transport.getTransaction(hash))).toMatchObject({ kind: "malformed" });
    const { transport, sent } = transportWith({});
    expect(await failure(transport.getTransaction("../etc"))).toBeInstanceOf(RangeError);
    expect(sent).toEqual([]);
  });
});

describe("getLatestLedger close time", () => {
  test("a close time sent as a string of digits, as the public provider does, becomes a number of seconds", async () => {
    const { transport } = transportWith({ id: "ab", protocolVersion: 30, sequence: 77, closeTime: "1795759652" });
    expect(await transport.getLatestLedger()).toEqual({ sequence: 77, closeTime: 1_795_759_652 });
  });

  test("a number is accepted, and an answer without one carries none", async () => {
    expect(await transportWith({ sequence: 77, closeTime: 5 }).transport.getLatestLedger()).toEqual({ sequence: 77, closeTime: 5 });
    expect(await transportWith({ sequence: 77 }).transport.getLatestLedger()).toEqual({ sequence: 77 });
  });

  test("a close time that is not a whole number of seconds is malformed", async () => {
    for (const closeTime of ["soon", -1, 1.5, null, {}]) {
      expect(await failure(transportWith({ sequence: 77, closeTime }).transport.getLatestLedger())).toMatchObject({ kind: "malformed" });
    }
  });
});
