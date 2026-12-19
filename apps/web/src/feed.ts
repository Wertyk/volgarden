import type { Connection, Snapshot } from "@volgarden/application";
import { type MarketView, type PlayerView, SEASON_SECONDS } from "@volgarden/domain";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { compose, recorded } from "./composition";
import { type Observation, observe } from "./model";
import type { Device, Session } from "./session";

// Let the keeper go first. Only fresh rollup time can establish that the grace
// period elapsed. The browser never retries a request already in the draw.
export function useBell(session?: Session, device?: Device, market?: MarketView) {
  const due =
    market?.phase === "live" &&
    market.bellRequestedAt === 0n &&
    market.lastAt >= market.openedAt + SEASON_SECONDS + 5n
      ? market.seasonId
      : undefined;
  useEffect(() => {
    if (!device || !session || session.mode === "recorded" || due === undefined) return;
    const key = `vg:bell:${session.market}`;
    let cancelled = false;
    const claim = async () => {
      if (cancelled || BigInt(localStorage.getItem(key) ?? "-1") >= due) return;
      // Record the attempt before sending, even if confirmation is lost.
      localStorage.setItem(key, String(due));
      await device.game.actions.ringBell();
    };
    const attempt = navigator.locks ? navigator.locks.request(key, claim) : claim();
    void attempt.catch(() => {
      // Another visitor or the keeper may already have rung.
    });
    return () => {
      cancelled = true;
    };
  }, [session, device, due]);
}

interface Page {
  session?: Session;
  observation?: Observation;
  now?: bigint;
  refresh?: () => Promise<void>;
  players: PlayerView[];
  age: number;
  frozen: boolean;
  unavailable: boolean;
  scanFailed: boolean;
}
const initial: Page = { age: 0, frozen: false, unavailable: false, players: [], scanFailed: false };
export function useFeed() {
  const tape = useRef<Observation | undefined>(undefined);
  const [page, setPage] = useState(initial);
  useLayoutEffect(() => {
    let closed = false;
    let current: Session | undefined;
    let status: Connection = "connecting";
    let received = 0;
    let lastSlot = -1n;
    let chainNow: bigint | undefined;
    let players: PlayerView[] = [];
    let scanFailed = false;
    let polling = false;
    let lastPoll = 0;
    let unsubscribe = () => {};
    let timer: ReturnType<typeof setTimeout>;
    let dirty = false;
    const scan = async (session: Session) => {
      if (polling || status !== "online" || !tape.current) return;
      const season = tape.current.market.seasonId;
      if (tape.current.market.phase === "idle" && players.length) return;
      lastPoll = Date.now();
      polling = true;
      try {
        const list = await session.positions();
        if (
          !closed &&
          current === session &&
          season === tape.current?.market.seasonId &&
          status === "online"
        ) {
          if (tape.current.market.phase !== "idle" || !players.length) players = list;
          scanFailed = false;
          dirty = true;
        }
      } catch {
        scanFailed = true;
        dirty = true;
      } finally {
        polling = false;
      }
    };
    const update = () => {
      if (!current || !tape.current) return;
      const now = Date.now();
      const frozen =
        current.mode !== "recorded" && !!received && (status !== "online" || now - received > 3500);
      const age = Math.max(0, Math.floor((now - received) / 1000));
      if (frozen && chainNow !== undefined) {
        setPage((last) => (last.frozen && last.age === age ? last : { ...last, frozen, age }));
        return;
      }
      if (!frozen && now - lastPoll > 1250) void scan(current);
      const market = tape.current.market;
      const reading = current.time.now(market, current.clock);
      if (!dirty && !frozen && reading === chainNow) return;
      chainNow = reading;
      dirty = false;
      setPage({
        ...initial,
        session: current,
        now: chainNow,
        refresh,
        observation: tape.current,
        players,
        frozen,
        scanFailed,
        age,
      });
    };
    const interval = setInterval(update, 250);
    const deliver = ({ market, slot }: Snapshot) => {
      if (closed || !current || (current.mode !== "recorded" && slot < lastSlot)) return;
      if (tape.current && status !== "online") return;
      lastSlot = slot;
      current.time.now(market, current.clock);
      const last = tape.current?.market;
      if (
        last &&
        (market.seasonId !== last.seasonId || market.seasonSamples < last.seasonSamples)
      ) {
        players = [];
        lastPoll = 0;
      }
      // Re-reading an unchanged snapshot on reconnect does not make it newer.
      if (
        !last ||
        last.lastAt !== market.lastAt ||
        last.meter.staleTicks !== market.meter.staleTicks ||
        last.meter.samples !== market.meter.samples ||
        last.phase !== market.phase ||
        last.seasonId !== market.seasonId
      )
        received = Date.now();
      else if (current.mode !== "recorded" && Date.now() - received > 3500) return;
      tape.current = observe(tape.current, market);
      dirty = true;
      clearTimeout(timer);
    };
    const refresh = async () => {
      const session = current;
      if (!session) return;
      const snapshot = await session.feed.snapshot();
      if (closed || current !== session) return;
      deliver(snapshot);
      update();
    };
    const attach = (session: Session) => {
      if (closed) {
        session.close();
        return;
      }
      current = session;
      unsubscribe = session.feed.subscribe(
        (snapshot) => {
          if (current === session) deliver(snapshot);
        },
        (value) => {
          if (current !== session) return;
          status = value;
          dirty = true;
        },
      );
    };
    const fallback = async (reason?: unknown) => {
      if (closed || received) return;
      unsubscribe();
      current?.close();
      current = undefined;
      try {
        if (
          import.meta.env.DEV &&
          reason instanceof Error &&
          reason.message === "Devnet unavailable"
        )
          throw reason;
        attach(await recorded());
      } catch {
        if (!closed) setPage({ ...initial, unavailable: true });
      }
    };
    void compose().then((session) => {
      if (!closed && session.mode === "live") timer = setTimeout(fallback, 8500);
      attach(session);
    }, fallback);
    return () => {
      closed = true;
      clearInterval(interval);
      clearTimeout(timer);
      unsubscribe();
      current?.close();
    };
  }, []);
  return { ...page, tape };
}
