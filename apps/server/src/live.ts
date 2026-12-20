interface Client {
  write(data: Uint8Array): void;
  close(): void;
}
const encode = new TextEncoder();
export class Live {
  private clients = new Set<Client>();
  private timer?: ReturnType<typeof setInterval>;
  constructor(
    private count: (n: number) => void,
    readonly bots: () => { name: string; owner: string }[],
    readonly botsReady = () => true,
  ) {}
  private emit(event: string, data: unknown, target?: Client) {
    const frame = encode.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    if (target) target.write(frame);
    else for (const client of this.clients) client.write(frame);
  }
  changed(target?: Client) {
    this.emit("bots", this.bots(), target);
    this.emit("botsReady", this.botsReady(), target);
  }
  private update() {
    this.count(this.clients.size);
    this.emit("visitors", this.clients.size);
    if (!this.clients.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
  open(signal: AbortSignal) {
    let cancel = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const client: Client = {
          write: (data) => {
            if ((controller.desiredSize ?? 0) < -32) queueMicrotask(client.close);
            else controller.enqueue(data);
          },
          close: () => {
            if (this.clients.has(client)) {
              cancel();
              controller.close();
            }
          },
        };
        cancel = () => {
          if (!this.clients.delete(client)) return;
          signal.removeEventListener("abort", client.close);
          this.update();
        };
        if (signal.aborted) {
          controller.close();
          return;
        }
        signal.addEventListener("abort", client.close, { once: true });
        this.clients.add(client);
        this.update();
        this.changed(client);
        this.timer ??= setInterval(() => this.emit("heartbeat", Date.now()), 15000);
      },
      cancel: () => cancel(),
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  }
  close() {
    for (const client of [...this.clients]) client.close();
  }
}
