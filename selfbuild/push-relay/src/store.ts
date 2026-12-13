// JSON state file: registered devices and published thread rows. Written atomically, mode 0600.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { DeviceTarget } from "./delivery.ts";
import type { RelayAgentActivityState } from "./official.ts";

const VERSION = 1;

export class Store {
  readonly #file: string | null;
  #timer: NodeJS.Timeout | null = null;
  readonly devices = new Map<string, DeviceTarget>();
  readonly rows = new Map<string, RelayAgentActivityState>();

  constructor(file: string | null) {
    this.#file = file;
    if (!file || !NodeFS.existsSync(file)) return;
    const parsed = JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
      readonly version?: number;
      readonly devices?: ReadonlyArray<DeviceTarget>;
      readonly rows?: ReadonlyArray<RelayAgentActivityState>;
    };
    if (parsed.version !== VERSION) return;
    for (const device of parsed.devices ?? []) this.devices.set(device.deviceId, device);
    for (const row of parsed.rows ?? []) this.rows.set(row.threadId, row);
  }

  save(): void {
    if (!this.#file || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.flush();
    }, 200);
    this.#timer.unref();
  }

  flush(): void {
    if (!this.#file) return;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const directory = NodePath.dirname(this.#file);
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.#file}.${process.pid}.tmp`;
    NodeFS.writeFileSync(
      temporary,
      JSON.stringify({
        version: VERSION,
        devices: [...this.devices.values()],
        rows: [...this.rows.values()],
      }),
      { mode: 0o600 },
    );
    NodeFS.renameSync(temporary, this.#file);
  }
}
