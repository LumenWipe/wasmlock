import { afterEach, describe, expect, test } from "bun:test";
import { ActionError, outputsText } from "../action/glue.ts";
import {
  GitHubClient,
  GitHubError,
  MAX_ERROR_MESSAGE,
  MAX_PAGES,
  MAX_RESPONSE_BYTES,
  MAX_RETRY_AFTER_SECONDS,
  neutralize,
  Repository,
  segments,
  urlChecker,
  validateApiUrl,
  validateBranchName,
  validatePrefix,
  validateRepository,
} from "../action/github.ts";
import { startFakeGitHub, type FakeGitHub } from "./support/github-fake.ts";
import { TERMINAL_FORBIDDEN } from "./support/hostile.ts";
import { TOKEN } from "./support/propose.ts";

const fakes: FakeGitHub[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
});

async function started(options: { pageMax?: number } = {}): Promise<FakeGitHub> {
  const fake = await startFakeGitHub({ token: TOKEN, headSha: "c".repeat(40), files: { "wasmlock.json": "{}\n" }, ...options });
  fakes.push(fake);
  return fake;
}

/** A stand-in for fetch: the type of `fetch` also carries `preconnect`, which a test double has no use for. */
const asFetch = (fn: (url: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch => Object.assign(fn, { preconnect: () => undefined }) as typeof fetch;

const slept: number[] = [];
const noSleep = (ms: number): Promise<void> => {
  slept.push(ms);
  return Promise.resolve();
};

function client(fake: FakeGitHub, extra: { fetch?: typeof fetch; timeoutMs?: number } = {}): GitHubClient {
  slept.length = 0;
  return new GitHubClient({ apiUrl: fake.url, token: TOKEN, sleep: noSleep, ...extra });
}

const status = async (promise: Promise<unknown>): Promise<GitHubError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GitHubError) return error;
    throw error;
  }
  throw new Error("expected a GitHubError");
};

describe("input validation", () => {
  test("api-url: https, or loopback http; nothing else", () => {
    expect(validateApiUrl("https://api.github.com")).toBe("https://api.github.com");
    expect(validateApiUrl("https://ghe.example.com/api/v3/")).toBe("https://ghe.example.com/api/v3");
    expect(validateApiUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(validateApiUrl("http://localhost:1")).toBe("http://localhost:1");
    for (const bad of [
      "http://api.github.com",
      "http://example.invalid",
      "http://127.0.0.1.example.invalid",
      "http://localhost.example.invalid",
      "ftp://127.0.0.1",
      "file:///etc/passwd",
      "https://user:pass@api.github.com",
      "https://api.github.com?x=1",
      "https://api.github.com#x",
      "api.github.com",
      "",
      "http://[::1]:1",
    ]) {
      expect(() => validateApiUrl(bad), bad).toThrow(ActionError);
    }
  });

  test("GITHUB_REPOSITORY: owner/name from the allowed characters", () => {
    expect(validateRepository("acme/widgets")).toEqual({ owner: "acme", repo: "widgets" });
    expect(validateRepository("a.b_c-d/e.f_g-h")).toEqual({ owner: "a.b_c-d", repo: "e.f_g-h" });
    for (const bad of ["", "acme", "acme/", "/widgets", "a/b/c", "a b/c", "acme/wid gets", "acme/widgets\n", "../x", "x/..", "a/b?c", "acme/wid:gets", "\u00e9/x"]) {
      expect(() => validateRepository(bad), bad).toThrow(ActionError);
    }
  });

  test("branch-prefix: ^[A-Za-z0-9._-]+/$ and a valid start of a branch name", () => {
    expect(validatePrefix("wasmlock/")).toBe("wasmlock/");
    expect(validatePrefix("bots.v2_x-y/")).toBe("bots.v2_x-y/");
    for (const bad of ["", "/", "wasmlock", "a/b/", "wasmlock//", "../", ".hidden/", "-x/", "a..b/", "a b/", "a\n/", "\u00fc/", "x".repeat(41) + "/"]) {
      expect(() => validatePrefix(bad), JSON.stringify(bad)).toThrow(ActionError);
    }
  });

  test("a base branch is a plain branch name", () => {
    expect(validateBranchName("release/1.2", "x")).toBe("release/1.2");
    for (const bad of ["", "-x", "/x", "x/", "a..b", "a//b", "a b", "x.lock", "a\nb", "a~b", "a^b", "a:b"]) {
      expect(() => validateBranchName(bad, "x"), bad).toThrow(ActionError);
    }
  });

  test("a path is encoded one segment at a time", () => {
    expect(segments("a b/c#d/e?f")).toBe("a%20b/c%23d/e%3Ff");
  });

  test("a link is shown only when it is https on the host of the API, its parent host or the server, or loopback http for a loopback API", () => {
    const check = urlChecker("https://api.github.com", "https://github.com");
    expect(check("https://github.com/acme/widgets/pull/1")).toBe("https://github.com/acme/widgets/pull/1");
    expect(check("https://api.github.com/repos/x")).toBe("https://api.github.com/repos/x");
    for (const bad of ["http://github.com/x", "https://evil.example/x", "https://github.com.evil.example/x", "https://user@github.com/x", "javascript:alert(1)", "//github.com/x", "", 5, null, `https://github.com/${"a".repeat(3000)}`]) {
      expect(check(bad), String(bad)).toBeNull();
    }
    expect(check("https://github.com/a/b(c)")).toBe("https://github.com/a/b%28c%29");
    const ghe = urlChecker("https://ghe.example.com/api/v3", "https://ghe.example.com");
    expect(ghe("https://ghe.example.com/a/b/pull/1")).not.toBeNull();
    const local = urlChecker("http://127.0.0.1:9", "https://github.com");
    expect(local("http://127.0.0.1:5/a")).not.toBeNull();
    expect(local("http://github.com/a")).toBeNull();
    expect(check("http://127.0.0.1:5/a")).toBeNull();
  });

  test("neutralize: one printable line, no secret, bounded", () => {
    const out = neutralize(`a\r\nb${String.fromCodePoint(0x1b)}[2J ${TOKEN} ${String.fromCodePoint(0x202e)}${"x".repeat(1000)}`, [TOKEN]);
    expect(out).not.toContain(TOKEN);
    expect(out).toContain("***");
    expect(TERMINAL_FORBIDDEN.test(out)).toBe(false);
    expect(out).not.toContain("\n");
    expect(out.length).toBeLessThanOrEqual(MAX_ERROR_MESSAGE + 3);
    expect(neutralize("", [TOKEN])).toBe("");
  });

  test("the output lines of check mode are the seven of before; propose adds the two", () => {
    const base = { status: "clean", "exit-code": "0", drift: "0", pending: "0", incomplete: "0", clean: "1", report: "" };
    expect(outputsText(base).split("\n").filter((l) => l !== "")).toHaveLength(7);
    expect(outputsText({ ...base, "pull-requests": "[]", issues: "[]" })).toEndWith("pull-requests=[]\nissues=[]\n");
  });
});

describe("the client", () => {
  test("the token is in the Authorization header and nowhere else", async () => {
    const fake = await started();
    const repo = new Repository(client(fake), { owner: "acme", repo: "widgets" }, () => null);
    expect(await repo.defaultBranch()).toBe("main");
    await repo.listPulls({ state: "all", head: "acme:x" });
    await repo.createBranch("x/y", fake.headSha);
    for (const request of fake.requests) {
      expect(request.authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.url).not.toContain(TOKEN);
      expect(request.raw).not.toContain(TOKEN);
      expect(JSON.stringify(Object.entries(request.headers).filter(([name]) => name !== "authorization"))).not.toContain(TOKEN);
    }
  });

  test("a wrong token is a 401 that names the endpoint class and not the token", async () => {
    const fake = await started();
    const bad = new GitHubClient({ apiUrl: fake.url, token: "wrong-token-value", sleep: noSleep });
    const error = await status(new Repository(bad, { owner: "acme", repo: "widgets" }, () => null).defaultBranch());
    expect(error.status).toBe(401);
    expect(error.message).toBe("GitHub API 401 on GET repository: Bad credentials");
    expect(error.message).not.toContain("wrong-token-value");
  });

  test("a message that echoes the token is written with ***", async () => {
    const fake = await started();
    fake.inject({ match: /GET .*/, status: 422, body: { message: `bad value ${TOKEN}\n::error::forged\u001b[2J` } });
    const error = await status(new Repository(client(fake), { owner: "acme", repo: "widgets" }, () => null).defaultBranch());
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).toContain("***");
    expect(TERMINAL_FORBIDDEN.test(error.message)).toBe(false);
    expect(error.message).not.toContain("\n");
  });

  test("a server error is retried once, after a pause, and a second one is the answer", async () => {
    const fake = await started();
    fake.inject({ match: /GET .*\/repos\/acme\/widgets$/, status: 502, times: 1 });
    const c = client(fake);
    expect(await new Repository(c, { owner: "acme", repo: "widgets" }, () => null).defaultBranch()).toBe("main");
    expect(c.requests).toBe(2);
    expect(slept).toEqual([1000]);

    fake.inject({ match: /GET .*\/repos\/acme\/widgets$/, status: 503, times: 10 });
    const c2 = client(fake);
    const error = await status(new Repository(c2, { owner: "acme", repo: "widgets" }, () => null).defaultBranch());
    expect(error.status).toBe(503);
    expect(c2.requests).toBe(2);
  });

  test("a network error is retried once and then reported", async () => {
    const fake = await started();
    const failing = asFetch(() => Promise.reject(new Error(`connect ECONNREFUSED ${TOKEN}`)));
    const c = client(fake, { fetch: failing });
    const error = await status(new Repository(c, { owner: "acme", repo: "widgets" }, () => null).defaultBranch());
    expect(error.status).toBe(0);
    expect(error.message).toBe("GitHub API network error on GET repository: the request failed");
    expect(c.requests).toBe(2);
  });

  test("a call that hangs is stopped by the timeout", async () => {
    const fake = await started();
    const hanging = asFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    );
    const c = client(fake, { fetch: hanging, timeoutMs: 50 });
    const start = performance.now();
    const error = await status(new Repository(c, { owner: "acme", repo: "widgets" }, () => null).defaultBranch());
    expect(error.status).toBe(0);
    expect(c.requests).toBe(2);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  test("a rate limit with a short Retry-After is waited for once; a long one, or a second one, fails", async () => {
    const fake = await started();
    fake.inject({ match: /GET .*\/repos\/acme\/widgets$/, status: 403, headers: { "retry-after": "7" }, body: { message: "secondary rate limit" }, times: 1 });
    const c = client(fake);
    expect(await new Repository(c, { owner: "acme", repo: "widgets" }, () => null).defaultBranch()).toBe("main");
    expect(slept).toEqual([7000]);
    expect(c.requests).toBe(2);

    fake.inject({ match: /GET .*\/repos\/acme\/widgets$/, status: 429, headers: { "retry-after": String(MAX_RETRY_AFTER_SECONDS + 1) }, times: 1 });
    const c2 = client(fake);
    const long = await status(new Repository(c2, { owner: "acme", repo: "widgets" }, () => null).defaultBranch());
    expect(long.status).toBe(429);
    expect(long.message).toContain("too long");
    expect(slept).toEqual([]);
    expect(c2.requests).toBe(1);

    fake.inject({ match: /GET .*\/repos\/acme\/widgets$/, status: 429, headers: { "retry-after": "1" }, times: 5 });
    const c3 = client(fake);
    const twice = await status(new Repository(c3, { owner: "acme", repo: "widgets" }, () => null).defaultBranch());
    expect(twice.status).toBe(429);
    expect(c3.requests).toBe(2);
    expect(slept).toEqual([1000]);

    fake.inject({ match: /GET .*\/repos\/acme\/widgets$/, status: 429, headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }, times: 1 });
    expect((await status(new Repository(client(fake), { owner: "acme", repo: "widgets" }, () => null).defaultBranch())).status).toBe(429);
  });

  test("a 403 without Retry-After is a permission error and is not retried", async () => {
    const fake = await started();
    fake.inject({ match: /POST .*/, status: 403, body: { message: "Resource not accessible by integration" }, times: 5 });
    const c = client(fake);
    const error = await status(new Repository(c, { owner: "acme", repo: "widgets" }, () => null).createBranch("x", fake.headSha));
    expect(error.status).toBe(403);
    expect(error.message).toBe("GitHub API 403 on POST references: Resource not accessible by integration");
    expect(c.requests).toBe(1);
  });

  test("a 404 where the caller expects it is a value; elsewhere it is an error", async () => {
    const fake = await started();
    const repo = new Repository(client(fake), { owner: "acme", repo: "widgets" }, () => null);
    expect(await repo.branchSha("absent")).toBeNull();
    expect(await repo.file("absent.json", "main")).toBeNull();
    expect(await repo.labelExists("absent")).toBe(false);
    expect((await status(repo.updateIssue(99, { body: "x" }))).status).toBe(404);
  });

  test("a 422 on creating a branch is reported as exists", async () => {
    const fake = await started();
    const repo = new Repository(client(fake), { owner: "acme", repo: "widgets" }, () => null);
    expect(await repo.createBranch("wasmlock/x", fake.headSha)).toBe("created");
    expect(await repo.createBranch("wasmlock/x", fake.headSha)).toBe("exists");
  });

  test("a response over the bound is refused, not read to the end, and is not retried", async () => {
    const fake = await started();
    const big = (): Response => new Response(new Blob([new Uint8Array(MAX_RESPONSE_BYTES + 1024)]), { status: 200 });
    const c = client(fake, { fetch: asFetch(() => Promise.resolve(big())) });
    const error = await status(new Repository(c, { owner: "acme", repo: "widgets" }, () => null).defaultBranch());
    expect(error.message).toBe("GitHub API 200 on GET repository: the response is larger than the bound");
    expect(c.requests).toBe(1);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    const c2 = client(fake, { fetch: asFetch(() => Promise.resolve(new Response(stream, { status: 200 }))) });
    const start = performance.now();
    expect((await status(new Repository(c2, { owner: "acme", repo: "widgets" }, () => null).defaultBranch())).message).toContain("larger than the bound");
    expect(performance.now() - start).toBeLessThan(5000);
  });

  test("every response is untrusted: a field of the wrong shape is an error, not a value", async () => {
    const fake = await started();
    const repo = (answer: unknown): Repository => new Repository(client(fake, { fetch: asFetch(() => Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }))) }), { owner: "acme", repo: "widgets" }, () => null);
    for (const answer of [null, [], "x", {}, { default_branch: 5 }]) expect((await status(repo(answer).defaultBranch())).message).toContain("not the expected shape");
    for (const answer of [{}, [{}], [{ number: "1" }], [{ number: 1, state: "open", title: 5, head: { ref: "x" } }], [{ number: 1, state: "weird", title: "t", head: { ref: "x" } }], [{ number: -1, state: "open", title: "t", head: { ref: "x" } }], "x"]) {
      expect(await status(repo(answer).listPulls({ state: "open" })), JSON.stringify(answer)).toBeInstanceOf(GitHubError);
    }
    expect((await status(repo({ type: "file", encoding: "none", sha: "x" }).file("a", "b"))).message).toContain("not the expected shape");
    expect((await status(repo({ commits: "no" }).commitsAhead("a", "b"))).message).toContain("not the expected shape");
    expect((await status(repo("not json {").defaultBranch())).message).toContain("not the expected shape");
  });

  test("a redirect is not followed: the token would go with it", async () => {
    const fake = await started();
    fake.inject({ match: /GET .*\/repos\/acme\/widgets$/, status: 301, headers: { location: `${fake.url}/leak` }, times: 5 });
    const error = await status(new Repository(client(fake), { owner: "acme", repo: "widgets" }, () => null).defaultBranch());
    expect(error.status === 301 || error.status === 0).toBe(true);
    expect(fake.requests.some((request) => request.path === "/leak")).toBe(false);
  });

  test("a list is read at most 10 pages of 100, and the cap is reported", async () => {
    const fake = await started();
    fake.seedFiller(1250);
    const c = client(fake);
    const start = performance.now();
    const listed = await new Repository(c, { owner: "acme", repo: "widgets" }, () => null).listPulls({ state: "open" });
    expect(listed.items).toHaveLength(MAX_PAGES * 100);
    expect(listed.capped).toBe(true);
    expect(c.requests).toBe(MAX_PAGES);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  test("a list that ends before the cap is complete", async () => {
    const fake = await started();
    fake.seedFiller(250);
    const listed = await new Repository(client(fake), { owner: "acme", repo: "widgets" }, () => null).listPulls({ state: "open" });
    expect(listed).toMatchObject({ capped: false });
    expect(listed.items).toHaveLength(250);
  });

  test("a list of exactly the cap is not reported as cut when GitHub says there is no next page", async () => {
    const fake = await started();
    fake.seedFiller(1000);
    const listed = await new Repository(client(fake), { owner: "acme", repo: "widgets" }, () => null).listPulls({ state: "open" });
    expect(listed.items).toHaveLength(1000);
    expect(listed.capped).toBe(false);
  });

  test("the commits ahead of the base are read three pages deep at most, and the answer says when that was not all", async () => {
    const fake = await started();
    fake.seedBranch("many", Array.from({ length: 310 }, (_, i) => ({ message: `commit ${String(i)}` })));
    const repo = new Repository(client(fake), { owner: "acme", repo: "widgets" }, () => null);
    const ahead = await repo.commitsAhead("main", "many");
    expect(ahead.messages).toHaveLength(300);
    expect(ahead.complete).toBe(false);
    fake.seedBranch("few", [{ message: "one" }, { message: "two" }]);
    expect(await repo.commitsAhead("main", "few")).toEqual({ messages: ["one", "two"], complete: true });
  });

  test("a branch name with slashes is addressed segment by segment", async () => {
    const fake = await started();
    fake.seedBranch("wasmlock/mainnet-aaaa-bbbb", [{ message: "m" }]);
    const repo = new Repository(client(fake), { owner: "acme", repo: "widgets" }, () => null);
    expect(await repo.branchSha("wasmlock/mainnet-aaaa-bbbb")).toMatch(/^[0-9a-f]{40}$/);
    await repo.deleteBranch("wasmlock/mainnet-aaaa-bbbb");
    expect(await repo.branchSha("wasmlock/mainnet-aaaa-bbbb")).toBeNull();
  });
});
