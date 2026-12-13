// Read-only client of the local t3 server: environment id and the thread shell snapshot.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const ORCHESTRATION_PROTOCOL_HEADER = "x-t3-orchestration-protocol";
const ORCHESTRATION_PROTOCOL_VERSION = "2";
const REQUEST_TIMEOUT_MS = 8_000;

export class T3Client {
  #origin;
  #tokenFile;
  #mint;
  #token = null;
  #environmentId = null;

  /** mint: { bin, baseDir?, ttl } lets the relay issue its own orchestration:read session, or null. */
  constructor({ origin, tokenFile, mint = null }) {
    this.#origin = origin.replace(/\/+$/, "");
    this.#tokenFile = tokenFile;
    this.#mint = mint;
  }

  async #get(pathname, headers = {}) {
    return fetch(`${this.#origin}${pathname}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  async environmentId() {
    if (this.#environmentId) return this.#environmentId;
    const response = await this.#get("/.well-known/t3/environment");
    if (!response.ok) throw new Error(`environment descriptor: HTTP ${response.status}`);
    const descriptor = await response.json();
    if (typeof descriptor.environmentId !== "string")
      throw new Error("environment descriptor: no id");
    this.#environmentId = descriptor.environmentId;
    return this.#environmentId;
  }

  #readToken() {
    if (this.#token) return this.#token;
    if (this.#tokenFile && NodeFS.existsSync(this.#tokenFile)) {
      const token = NodeFS.readFileSync(this.#tokenFile, "utf8").trim();
      if (token) this.#token = token;
    }
    return this.#token;
  }

  async #mintToken() {
    if (!this.#mint)
      throw new Error("t3 session token missing or rejected, and minting is not configured");
    const args = [
      "auth",
      "session",
      "issue",
      "--scope",
      "orchestration:read",
      "--ttl",
      this.#mint.ttl ?? "365d",
      "--label",
      "t3-push-relay",
      "--token-only",
      ...(this.#mint.baseDir ? ["--base-dir", this.#mint.baseDir] : []),
    ];
    const { stdout } = await execFileAsync(this.#mint.bin, args, { timeout: 60_000 });
    const token = stdout.trim().split(/\s+/).pop() ?? "";
    if (!token) throw new Error("t3 auth session issue printed no token");
    NodeFS.mkdirSync(NodePath.dirname(this.#tokenFile), { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(this.#tokenFile, `${token}\n`, { mode: 0o600 });
    this.#token = token;
    return token;
  }

  async shell() {
    let token = this.#readToken() ?? (await this.#mintToken());
    for (let attempt = 0; ; attempt++) {
      const response = await this.#get("/api/orchestration/shell?omitIdleSubagents=1", {
        authorization: `Bearer ${token}`,
        [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION,
      });
      if (response.status === 401 && attempt === 0 && this.#mint) {
        this.#token = null;
        token = await this.#mintToken();
        continue;
      }
      if (!response.ok) throw new Error(`shell snapshot: HTTP ${response.status}`);
      const snapshot = await response.json();
      if (!Array.isArray(snapshot.threads)) throw new Error("shell snapshot: unexpected shape");
      return snapshot;
    }
  }
}
