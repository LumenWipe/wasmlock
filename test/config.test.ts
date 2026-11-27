import { describe, expect, test } from "bun:test";
import { ConfigError, DEFAULT_ENDPOINTS, parseHeaders, parseTimeout, resolveEndpoint, validateEndpoint } from "../src/config.ts";

describe("resolveEndpoint", () => {
  test("the flag beats the environment, which beats the default", () => {
    const env = { WASMLOCK_RPC_URL: "https://env.example/" };
    expect(resolveEndpoint("https://flag.example/", env, "mainnet")).toBe("https://flag.example/");
    expect(resolveEndpoint(undefined, env, "mainnet")).toBe("https://env.example/");
    expect(resolveEndpoint(undefined, {}, "mainnet")).toBe("https://mainnet.sorobanrpc.com");
    expect(resolveEndpoint(undefined, { WASMLOCK_RPC_URL: "" }, "testnet")).toBe("https://soroban-testnet.stellar.org");
  });

  test("the defaults are keyless and per network", () => {
    expect(DEFAULT_ENDPOINTS).toEqual({
      mainnet: "https://mainnet.sorobanrpc.com",
      testnet: "https://soroban-testnet.stellar.org",
    });
  });

  test("an invalid endpoint is a configuration error, whichever source it came from", () => {
    expect(() => resolveEndpoint("not a url", {}, "mainnet")).toThrow(ConfigError);
    expect(() => resolveEndpoint(undefined, { WASMLOCK_RPC_URL: "ftp://x.example" }, "mainnet")).toThrow(ConfigError);
  });

  test("http is accepted only for loopback, and credentials in the URL are refused", () => {
    expect(validateEndpoint("http://127.0.0.1:8000", "x")).toBe("http://127.0.0.1:8000/");
    expect(validateEndpoint("http://localhost:8000", "x")).toBe("http://localhost:8000/");
    expect(() => validateEndpoint("http://rpc.example", "x")).toThrow(ConfigError);
    expect(() => validateEndpoint("https://user:pass@rpc.example", "x")).toThrow(ConfigError);
  });
});

describe("parseHeaders", () => {
  test("unset or empty is no headers", () => {
    expect(parseHeaders(undefined)).toEqual({});
    expect(parseHeaders("")).toEqual({});
  });

  test("a JSON object of strings is accepted", () => {
    expect(parseHeaders('{"x-api-key":"abc","Authorization":"Bearer t"}')).toEqual({ "x-api-key": "abc", Authorization: "Bearer t" });
  });

  test("anything else is refused, without echoing values", () => {
    for (const bad of ["nope", "[]", "1", '{"a":1}', '{"a":"b\\nc"}', '{"bad name":"v"}', '{"Host":"x"}', '{"content-type":"x"}']) {
      expect(() => parseHeaders(bad)).toThrow(ConfigError);
    }
    try {
      parseHeaders('{"x-api-key":1,"y":"secret-value"}');
    } catch (error) {
      expect((error as Error).message).not.toContain("secret-value");
    }
  });
});

describe("parseTimeout", () => {
  test("defaults, accepts whole milliseconds, refuses the rest", () => {
    expect(parseTimeout(undefined, 10_000)).toBe(10_000);
    expect(parseTimeout("2500", 1)).toBe(2500);
    for (const bad of ["0", "-1", "1.5", "abc", "", "120001"]) expect(() => parseTimeout(bad, 1)).toThrow(ConfigError);
  });
});
