import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stateful stand-in for the endpoints of the GitHub REST API that the propose mode of the action
 * uses: repository, refs, contents, compare, pulls, issues, labels and comments. It keeps branches,
 * commits (each with the whole set of its files), pull requests and issues in memory, paginates
 * with `Link` headers, can inject a failure or a rate limit into a matching request, and logs
 * every request, so a test can assert on what the glue wrote and on what it did not. It listens on
 * loopback only and accepts any repository name. Written to run unchanged under Node, which strips
 * types, so it uses no TypeScript-only syntax and imports nothing from the package.
 */

export interface LoggedRequest {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
  /** The raw text of the body. */
  readonly raw: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

export interface Injection {
  /** Matched against `METHOD /path` of the request. */
  readonly match: RegExp;
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  /** How many matching requests it answers (default 1). */
  times?: number;
  /** How many matching requests pass before it starts (default 0). */
  skip?: number;
}

interface Commit {
  sha: string;
  parent: string | null;
  message: string;
  files: Map<string, string>;
}

interface Item {
  kind: "pull" | "issue";
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  stateReason: string | null;
  mergedAt: string | null;
  head: string | null;
  headRepo: string | null;
  base: string | null;
  labels: string[];
  comments: string[];
}

export interface FakeGitHub {
  readonly url: string;
  readonly requests: LoggedRequest[];
  readonly defaultBranch: string;
  readonly headSha: string;
  /** The requests that are not reads: everything a run changed, or tried to change. */
  writes(): LoggedRequest[];
  /** Forgets the log, not the state. */
  clearLog(): void;
  inject(rule: Injection): void;
  seedBranch(name: string, commits: readonly { message: string; files?: Record<string, string> }[], from?: string): string;
  seedPull(options: { branch: string; state?: "open" | "closed"; merged?: boolean; title?: string; body?: string; headRepo?: string; labels?: string[] }): number;
  seedIssue(options: { title: string; body?: string; labels?: string[]; state?: "open" | "closed" }): number;
  /** Many open pull requests of other branches, to fill the pages of a list. */
  seedFiller(count: number): void;
  pulls(): readonly Item[];
  issues(): readonly Item[];
  item(number: number): Item | undefined;
  branches(): string[];
  /** The commits a branch holds beyond the commit the fake started from, oldest first. */
  commitsOf(branch: string): { sha: string; message: string }[];
  fileAt(ref: string, path: string): string | undefined;
  mergePull(number: number): void;
  close(): Promise<void>;
}

export interface FakeOptions {
  readonly token: string;
  readonly defaultBranch?: string;
  readonly headSha?: string;
  readonly files?: Record<string, string>;
  /** The most items per page the API gives (default 100, as GitHub). */
  readonly pageMax?: number;
  /** Replaces the `html_url` of every pull request and issue: `(origin, repository, kind, number) => url`. */
  readonly htmlUrl?: (origin: string, repository: string, kind: string, number: number) => string;
}

const sha1 = (text: string): string => createHash("sha1").update(text).digest("hex");
const blobSha = (text: string): string => sha1(`blob ${String(Buffer.byteLength(text))}\0${text}`);

export async function startFakeGitHub(options: FakeOptions): Promise<FakeGitHub> {
  const defaultBranch = options.defaultBranch ?? "main";
  const pageMax = options.pageMax ?? 100;
  const commits = new Map<string, Commit>();
  const refs = new Map<string, string>();
  const items: Item[] = [];
  const labels = new Set<string>();
  const requests: LoggedRequest[] = [];
  const injections: Injection[] = [];
  let counter = 0;
  let repoName = "acme/widgets";
  let nextNumber = 1;
  let origin = "";

  const makeCommit = (parent: string | null, message: string, files: Map<string, string>): Commit => {
    counter++;
    const commit = { sha: sha1(`commit ${String(counter)} ${message}`), parent, message, files };
    commits.set(commit.sha, commit);
    return commit;
  };
  const root = makeCommit(null, "initial", new Map(Object.entries(options.files ?? {})));
  if (options.headSha !== undefined) {
    commits.delete(root.sha);
    root.sha = options.headSha;
    commits.set(root.sha, root);
  }
  refs.set(defaultBranch, root.sha);

  const resolve = (ref: string): Commit | undefined => {
    const byBranch = refs.get(ref);
    return commits.get(byBranch ?? ref);
  };
  const chain = (sha: string | undefined): Commit[] => {
    const out: Commit[] = [];
    let current = sha === undefined ? undefined : commits.get(sha);
    while (current !== undefined) {
      out.push(current);
      current = current.parent === null ? undefined : commits.get(current.parent);
    }
    return out;
  };

  const pullJson = (item: Item): Record<string, unknown> => ({
    number: item.number,
    html_url: options.htmlUrl?.(origin, repoName, "pull", item.number) ?? `${origin}/${repoName}/pull/${String(item.number)}`,
    state: item.state,
    title: item.title,
    body: item.body,
    merged_at: item.mergedAt,
    labels: item.labels.map((name) => ({ name })),
    head: { ref: item.head, sha: refs.get(item.head ?? "") ?? null, label: `${repoName.split("/")[0] ?? ""}:${item.head ?? ""}`, repo: item.headRepo === "" ? null : { full_name: item.headRepo ?? repoName } },
    base: { ref: item.base },
  });
  const issueJson = (item: Item): Record<string, unknown> => ({
    number: item.number,
    html_url: options.htmlUrl?.(origin, repoName, item.kind === "pull" ? "pull" : "issues", item.number) ?? `${origin}/${repoName}/${item.kind === "pull" ? "pull" : "issues"}/${String(item.number)}`,
    state: item.state,
    state_reason: item.stateReason,
    title: item.title,
    body: item.body,
    labels: item.labels.map((name) => ({ name })),
    ...(item.kind === "pull" ? { pull_request: { url: `${origin}/pulls/${String(item.number)}` } } : {}),
  });

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    const text = body === undefined ? "" : JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(status === 204 ? undefined : text);
  };
  const failure = (res: ServerResponse, status: number, message: string): void => {
    send(res, status, { message, documentation_url: "https://docs.example.invalid/rest" });
  };

  const paged = (res: ServerResponse, url: URL, all: readonly unknown[]): void => {
    const perPage = Math.max(1, Math.min(Number(url.searchParams.get("per_page") ?? 30), pageMax));
    const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
    const slice = all.slice((page - 1) * perPage, page * perPage);
    const headers: Record<string, string> = {};
    if (page * perPage < all.length) {
      const next = new URL(url.href);
      next.searchParams.set("page", String(page + 1));
      headers["link"] = `<${next.href}>; rel="next"`;
    }
    send(res, 200, slice, headers);
  };

  const handle = (req: IncomingMessage, res: ServerResponse, raw: string): void => {
    const url = new URL(req.url ?? "/", origin);
    const method = req.method ?? "GET";
    const path = url.pathname;
    let body: unknown;
    try {
      body = raw === "" ? undefined : (JSON.parse(raw) as unknown);
    } catch {
      body = raw;
    }
    if (path === "/__fake/writes") {
      send(res, 200, requests.filter((r) => r.method !== "GET").map((r) => ({ method: r.method, path: r.path, body: r.body })));
      return;
    }
    requests.push({ method, url: req.url ?? "", path, authorization: req.headers.authorization, body, raw, headers: { ...req.headers } });
    if (req.headers.authorization !== `Bearer ${options.token}`) {
      failure(res, 401, "Bad credentials");
      return;
    }
    for (const rule of injections) {
      if (!rule.match.test(`${method} ${path}`)) continue;
      if ((rule.skip ?? 0) > 0) {
        rule.skip = (rule.skip ?? 0) - 1;
        continue;
      }
      if ((rule.times ?? 1) <= 0) continue;
      rule.times = (rule.times ?? 1) - 1;
      send(res, rule.status, rule.body ?? { message: "injected" }, rule.headers ?? {});
      return;
    }
    const match = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
    if (match === null) {
      failure(res, 404, "Not Found");
      return;
    }
    repoName = `${match[1] ?? ""}/${match[2] ?? ""}`;
    const rest = match[3] ?? "";
    const json = (body ?? {}) as Record<string, unknown>;
    const str = (value: unknown): string => (typeof value === "string" ? value : "");

    let m: RegExpExecArray | null;
    if (rest === "" && method === "GET") {
      send(res, 200, { default_branch: defaultBranch, full_name: repoName });
      return;
    }
    if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(rest)) !== null && method === "GET") {
      const name = decodeURIComponent(m[1] ?? "").replaceAll("%2F", "/");
      const sha = refs.get(name);
      if (sha === undefined) failure(res, 404, "Not Found");
      else send(res, 200, { ref: `refs/heads/${name}`, object: { sha, type: "commit" } });
      return;
    }
    if (rest === "/git/refs" && method === "POST") {
      const name = str(json["ref"]).replace(/^refs\/heads\//, "");
      if (refs.has(name)) failure(res, 422, "Reference already exists");
      else if (!commits.has(str(json["sha"]))) failure(res, 422, "Object does not exist");
      else {
        refs.set(name, str(json["sha"]));
        send(res, 201, { ref: `refs/heads/${name}`, object: { sha: str(json["sha"]) } });
      }
      return;
    }
    if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) !== null && method === "DELETE") {
      const name = decodeURIComponent(m[1] ?? "");
      if (refs.delete(name)) send(res, 204, undefined);
      else failure(res, 422, "Reference does not exist");
      return;
    }
    if ((m = /^\/contents\/(.+)$/.exec(rest)) !== null) {
      const file = decodeURIComponent(m[1] ?? "");
      if (method === "GET") {
        const commit = resolve(url.searchParams.get("ref") ?? defaultBranch);
        const text = commit?.files.get(file);
        if (text === undefined) failure(res, 404, "Not Found");
        else send(res, 200, { type: "file", encoding: "base64", name: file.split("/").pop(), path: file, sha: blobSha(text), content: Buffer.from(text).toString("base64").replace(/(.{60})/g, "$1\n") });
        return;
      }
      if (method === "PUT") {
        const branch = str(json["branch"]);
        const head = refs.get(branch);
        if (head === undefined) {
          failure(res, 404, "Branch not found");
          return;
        }
        const parent = commits.get(head);
        const existing = parent?.files.get(file);
        if (existing !== undefined && json["sha"] !== blobSha(existing)) {
          failure(res, 409, `${file} does not match`);
          return;
        }
        if (existing === undefined && json["sha"] !== undefined) {
          failure(res, 422, "sha was not supplied for a new file");
          return;
        }
        const files = new Map(parent?.files ?? []);
        files.set(file, Buffer.from(str(json["content"]), "base64").toString("utf8"));
        const commit = makeCommit(head, str(json["message"]), files);
        refs.set(branch, commit.sha);
        send(res, existing === undefined ? 201 : 200, { content: { path: file, sha: blobSha(files.get(file) ?? "") }, commit: { sha: commit.sha, message: commit.message } });
        return;
      }
    }
    if ((m = /^\/compare\/(.+)\.\.\.(.+)$/.exec(rest)) !== null && method === "GET") {
      const base = decodeURIComponent(m[1] ?? "");
      const head = decodeURIComponent(m[2] ?? "");
      const baseSha = refs.get(base);
      const headSha = refs.get(head);
      if (baseSha === undefined || headSha === undefined) {
        failure(res, 404, "Not Found");
        return;
      }
      const known = new Set(chain(baseSha).map((c) => c.sha));
      const ahead: Commit[] = [];
      for (const c of chain(headSha)) {
        if (known.has(c.sha)) break;
        ahead.push(c);
      }
      ahead.reverse();
      const perPage = Math.max(1, Math.min(Number(url.searchParams.get("per_page") ?? 30), pageMax));
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
      send(res, 200, { status: ahead.length === 0 ? "identical" : "ahead", ahead_by: ahead.length, total_commits: ahead.length, commits: ahead.slice((page - 1) * perPage, page * perPage).map((c) => ({ sha: c.sha, commit: { message: c.message } })) });
      return;
    }
    if (rest === "/pulls" && method === "GET") {
      const state = url.searchParams.get("state") ?? "open";
      const head = url.searchParams.get("head");
      const list = items.filter((i) => i.kind === "pull" && (state === "all" || i.state === state) && (head === null || head === `${repoName.split("/")[0] ?? ""}:${i.head ?? ""}`));
      paged(res, url, list.map(pullJson));
      return;
    }
    if (rest === "/pulls" && method === "POST") {
      const head = str(json["head"]);
      if (!refs.has(head)) failure(res, 422, "Validation Failed: head invalid");
      else if (items.some((i) => i.kind === "pull" && i.state === "open" && i.head === head)) failure(res, 422, "A pull request already exists");
      else {
        const item: Item = { kind: "pull", number: nextNumber++, title: str(json["title"]), body: str(json["body"]), state: "open", stateReason: null, mergedAt: null, head, headRepo: null, base: str(json["base"]), labels: [], comments: [] };
        items.push(item);
        send(res, 201, pullJson(item));
      }
      return;
    }
    if ((m = /^\/(pulls|issues)\/(\d+)$/.exec(rest)) !== null && method === "PATCH") {
      const item = items.find((i) => i.number === Number(m?.[2]));
      if (item === undefined) {
        failure(res, 404, "Not Found");
        return;
      }
      if (typeof json["title"] === "string") item.title = json["title"];
      if (typeof json["body"] === "string") item.body = json["body"];
      if (json["state"] === "closed" || json["state"] === "open") item.state = json["state"];
      if (typeof json["state_reason"] === "string") item.stateReason = json["state_reason"];
      send(res, 200, item.kind === "pull" && m[1] === "pulls" ? pullJson(item) : issueJson(item));
      return;
    }
    if (rest === "/issues" && method === "GET") {
      const state = url.searchParams.get("state") ?? "open";
      const wanted = (url.searchParams.get("labels") ?? "").split(",").filter((l) => l !== "");
      const list = items.filter((i) => (state === "all" || i.state === state) && wanted.every((l) => i.labels.includes(l)));
      paged(res, url, list.map(issueJson));
      return;
    }
    if (rest === "/issues" && method === "POST") {
      const item: Item = { kind: "issue", number: nextNumber++, title: str(json["title"]), body: str(json["body"]), state: "open", stateReason: null, mergedAt: null, head: null, headRepo: null, base: null, labels: Array.isArray(json["labels"]) ? (json["labels"] as unknown[]).map(str) : [], comments: [] };
      items.push(item);
      send(res, 201, issueJson(item));
      return;
    }
    if ((m = /^\/issues\/(\d+)\/(labels|comments)$/.exec(rest)) !== null && method === "POST") {
      const item = items.find((i) => i.number === Number(m?.[1]));
      if (item === undefined) {
        failure(res, 404, "Not Found");
        return;
      }
      if (m[2] === "labels") {
        for (const name of Array.isArray(json["labels"]) ? (json["labels"] as unknown[]).map(str) : []) {
          if (!item.labels.includes(name)) item.labels.push(name);
          labels.add(name);
        }
        send(res, 200, item.labels.map((name) => ({ name })));
      } else {
        item.comments.push(str(json["body"]));
        send(res, 201, { body: str(json["body"]) });
      }
      return;
    }
    if ((m = /^\/labels\/(.+)$/.exec(rest)) !== null && method === "GET") {
      if (labels.has(decodeURIComponent(m[1] ?? ""))) send(res, 200, { name: decodeURIComponent(m[1] ?? "") });
      else failure(res, 404, "Not Found");
      return;
    }
    if (rest === "/labels" && method === "POST") {
      if (labels.has(str(json["name"]))) failure(res, 422, "already_exists");
      else {
        labels.add(str(json["name"]));
        send(res, 201, { name: str(json["name"]) });
      }
      return;
    }
    failure(res, 404, `Not Found: ${method} ${rest}`);
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      handle(req, res, Buffer.concat(chunks).toString("utf8"));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  const fake: FakeGitHub = {
    url: origin,
    requests,
    defaultBranch,
    headSha: root.sha,
    writes: () => requests.filter((r) => r.method !== "GET"),
    clearLog: () => {
      requests.length = 0;
    },
    inject: (rule) => {
      injections.push({ ...rule });
    },
    seedBranch: (name, list, from) => {
      let parent = commits.get(refs.get(from ?? defaultBranch) ?? "") ?? root;
      for (const entry of list) {
        const files = new Map(parent.files);
        for (const [file, text] of Object.entries(entry.files ?? {})) files.set(file, text);
        parent = makeCommit(parent.sha, entry.message, files);
      }
      refs.set(name, parent.sha);
      return parent.sha;
    },
    seedPull: (seed) => {
      const item: Item = {
        kind: "pull",
        number: nextNumber++,
        title: seed.title ?? "seeded",
        body: seed.body ?? "seeded",
        state: seed.state ?? "open",
        stateReason: null,
        mergedAt: seed.merged === true ? "2026-01-01T00:00:00Z" : null,
        head: seed.branch,
        headRepo: seed.headRepo ?? null,
        base: defaultBranch,
        labels: seed.labels ?? [],
        comments: [],
      };
      items.push(item);
      return item.number;
    },
    seedIssue: (seed) => {
      const item: Item = { kind: "issue", number: nextNumber++, title: seed.title, body: seed.body ?? "", state: seed.state ?? "open", stateReason: null, mergedAt: null, head: null, headRepo: null, base: null, labels: seed.labels ?? [], comments: [] };
      items.push(item);
      for (const name of item.labels) labels.add(name);
      return item.number;
    },
    seedFiller: (count) => {
      for (let i = 0; i < count; i++) {
        refs.set(`other/filler-${String(i)}`, root.sha);
        items.push({ kind: "pull", number: nextNumber++, title: `filler ${String(i)}`, body: "", state: "open", stateReason: null, mergedAt: null, head: `other/filler-${String(i)}`, headRepo: null, base: defaultBranch, labels: [], comments: [] });
      }
    },
    pulls: () => items.filter((i) => i.kind === "pull"),
    issues: () => items.filter((i) => i.kind === "issue"),
    item: (number) => items.find((i) => i.number === number),
    branches: () => [...refs.keys()],
    commitsOf: (branch) => {
      const known = new Set(chain(refs.get(defaultBranch)).map((c) => c.sha));
      const ahead: Commit[] = [];
      for (const c of chain(refs.get(branch))) {
        if (known.has(c.sha)) break;
        ahead.push(c);
      }
      return ahead.reverse().map((c) => ({ sha: c.sha, message: c.message }));
    },
    fileAt: (ref, path) => resolve(ref)?.files.get(path),
    mergePull: (number) => {
      const item = items.find((i) => i.number === number);
      if (item === undefined) return;
      item.state = "closed";
      item.mergedAt = "2026-01-02T00:00:00Z";
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
        server.closeAllConnections();
      }),
  };
  return fake;
}
