// Read-only client of the local t3 server: environment id and the thread shell snapshot.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { ORCHESTRATION_PROTOCOL_HEADER, ORCHESTRATION_PROTOCOL_VERSION_TEXT } from "./official.ts";
import { decodeShellSnapshot, type ShellSnapshot } from "./shell.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const REQUEST_TIMEOUT_MS = 8_000;

/** Lets the relay issue its own orchestration:read session with the t3 CLI. */
export interface T3SessionMint {
  readonly bin: string;
  readonly baseDir?: string | undefined;
  readonly ttl?: string | undefined;
}

export class T3Client {
  readonly #origin: string;
  readonly #tokenFile: string;
  readonly #mint: T3SessionMint | null;
  #token: string | null = null;
  #environmentId: string | null = null;

  constructor(options: {
    readonly origin: string;
    readonly tokenFile: string;
    readonly mint?: T3SessionMint | null;
  }) {
    this.#origin = options.origin.replace(/\/+$/, "");
    this.#tokenFile = options.tokenFile;
    this.#mint = options.mint ?? null;
  }

  #get(pathname: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${this.#origin}${pathname}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  async environmentId(): Promise<string> {
    if (this.#environmentId) return this.#environmentId;
    const response = await this.#get("/.well-known/t3/environment");
    if (!response.ok) throw new Error(`environment descriptor: HTTP ${response.status}`);
    const descriptor = (await response.json()) as { readonly environmentId?: unknown };
    if (typeof descriptor.environmentId !== "string") {
      throw new Error("environment descriptor: no id");
    }
    this.#environmentId = descriptor.environmentId;
    return this.#environmentId;
  }

  #readToken(): string | null {
    if (this.#token) return this.#token;
    if (NodeFS.existsSync(this.#tokenFile)) {
      const token = NodeFS.readFileSync(this.#tokenFile, "utf8").trim();
      if (token) this.#token = token;
    }
    return this.#token;
  }

  async #mintToken(): Promise<string> {
    const mint = this.#mint;
    if (!mint) {
      throw new Error("t3 session token missing or rejected, and minting is not configured");
    }
    const args = [
      "auth",
      "session",
      "issue",
      "--scope",
      "orchestration:read",
      "--ttl",
      mint.ttl ?? "365d",
      "--label",
      "t3-push-relay",
      "--token-only",
      ...(mint.baseDir ? ["--base-dir", mint.baseDir] : []),
    ];
    const { stdout } = await execFileAsync(mint.bin, args, { timeout: 60_000 });
    const token = stdout.trim().split(/\s+/).pop() ?? "";
    if (!token) throw new Error("t3 auth session issue printed no token");
    NodeFS.mkdirSync(NodePath.dirname(this.#tokenFile), { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(this.#tokenFile, `${token}\n`, { mode: 0o600 });
    this.#token = token;
    return token;
  }

  async shell(): Promise<ShellSnapshot> {
    let token = this.#readToken() ?? (await this.#mintToken());
    for (let attempt = 0; ; attempt++) {
      const response = await this.#get("/api/orchestration/shell?omitIdleSubagents=1", {
        authorization: `Bearer ${token}`,
        [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
      });
      if (response.status === 401 && attempt === 0 && this.#mint) {
        this.#token = null;
        token = await this.#mintToken();
        continue;
      }
      if (!response.ok) throw new Error(`shell snapshot: HTTP ${response.status}`);
      const snapshot = (await response.json()) as { readonly threads?: unknown };
      if (!Array.isArray(snapshot.threads)) throw new Error("shell snapshot: unexpected shape");
      return decodeShellSnapshot(snapshot);
    }
  }
}
