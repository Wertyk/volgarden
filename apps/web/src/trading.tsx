import { type Leaderboard, refusalMessage } from "@volgarden/application";
import { hasPosition, type MarketView, SHARE } from "@volgarden/domain";
import { useEffect, useRef, useState } from "react";
import { type Account, stages } from "./account";
import { SideIcon } from "./etchings";
import { amountOf, card, format, holding, names, plate, sides, signed } from "./model";
import type { Session } from "./session";

export function Trade({
  m,
  account,
  disabled,
  hint,
  useHint,
}: {
  m?: MarketView;
  account: Account;
  disabled: boolean;
  hint: boolean;
  useHint: () => void;
}) {
  const [amount, setAmount] = useState<number | "Max">(10);
  const { player, ready, pending, busy, trade } = account;
  const vm = m && plate(m);
  const stake = amount === "Max" ? (player?.balance ?? 1000n * SHARE) : BigInt(amount) * SHARE;
  const block = disabled || !vm?.canTrade || !!busy || pending;
  const orders = sides.map((side) => ({ side, quote: m && card(m, player, side, stake) }));
  const unavailable = orders.find((order) => order.quote?.reason)?.quote?.reason;
  const position = m && player && hasPosition(player) ? holding(m, player) : null;
  return (
    <section className="trade" aria-label="Trade DEW">
      {vm && !vm.canTrade ? (
        <p className="closed">
          {vm.phase === "warmingUp"
            ? `The first season needs ${vm.secondsLeft} more seconds of fresh prices.`
            : vm.phase === "locked" && vm.secondsLeft
              ? `Trading closed. ${vm.secondsLeft}s to the draw. Trade again after the result.`
              : "Drawing the bell from seconds 90–119. Trade again after the result."}
        </p>
      ) : (
        <div className="stake">
          <span>
            Stake <b>DEW</b>
          </span>
          {([10, 50, 250, "Max"] as const).map((n) => (
            <button
              type="button"
              key={n}
              aria-pressed={amount === n}
              onClick={() => {
                setAmount(n);
                useHint();
              }}
            >
              {n}
            </button>
          ))}
        </div>
      )}
      <div className="orders">
        {orders.map(({ side, quote }) => (
          <button
            type="button"
            key={side}
            className={`order ${side}`}
            disabled={block || !ready || !!quote?.reason}
            onClick={() => {
              useHint();
              if (vm) void trade({ kind: "buy", amount: stake, side }, vm.season);
            }}
          >
            <SideIcon storm={side === "storm"} />
            <span className="bet">
              <span>
                {side === "storm" ? "It will shake" : "It will settle"} <i>—</i>{" "}
                <b>{names[side]}</b>
              </span>
              <small className={vm?.result ? "nextSeason" : undefined}>
                {!vm?.canTrade ? (
                  "Trading paused"
                ) : vm.phase === "idle" && vm.result ? (
                  <>
                    Your next buy opens season {vm.season.toString()}
                    {quote && !quote.reason && (
                      <span className="nextQuote"> Pays up to {format(quote.out)} DEW</span>
                    )}
                  </>
                ) : quote && !quote.reason ? (
                  <>
                    Pays up to {format(quote.out)} DEW
                    {quote.atBell !== null && <span> {format(quote.atBell)} if it ended now</span>}
                  </>
                ) : (
                  "Quote unavailable"
                )}
              </small>
            </span>
            <strong title={quote ? format(quote.price, 6) : undefined}>
              {quote?.label ?? "—"}
            </strong>
          </button>
        ))}
      </div>
      {position && vm && (
        <div className="holding">
          <b>
            {position.settled ? "Payout" : "Your position"} · {format(position.value)} DEW
          </b>
          <span>P&amp;L {signed(position.profit)}</span>
          {position.sells.map(({ side, quote, shares }) => (
            <div key={side}>
              {format(shares)} {names[side]}
              {vm.phase === "trading" &&
                !position.settled &&
                (quote.ok ? (
                  <button
                    type="button"
                    disabled={block}
                    onClick={() => trade({ kind: "sell", side, amount: shares }, vm.season)}
                  >
                    Sell · {format(quote.out)} DEW
                  </button>
                ) : (
                  refusalMessage(quote.error)
                ))}
            </div>
          ))}
        </div>
      )}
      <div className="tradeNote" aria-live="polite">
        {account.error ? (
          <span role="alert">{account.error}</span>
        ) : (
          busy ||
          account.receipt ||
          (!block && unavailable) ||
          (pending ? (
            "Resume your withdrawal below to trade again."
          ) : !ready && !disabled ? (
            <>
              <button type="button" onClick={account.play}>
                Play for 1,000 DEW
              </button>
              . No wallet needed. Your key lives in this browser only.
            </>
          ) : hint && vm?.canTrade && !disabled ? (
            <button type="button" className="hint" onClick={useHint}>
              Pick one side to buy ×
            </button>
          ) : ready && vm?.canTrade && !disabled ? (
            "One click sends a trade. Prices move with the pool."
          ) : (
            ""
          ))
        )}
      </div>
    </section>
  );
}

export function Withdrawal({ account, disabled }: { account: Account; disabled: boolean }) {
  const { player, device, withdraw, pending, cash, busy } = account;
  const section = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (section.current && pending) section.current.open = true;
  }, [pending]);
  const blocked = player && hasPosition(player);
  return (
    <details id="cash" ref={section}>
      <summary>Take your DEW home</summary>
      <p>
        Collect payouts, exit the rollup, send test DEW to Solana devnet, then rejoin. This browser
        saves each step so you can resume here.
      </p>
      {cash && (
        <p className="cashStatus">
          {pending ? (
            <>
              Step {Object.keys(stages).indexOf(cash.stage) + 1} of 5 · {stages[cash.stage]}
              <br />
              {format(cash.amount, 6)} DEW to {cash.destination}
            </>
          ) : (
            <>
              {format(cash.amount, cash.amount % 10000n ? 6 : 2)} DEW sent to {cash.destination}.
            </>
          )}
        </p>
      )}
      {pending && cash ? (
        <button
          className="primary"
          type="button"
          disabled={!!busy || disabled}
          onClick={() => withdraw(cash)}
        >
          {busy || "Resume withdrawal"}
        </button>
      ) : !device || !player ? (
        <p>Press Play to join first.</p>
      ) : blocked ? (
        <p>Sell your shares or wait for settlement first.</p>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            void withdraw({
              id: crypto.randomUUID(),
              owner: device.owner,
              destination: String(fields.get("destination")).trim(),
              amount: amountOf(String(fields.get("amount"))),
              rejoin: true,
            });
          }}
        >
          <label>
            Solana address
            <input name="destination" required autoComplete="off" spellCheck={false} />
          </label>
          <label>
            DEW amount
            <input
              name="amount"
              required
              inputMode="decimal"
              placeholder={`Available ${format(player.balance, 6)}`}
            />
          </label>
          <p>Check the destination. A confirmed transfer cannot be undone.</p>
          <button type="submit" className="primary" disabled={!!busy || disabled}>
            Send DEW
          </button>
        </form>
      )}
      {account.error && device && <p>{account.error}</p>}
    </details>
  );
}

export function Rankings({
  session,
  m,
  owner,
}: {
  session?: Session;
  m?: MarketView;
  owner?: string;
}) {
  const [total, setTotal] = useState(false);
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Awaited<ReturnType<Leaderboard["run"]>>>();
  const [failed, setFailed] = useState(false);
  const latest = useRef(m);
  useEffect(() => {
    latest.current = m;
  }, [m]);
  useEffect(() => {
    if (!open || !session?.ranks) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const ranks = session.ranks;
    async function load() {
      try {
        if (latest.current) {
          const list = await ranks.run(latest.current);
          if (!stopped) {
            setRows(list);
            setFailed(false);
          }
        }
      } catch {
        if (!stopped) setFailed(true);
      }
      if (!stopped) timer = setTimeout(load, 7000);
    }
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [open, session]);
  const list = total ? rows?.total : rows?.season;
  return (
    <details id="leaderboard" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Leaderboard</summary>
      <div className="tabs">
        <button type="button" aria-pressed={!total} onClick={() => setTotal(false)}>
          Season
        </button>
        <button type="button" aria-pressed={total} onClick={() => setTotal(true)}>
          All-time
        </button>
      </div>
      {!session?.ranks || failed ? (
        <p>Rankings unavailable.</p>
      ) : !list ? (
        <p>Reading player accounts…</p>
      ) : !list.length ? (
        <p>No positions yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Rank</th>
              <th>Player</th>
              <th>P&amp;L · DEW</th>
            </tr>
          </thead>
          <tbody>
            {list.map((p, i) => (
              <tr key={p.owner}>
                <td>{i + 1}</td>
                <td>
                  {p.bot
                    ? `${session.bots.find((b) => b.owner === p.owner)?.name} · bot`
                    : p.owner === owner
                      ? "you"
                      : `${p.owner.slice(0, 8)}…`}
                </td>
                <td>{signed(total ? p.totalPnl : p.seasonPnl)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}
