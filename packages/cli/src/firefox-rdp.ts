import net from "node:net";

/**
 * Minimal Firefox Remote Debugging Protocol (RDP) client.
 *
 * Meadow only needs three requests (`getRoot`, `listAddons`, `installTemporaryAddon`), so this
 * deliberately speaks the plain JSON packet framing (`<byte-length>:<json>`) over a Unix domain
 * socket and nothing else. It never listens on, or connects to, a TCP port.
 */

export interface RdpAddon {
  id: string;
  name?: string;
  temporarilyInstalled?: boolean;
}

interface PendingRequest {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const MAX_PACKET_BYTES = 16 * 1024 * 1024;

export class FirefoxRdpClient {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly pending = new Map<string, PendingRequest[]>();
  private closedError: Error | undefined;

  private constructor(private readonly socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (err) => this.fail(err));
    socket.on("close", () => this.fail(new Error("Firefox closed the debugger connection")));
  }

  /** Connects to a Firefox debugger Unix socket and waits for the root actor greeting. */
  static connect(socketPath: string, timeoutMs = 5000): Promise<FirefoxRdpClient> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: socketPath });
      const client = new FirefoxRdpClient(socket);
      const timer = setTimeout(() => {
        client.close();
        reject(new Error(`Timed out waiting for the Firefox debugger greeting on ${socketPath}`));
      }, timeoutMs);
      // The greeting is an unsolicited packet from "root"; register it like a normal reply.
      client.enqueue("root", {
        resolve: () => {
          clearTimeout(timer);
          resolve(client);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer
      });
    });
  }

  async getRoot(): Promise<{ addonsActor: string }> {
    const root = await this.request("root", "getRoot");
    if (typeof root.addonsActor !== "string") {
      throw new Error("Firefox debugger did not expose an add-ons actor");
    }
    return { addonsActor: root.addonsActor };
  }

  async listAddons(): Promise<RdpAddon[]> {
    const res = await this.request("root", "listAddons");
    const addons = Array.isArray(res.addons) ? (res.addons as Record<string, unknown>[]) : [];
    return addons
      .filter((a) => typeof a.id === "string")
      .map((a) => ({
        id: a.id as string,
        name: typeof a.name === "string" ? a.name : undefined,
        temporarilyInstalled: a.temporarilyInstalled === true
      }));
  }

  /** Installs (or, if the same add-on ID is already loaded, reloads) a temporary add-on. */
  async installTemporaryAddon(addonPath: string): Promise<{ id: string }> {
    const { addonsActor } = await this.getRoot();
    const res = await this.request(addonsActor, "installTemporaryAddon", { addonPath }, 30_000);
    const addon = res.addon as { id?: unknown } | undefined;
    if (!addon || typeof addon.id !== "string") {
      throw new Error("Firefox did not confirm the temporary add-on installation");
    }
    return { id: addon.id };
  }

  close(): void {
    this.fail(new Error("Debugger connection closed"));
    this.socket.destroy();
  }

  private request(
    to: string,
    type: string,
    extra: Record<string, unknown> = {},
    timeoutMs = 10_000
  ): Promise<Record<string, unknown>> {
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise((resolve, reject) => {
      const entry: PendingRequest = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.dequeue(to, entry);
          reject(new Error(`Firefox debugger request "${type}" timed out`));
        }, timeoutMs)
      };
      this.enqueue(to, entry);
      const json = Buffer.from(JSON.stringify({ to, type, ...extra }), "utf8");
      this.socket.write(Buffer.concat([Buffer.from(`${json.length}:`, "ascii"), json]));
    });
  }

  private enqueue(actor: string, entry: PendingRequest): void {
    const queue = this.pending.get(actor);
    if (queue) {
      queue.push(entry);
    } else {
      this.pending.set(actor, [entry]);
    }
  }

  private dequeue(actor: string, entry: PendingRequest): void {
    const queue = this.pending.get(actor);
    if (!queue) return;
    const idx = queue.indexOf(entry);
    if (idx >= 0) queue.splice(idx, 1);
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const sep = this.buffer.indexOf(0x3a); // ":"
      if (sep < 0) {
        if (this.buffer.length > 32) this.protocolError("missing packet length prefix");
        return;
      }
      const header = this.buffer.subarray(0, sep).toString("ascii");
      if (!/^\d+$/.test(header)) {
        // Bulk packets ("bulk <actor> <type> <length>:") are never requested by this client.
        this.protocolError(`unsupported packet header "${header.slice(0, 40)}"`);
        return;
      }
      const length = Number(header);
      if (length > MAX_PACKET_BYTES) {
        this.protocolError("packet exceeds size limit");
        return;
      }
      if (this.buffer.length < sep + 1 + length) return;
      const body = this.buffer.subarray(sep + 1, sep + 1 + length).toString("utf8");
      this.buffer = this.buffer.subarray(sep + 1 + length);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(body) as Record<string, unknown>;
      } catch {
        this.protocolError("packet is not valid JSON");
        return;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    const from = typeof msg.from === "string" ? msg.from : undefined;
    if (!from) return;
    const isError = typeof msg.error === "string";
    // Replies carry no `type`; unsolicited events (tabListChanged, addonListChanged, …) do.
    if (!isError && typeof msg.type === "string") return;
    const entry = this.pending.get(from)?.shift();
    if (!entry) return;
    clearTimeout(entry.timer);
    if (isError) {
      const detail = typeof msg.message === "string" ? `: ${msg.message}` : "";
      entry.reject(new Error(`Firefox debugger error (${String(msg.error)})${detail}`));
    } else {
      entry.resolve(msg);
    }
  }

  private protocolError(reason: string): void {
    this.fail(new Error(`Firefox debugger protocol error: ${reason}`));
    this.socket.destroy();
  }

  private fail(err: Error): void {
    if (!this.closedError) this.closedError = err;
    for (const queue of this.pending.values()) {
      for (const entry of queue) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
    }
    this.pending.clear();
  }
}
