import { createSolanaRpc } from "@solana/kit";
import type { Connection, MarketFeed, Random, Snapshot } from "@volgarden/application";
import { fetchAccount, marketView, readMarket } from "./accounts";
import type { GardenConfig, GardenRpc } from "./config";
import { systemRandom } from "./runtime";

export interface SocketHandlers {
  open(): void;
  message(data: unknown): void;
  drop(): void;
}
type Connect = (
  url: string,
  handlers: SocketHandlers,
) => { send(message: string): void; close(): void };
const connect: Connect = (url, handlers) => {
  const socket = new WebSocket(url);
  socket.onopen = handlers.open;
  socket.onmessage = (event) => handlers.message(event.data);
  socket.onclose = socket.onerror = handlers.drop;
  return socket;
};

export class SolanaMarketFeed implements MarketFeed {
  constructor(
    private readonly c: GardenConfig,
    private readonly rpc: GardenRpc = createSolanaRpc(c.rollupRpc),
    private readonly dial: Connect = connect,
    private readonly random: Random = systemRandom,
  ) {}
  async snapshot(signal?: AbortSignal): Promise<Snapshot> {
    const { value, context } = await fetchAccount(this.rpc, this.c.market, "processed", signal);
    return { market: marketView(readMarket(this.c, value)), slot: context.slot };
  }
  subscribe(onSnapshot: (snapshot: Snapshot) => void, onStatus: (status: Connection) => void) {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let disconnect = () => {};
    let lastSlot = -1n;
    let lastLiveSlot = -1n;
    let delay = 250;
    let request = 0;
    const start = () => {
      if (stopped) return;
      const id = ++request;
      const controller = new AbortController();
      let socket: ReturnType<Connect> | undefined;
      let subscription: number | undefined;
      let online = false;
      let timer: ReturnType<typeof setTimeout>;
      const close = () => {
        clearTimeout(timer);
        controller.abort();
        socket?.close();
      };
      disconnect = close;
      const drop = () => {
        if (stopped || controller.signal.aborted) return;
        close();
        retry = setTimeout(start, Math.round(delay * (0.75 + 0.5 * this.random.next())));
        delay = Math.min(10000, delay * 2);
        onStatus("reconnecting");
      };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(drop, 3000);
      };
      const deliver = (snapshot: Snapshot, live: boolean) => {
        if (
          stopped ||
          controller.signal.aborted ||
          snapshot.slot < lastSlot ||
          (!live && snapshot.slot === lastLiveSlot)
        )
          return;
        lastSlot = snapshot.slot;
        if (live) {
          lastLiveSlot = snapshot.slot;
          arm();
          delay = 250;
        }
        if (!online) {
          online = true;
          onStatus("online");
        }
        if (!stopped) onSnapshot(snapshot);
      };
      const message = (raw: unknown) => {
        if (stopped || controller.signal.aborted || typeof raw !== "string") return;
        let snapshot: Snapshot;
        try {
          const frame = JSON.parse(raw);
          if (frame.jsonrpc !== "2.0") return;
          if (frame.id === id) {
            if (frame.error) return drop();
            if (subscription !== undefined || !Number.isSafeInteger(frame.result)) return;
            subscription = frame.result;
            // Subscribe first so a racing HTTP read cannot create a hole.
            void this.snapshot(controller.signal).then(
              (s) => deliver(s, false),
              () => {
                // A notification may already have supplied a newer snapshot.
                if (!online) drop();
              },
            );
            return;
          }
          if (
            subscription === undefined ||
            frame.method !== "accountNotification" ||
            frame.params.subscription !== subscription
          )
            return;
          const { context, value } = frame.params.result;
          if (!Number.isSafeInteger(context.slot) || context.slot < 0) return;
          snapshot = { slot: BigInt(context.slot), market: marketView(readMarket(this.c, value)) };
        } catch {
          return;
        }
        deliver(snapshot, true);
      };
      arm();
      try {
        socket = this.dial(this.c.rollupWs, {
          message,
          drop,
          open: () => {
            if (controller.signal.aborted) return;
            try {
              socket?.send(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  method: "accountSubscribe",
                  params: [this.c.market, { encoding: "base64", commitment: "processed" }],
                }),
              );
            } catch {
              drop();
            }
          },
        });
      } catch {
        drop();
      }
    };
    onStatus("connecting");
    start();
    return () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(retry);
      disconnect();
      onStatus("closed");
    };
  }
}
