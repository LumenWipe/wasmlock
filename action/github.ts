import { setTimeout as sleepFor } from "node:timers/promises";
import { ActionError, isResidual } from "./glue.ts";

/**
 * A small GitHub REST client for the `propose` mode of the action. Node built-ins and `fetch` only.
 *
 * The token lives in one private field and leaves it in one place, the `Authorization` header of a
 * request. It is never part of a URL, a log line, an error message (a message that would hold it is
 * written with `***` instead) or a file. Every response is untrusted JSON: the fields this code
 * reads are validated, the size of a response is bounded and a list is read at most
 * {@link MAX_PAGES} pages deep.
 */

/** The most bytes read from one response. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** The most pages read from one list, so at most {@link MAX_PAGES} times {@link PER_PAGE} items. */
export const MAX_PAGES = 10;
export const PER_PAGE = 100;
export const REQUEST_TIMEOUT_MS = 30_000;
/** A `Retry-After` longer than this many seconds is not waited for: the request fails. */
export const MAX_RETRY_AFTER_SECONDS = 30;
/** The pause before the one retry of a server error or a network error. */
export const RETRY_DELAY_MS = 1000;
/** The longest message of an error, after neutralizing. */
export const MAX_ERROR_MESSAGE = 200;

/** A response that went over its bound: not retried. */
class BoundError extends Error {}

/** A failed API call. The message names the status and the class of endpoint, never a URL with ids, a header or the token. */
export class GitHubError extends Error {
  readonly status: number;
  readonly endpoint: string;
  constructor(status: number, endpoint: string, detail: string) {
    super(`GitHub API ${status === 0 ? "network error" : String(status)} on ${endpoint}${detail === "" ? "" : `: ${detail}`}`);
    this.name = "GitHubError";
    this.status = status;
    this.endpoint = endpoint;
  }
}

// ---------------------------------------------------------------------------------------------
// Inputs

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

/** The API base: `https://...`, or `http://` on a loopback host (the tests and the self test use a fake). No credentials, query or fragment. */
export function validateApiUrl(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ActionError("the api-url input is not a valid URL");
  }
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) throw new ActionError("the api-url input must be an https URL (http is accepted only for 127.0.0.1 and localhost)");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new ActionError("the api-url input must not hold credentials, a query or a fragment");
  }
  return url.href.replace(/\/+$/, "");
}

export interface RepoName {
  readonly owner: string;
  readonly repo: string;
}

/** `GITHUB_REPOSITORY`: `owner/name`, each part made of letters, digits, dots, underscores and hyphens. */
export function validateRepository(text: string): RepoName {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(text);
  const [, owner, repo] = match ?? [];
  if (owner === undefined || repo === undefined || owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw new ActionError("GITHUB_REPOSITORY is not of the form owner/name");
  }
  return { owner, repo };
}

/** `branch-prefix`: a path of letters, digits, dots, underscores and hyphens that ends with a slash, and is a valid start of a branch name. */
export function validatePrefix(text: string): string {
  if (!/^[A-Za-z0-9._-]+\/$/.test(text) || text.includes("..") || text.startsWith(".") || text.startsWith("-") || text.length > 40) {
    throw new ActionError("the branch-prefix input must match ^[A-Za-z0-9._-]+/$ and be a valid start of a branch name");
  }
  return text;
}

/** A branch name as the base branch input may carry it. */
export function validateBranchName(name: string, input: string): string {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(name) || name.includes("..") || name.startsWith("/") || name.startsWith("-") || name.endsWith("/") || name.endsWith(".lock") || name.includes("//")) {
    throw new ActionError(`${input} is not a plain branch name`);
  }
  return name;
}

/**
 * Which URLs of a response may be shown as links: `https` only (`http` on a loopback host when the
 * API itself is on loopback), on the host of the API, the host without its `api.` prefix, or the
 * host of `GITHUB_SERVER_URL`. Returns the normalized URL, or null.
 */
export function urlChecker(apiUrl: string, serverUrl: string | undefined): (text: unknown) => string | null {
  const api = new URL(apiUrl);
  const hosts = new Set<string>([api.hostname, api.hostname.replace(/^api\./, "")]);
  const apiLoopback = api.protocol === "http:";
  if (serverUrl !== undefined && serverUrl !== "") {
    try {
      hosts.add(new URL(serverUrl).hostname);
    } catch {
      // An unusable server URL adds no host.
    }
  }
  return (text) => {
    if (typeof text !== "string" || text.length > 2048) return null;
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    const okScheme = url.protocol === "https:" || (apiLoopback && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
    if (!okScheme || !hosts.has(url.hostname) || url.username !== "" || url.password !== "") return null;
    return url.href.replaceAll("(", "%28").replaceAll(")", "%29");
  };
}

// ---------------------------------------------------------------------------------------------
// Neutral text

/** One line of printable text of at most `max` characters, with every secret written as `***`. */
export function neutralize(text: string, secrets: readonly string[], max: number = MAX_ERROR_MESSAGE): string {
  let work = text.slice(0, max * 8);
  for (const secret of secrets) if (secret !== "") work = work.split(secret).join("***");
  const out: string[] = [];
  let from = 0;
  for (let i = 0; i < work.length; i++) {
    if (!isResidual(work.charCodeAt(i)) && work.charCodeAt(i) !== 0x0a) continue;
    out.push(work.slice(from, i), " ");
    from = i + 1;
  }
  out.push(work.slice(from));
  const line = out.join("").trim();
  return line.length > max ? `${line.slice(0, max)}...` : line;
}

// ---------------------------------------------------------------------------------------------
// The client

export interface ClientOptions {
  readonly apiUrl: string;
  readonly token: string;
  readonly timeoutMs?: number;
  readonly retryDelayMs?: number;
  /** Replaces the real pause, so a test does not wait. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly fetch?: typeof fetch;
}

export interface RequestOptions {
  readonly query?: Readonly<Record<string, string | number>>;
  readonly body?: unknown;
  /** Statuses other than 2xx that the caller handles itself. */
  readonly accept?: readonly number[];
}

export interface Response {
  readonly status: number;
  readonly json: unknown;
  readonly link: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export class GitHubClient {
  readonly #token: string;
  readonly #base: string;
  readonly #timeoutMs: number;
  readonly #retryDelayMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #fetch: typeof fetch;
  /** Requests made, retries included. Read by tests. */
  requests = 0;

  constructor(options: ClientOptions) {
    if (options.token === "") throw new ActionError("the token input is empty");
    if (/[\r\n]/.test(options.token)) throw new ActionError("the token input holds a line break");
    this.#token = options.token;
    this.#base = validateApiUrl(options.apiUrl);
    this.#timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.#retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
    this.#sleep = options.sleep ?? (async (ms) => {
      await sleepFor(ms);
    });
    this.#fetch = options.fetch ?? fetch;
  }

  /** The message of an error, with the token written as `***`. */
  describe(text: string): string {
    return neutralize(text, [this.#token]);
  }

  /**
   * One call, with at most one retry: of a server error or a network error after a short pause, or
   * of a rate limit that names a `Retry-After` of at most {@link MAX_RETRY_AFTER_SECONDS}. A second
   * failure is the answer.
   */
  async request(method: string, endpoint: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const url = new URL(`${this.#base}${path}`);
    for (const [name, value] of Object.entries(options.query ?? {})) url.searchParams.set(name, String(value));
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= 1;
      let raw: { status: number; text: string; retryAfter: string | null; link: string };
      try {
        raw = await this.#once(method, url, options.body);
      } catch (error) {
        if (error instanceof BoundError) throw new GitHubError(200, endpoint, "the response is larger than the bound");
        if (last) throw new GitHubError(0, endpoint, "the request failed");
        await this.#sleep(this.#retryDelayMs);
        continue;
      }
      if (raw.status >= 500 && !last) {
        await this.#sleep(this.#retryDelayMs);
        continue;
      }
      if ((raw.status === 403 || raw.status === 429) && raw.retryAfter !== null) {
        const seconds = /^\d{1,6}$/.test(raw.retryAfter) ? Number(raw.retryAfter) : Number.POSITIVE_INFINITY;
        if (seconds > MAX_RETRY_AFTER_SECONDS) throw new GitHubError(raw.status, endpoint, "rate limited, and the wait asked for is too long");
        if (!last) {
          await this.#sleep(seconds * 1000);
          continue;
        }
        throw new GitHubError(raw.status, endpoint, "rate limited");
      }
      let json: unknown = null;
      if (raw.text !== "") {
        try {
          json = JSON.parse(raw.text);
        } catch {
          if (raw.status >= 200 && raw.status < 300) throw new GitHubError(raw.status, endpoint, "the response is not JSON");
        }
      }
      if (raw.status >= 200 && raw.status < 300) return { status: raw.status, json, link: raw.link };
      if (options.accept?.includes(raw.status) === true) return { status: raw.status, json, link: raw.link };
      const message = isRecord(json) && typeof json["message"] === "string" ? this.describe(json["message"]) : "";
      throw new GitHubError(raw.status, endpoint, message);
    }
  }

  async #once(method: string, url: URL, body: unknown): Promise<{ status: number; text: string; retryAfter: string | null; link: string }> {
    this.requests++;
    const response = await this.#fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(this.#timeoutMs),
      headers: {
        Authorization: `Bearer ${this.#token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "wasmlock-action",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_RESPONSE_BYTES) throw new BoundError();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (response.body !== null) {
      // Leaving the loop cancels the stream: the rest of an oversized body is never read.
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        bytes += chunk.length;
        if (bytes > MAX_RESPONSE_BYTES) throw new BoundError();
        chunks.push(chunk);
      }
    }
    return { status: response.status, text: Buffer.concat(chunks).toString("utf8"), retryAfter: response.headers.get("retry-after"), link: response.headers.get("link") ?? "" };
  }
}

// ---------------------------------------------------------------------------------------------
// What this code reads of a response

export interface Pull {
  readonly number: number;
  readonly url: string | null;
  readonly state: "open" | "closed";
  readonly title: string;
  readonly body: string;
  readonly merged: boolean;
  readonly headRef: string;
  readonly headRepo: string | null;
}

export interface Issue {
  readonly number: number;
  readonly url: string | null;
  readonly title: string;
  readonly body: string;
  readonly open: boolean;
}

export interface Paged<T> {
  readonly items: T[];
  /** The last page read was full and more may exist: the list is cut at the cap. */
  readonly capped: boolean;
}

const SHA = /^[0-9a-f]{40}$/;

function shape(endpoint: string): never {
  throw new GitHubError(200, endpoint, "the response is not the expected shape");
}

const text = (value: unknown, endpoint: string): string => (typeof value === "string" ? value : shape(endpoint));
const count = (value: unknown, endpoint: string): number => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : shape(endpoint));
const optionalText = (value: unknown, endpoint: string): string => (value === null || value === undefined ? "" : text(value, endpoint));

/** A path of a URL: each segment encoded, the slashes kept. */
export const segments = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

function parsePull(value: unknown, endpoint: string, check: (url: unknown) => string | null): Pull {
  if (!isRecord(value)) return shape(endpoint);
  const head = value["head"];
  if (!isRecord(head)) return shape(endpoint);
  const state = value["state"];
  if (state !== "open" && state !== "closed") return shape(endpoint);
  const repo = head["repo"];
  let headRepo: string | null = null;
  if (isRecord(repo)) headRepo = text(repo["full_name"], endpoint).toLowerCase();
  else if (repo !== null && repo !== undefined) return shape(endpoint);
  const merged = value["merged_at"];
  if (merged !== null && merged !== undefined && typeof merged !== "string") return shape(endpoint);
  return {
    number: count(value["number"], endpoint),
    url: check(value["html_url"]),
    state,
    title: text(value["title"], endpoint),
    body: optionalText(value["body"], endpoint),
    merged: typeof merged === "string",
    headRef: text(head["ref"], endpoint),
    headRepo,
  };
}

function parseIssue(value: unknown, endpoint: string, check: (url: unknown) => string | null): Issue {
  if (!isRecord(value)) return shape(endpoint);
  return { number: count(value["number"], endpoint), url: check(value["html_url"]), title: text(value["title"], endpoint), body: optionalText(value["body"], endpoint), open: value["state"] !== "closed" };
}

/** The repository a run writes to, through a {@link GitHubClient}. Every method names its class of endpoint in errors, never an id. */
export class Repository {
  readonly #client: GitHubClient;
  readonly #root: string;
  readonly #check: (url: unknown) => string | null;
  readonly fullName: string;
  readonly owner: string;

  constructor(client: GitHubClient, name: RepoName, check: (url: unknown) => string | null) {
    this.#client = client;
    this.#root = `/repos/${encodeURIComponent(name.owner)}/${encodeURIComponent(name.repo)}`;
    this.#check = check;
    this.owner = name.owner;
    this.fullName = `${name.owner}/${name.repo}`.toLowerCase();
  }

  async defaultBranch(): Promise<string> {
    const endpoint = "GET repository";
    const { json } = await this.#client.request("GET", endpoint, this.#root);
    return isRecord(json) ? text(json["default_branch"], endpoint) : shape(endpoint);
  }

  /** The commit a branch points at, or null when the branch does not exist. */
  async branchSha(branch: string): Promise<string | null> {
    const endpoint = "GET branch reference";
    const { status, json } = await this.#client.request("GET", endpoint, `${this.#root}/git/ref/heads/${segments(branch)}`, { accept: [404] });
    if (status === 404) return null;
    const object = isRecord(json) ? json["object"] : null;
    const sha = isRecord(object) ? text(object["sha"], endpoint) : shape(endpoint);
    return SHA.test(sha) ? sha : shape(endpoint);
  }

  /** A file of the repository at a ref: its blob SHA and its text. Null when it does not exist. */
  async file(path: string, ref: string): Promise<{ readonly sha: string; readonly text: string } | null> {
    const endpoint = "GET contents";
    const { status, json } = await this.#client.request("GET", endpoint, `${this.#root}/contents/${segments(path)}`, { query: { ref }, accept: [404] });
    if (status === 404) return null;
    if (!isRecord(json) || json["type"] !== "file" || json["encoding"] !== "base64") return shape(endpoint);
    const sha = text(json["sha"], endpoint);
    if (!SHA.test(sha)) return shape(endpoint);
    return { sha, text: Buffer.from(text(json["content"], endpoint), "base64").toString("utf8") };
  }

  /** Creates a branch at a commit. `exists` when GitHub answers 422 because the reference is there already. */
  async createBranch(branch: string, sha: string): Promise<"created" | "exists"> {
    const { status } = await this.#client.request("POST", "POST references", `${this.#root}/git/refs`, { body: { ref: `refs/heads/${branch}`, sha }, accept: [422] });
    return status === 422 ? "exists" : "created";
  }

  /** Writes a file on a branch as one commit (no author fields: the identity of the token is used). Returns the commit SHA. */
  async putFile(path: string, branch: string, message: string, content: string, blobSha: string | null): Promise<string> {
    const endpoint = "PUT contents";
    const body = { message, content: Buffer.from(content, "utf8").toString("base64"), branch, ...(blobSha === null ? {} : { sha: blobSha }) };
    const { json } = await this.#client.request("PUT", endpoint, `${this.#root}/contents/${segments(path)}`, { body });
    const commit = isRecord(json) ? json["commit"] : null;
    return isRecord(commit) ? text(commit["sha"], endpoint) : shape(endpoint);
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.#client.request("DELETE", "DELETE reference", `${this.#root}/git/refs/heads/${segments(branch)}`, { accept: [404, 422] });
  }

  /** The commit messages of the commits `head` has that `base` lacks. `complete` is false when there are more than were read. */
  async commitsAhead(base: string, head: string): Promise<{ readonly messages: string[]; readonly complete: boolean }> {
    const endpoint = "GET compare";
    const messages: string[] = [];
    let total = 0;
    for (let page = 1; page <= 3; page++) {
      const { json } = await this.#client.request("GET", endpoint, `${this.#root}/compare/${segments(base)}...${segments(head)}`, { query: { per_page: PER_PAGE, page } });
      if (!isRecord(json) || !Array.isArray(json["commits"])) return shape(endpoint);
      total = typeof json["total_commits"] === "number" && Number.isSafeInteger(json["total_commits"]) ? json["total_commits"] : shape(endpoint);
      for (const commit of json["commits"] as unknown[]) {
        const inner = isRecord(commit) ? commit["commit"] : null;
        messages.push(isRecord(inner) ? text(inner["message"], endpoint) : shape(endpoint));
      }
      if (messages.length >= total || json["commits"].length === 0) break;
    }
    return { messages, complete: messages.length >= total };
  }

  async #list<T>(endpoint: string, path: string, query: Record<string, string>, parse: (item: unknown) => T | null): Promise<Paged<T>> {
    const items: T[] = [];
    let capped = false;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { json, link } = await this.#client.request("GET", endpoint, path, { query: { ...query, per_page: PER_PAGE, page } });
      if (!Array.isArray(json)) return shape(endpoint);
      for (const item of json as unknown[]) {
        const parsed = parse(item);
        if (parsed !== null) items.push(parsed);
      }
      // GitHub says whether another page exists in the Link header; a full page alone does not mean it.
      const more = /rel="next"/.test(link);
      if (!more) return { items, capped: false };
      capped = page === MAX_PAGES;
    }
    return { items, capped };
  }

  listPulls(query: { readonly state: "open" | "all"; readonly head?: string }): Promise<Paged<Pull>> {
    const endpoint = "GET pulls";
    return this.#list(endpoint, `${this.#root}/pulls`, { state: query.state, ...(query.head === undefined ? {} : { head: query.head }) }, (item) => parsePull(item, endpoint, this.#check));
  }

  async createPull(title: string, head: string, base: string, body: string): Promise<Pull> {
    const endpoint = "POST pulls";
    const { json } = await this.#client.request("POST", endpoint, `${this.#root}/pulls`, { body: { title, head, base, body, draft: false } });
    return parsePull(json, endpoint, this.#check);
  }

  async updatePull(number: number, change: { readonly title?: string; readonly body?: string; readonly state?: "closed" }): Promise<void> {
    await this.#client.request("PATCH", "PATCH pull", `${this.#root}/pulls/${String(number)}`, { body: change });
  }

  async addLabels(number: number, labels: readonly string[]): Promise<void> {
    await this.#client.request("POST", "POST labels", `${this.#root}/issues/${String(number)}/labels`, { body: { labels } });
  }

  async comment(number: number, body: string): Promise<void> {
    await this.#client.request("POST", "POST comment", `${this.#root}/issues/${String(number)}/comments`, { body: { body } });
  }

  async labelExists(name: string): Promise<boolean> {
    const { status } = await this.#client.request("GET", "GET label", `${this.#root}/labels/${encodeURIComponent(name)}`, { accept: [404] });
    return status !== 404;
  }

  async createLabel(name: string, color: string, description: string): Promise<void> {
    await this.#client.request("POST", "POST label", `${this.#root}/labels`, { body: { name, color, description }, accept: [422] });
  }

  /** The issues, open or all, optionally only those with a label. Pull requests, which the issues endpoint also lists, are left out. */
  listIssues(label: string | null, state: "open" | "all"): Promise<Paged<Issue>> {
    const endpoint = "GET issues";
    return this.#list(endpoint, `${this.#root}/issues`, { state, ...(label === null ? {} : { labels: label }) }, (item) => (isRecord(item) && "pull_request" in item ? null : parseIssue(item, endpoint, this.#check)));
  }

  async createIssue(title: string, body: string, labels: readonly string[]): Promise<Issue> {
    const endpoint = "POST issues";
    const { json } = await this.#client.request("POST", endpoint, `${this.#root}/issues`, { body: { title, body, ...(labels.length === 0 ? {} : { labels }) } });
    return parseIssue(json, endpoint, this.#check);
  }

  async updateIssue(number: number, change: { readonly body?: string; readonly closed?: true }): Promise<void> {
    const body = { ...(change.body === undefined ? {} : { body: change.body }), ...(change.closed === undefined ? {} : { state: "closed", state_reason: "completed" }) };
    await this.#client.request("PATCH", "PATCH issue", `${this.#root}/issues/${String(number)}`, { body });
  }

  /** A message of an error of this repository, safe to print. */
  describe(error: unknown): string {
    return error instanceof GitHubError ? this.#client.describe(error.message) : "an unexpected error";
  }
}
