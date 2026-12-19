import { canCancelCash, type Leaderboard, refusalMessage, retryRead } from "@volgarden/application";
import { hasPosition, type MarketView, SHARE } from "@volgarden/domain";
import { useEffect, useRef, useState } from "react";
import { type Account, stages } from "./account";
import { SideIcon } from "./etchings";
import { explorer } from "./instruments";
import { amountOf, card, format, holding, names, plate, sides, signed } from "./model";
import type { Device, Session, WithdrawalState } from "./session";

export function Trade({
  m,
  now,
  account,
  disabled,
  hint,
  useHint,
}: {
  m?: MarketView;
  now?: bigint;
  account: Account;
  disabled: boolean;
  hint: boolean;
  useHint: () => void;
}) {
  const [amount, setAmount] = useState<number | "Max">(10);
  const { player, ready, pending, busy, trade, receipt } = account;
  const vm = m && plate(m, now);
  const stake = amount === "Max" ? (account.available ?? 1000n * SHARE) : BigInt(amount) * SHARE;
  const block = disabled || !vm?.canTrade || !!busy || pending;
  const orders = sides.map((side) => ({ side, quote: m && card(m, player, side, stake, now) }));
  const unavailable = orders.find((order) => order.quote?.reason)?.quote?.reason;
  const position = m && player && hasPosition(player) ? holding(m, player, now) : null;
  return (
    <section className="trade" aria-label="Trade DEW">
      {vm && !vm.canTrade ? (
        <p className="closed">
          {vm.voided
            ? "Trading closed. Trade again after settlement."
            : vm.phase === "warmingUp"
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
              disabled={disabled || !!account.restart}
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
              if (vm && quote)
                void trade({ kind: "buy", amount: stake, side }, vm.season, quote.out);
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
                    Opens season {vm.season.toString()}
                    {quote && !quote.reason && (
                      <span className="nextQuote"> pays up to {format(quote.out)}&nbsp;DEW</span>
                    )}
                  </>
                ) : vm.voided && quote && !quote.reason && quote.atBell !== null ? (
                  `Pays ${format(quote.atBell)}\u00a0DEW`
                ) : quote && !quote.reason ? (
                  <>
                    Pays up to {format(quote.out)}&nbsp;DEW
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
            {position.settled
              ? `Season ${player?.seasonId} payout`
              : position.fixed
                ? "At settlement"
                : position.pool
                  ? "Your position at pool price"
                  : "Your position"}{" "}
            · {format(position.value)}&nbsp;DEW
          </b>
          <span>P&amp;L {signed(position.profit)}</span>
          {position.sells.map(({ side, quote, shares }) => (
            <div key={side}>
              {format(shares)}&nbsp;{names[side]}
              {vm.phase === "trading" &&
                !position.settled &&
                (quote.ok ? (
                  <button
                    type="button"
                    aria-label={`Sell · ${format(shares)} ${names[side]} shares for ${format(quote.out)} DEW`}
                    disabled={block}
                    onClick={() =>
                      trade({ kind: "sell", side, amount: shares }, vm.season, quote.out)
                    }
                  >
                    Sell · {format(quote.out)}&nbsp;DEW
                  </button>
                ) : (
                  refusalMessage(quote.error)
                ))}
            </div>
          ))}
        </div>
      )}
      <div className="tradeNote" aria-live="polite">
        {account.restart ? (
          <>
            <button
              type="button"
              className="primary"
              disabled={disabled || !!busy}
              onClick={account.restart}
            >
              Start again with a new player · +1,000 DEW
            </button>
            {account.error && <span role="alert">{account.error}</span>}
          </>
        ) : pending ? (
          account.error ? (
            <a href="#cash">
              {account.retrying ? "Checking withdrawal" : "Withdrawal needs attention"} ↓
            </a>
          ) : (
            busy || "Checking withdrawal…"
          )
        ) : account.error ? (
          <span role="alert">{account.error}</span>
        ) : (
          busy ||
          (receipt && receipt.seasonId === vm?.season && receipt.text) ||
          (!block && unavailable) ||
          (!ready && !disabled ? (
            <>
              <button type="button" onClick={account.play}>
                Play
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

function CashDetails({ cash, sent }: { cash: WithdrawalState; sent: boolean }) {
  const { amount, destination } = cash;
  return (
    <>
      {format(amount, amount % 10000n ? 6 : 2)}&nbsp;DEW {sent && "sent "}to{" "}
      <a
        className="destination"
        href={explorer(destination)}
        target="_blank"
        rel="noreferrer"
        aria-label={destination}
        title={destination}
      >
        {destination.slice(0, 4)}…{destination.slice(-3)}
      </a>
    </>
  );
}

function Payment({ cash, device }: { cash: WithdrawalState; device: Device }) {
  const [signature, setSignature] = useState(
    cash.payment?.startsWith("sponsored:") ? undefined : cash.payment,
  );
  useEffect(() => {
    const { findPayment } = device;
    if (signature || !findPayment) return;
    let cancelled = false;
    void retryRead(device.game.clock, () => findPayment(cash))
      .then((value) => {
        if (!cancelled) setSignature(value);
      })
      .catch(() => {
        // A receipt lookup must never interrupt the return or resend funds.
      });
    return () => {
      cancelled = true;
    };
  }, [device, cash, signature]);
  return (
    <p className="payment" role="status">
      <CashDetails cash={cash} sent />{" "}
      {signature && (
        <a
          href={`https://explorer.solana.com/tx/${encodeURIComponent(signature)}?cluster=devnet`}
          target="_blank"
          rel="noreferrer"
        >
          Transaction ↗
        </a>
      )}
    </p>
  );
}

export function Withdrawal({
  account,
  disabled,
  m,
}: {
  account: Account;
  disabled: boolean;
  m?: MarketView;
}) {
  const { player, device, withdraw, pending, cash, busy } = account;
  const section = useRef<HTMLDetailsElement>(null);
  const [draft, setDraft] = useState<WithdrawalState>();
  const [amount, setAmount] = useState("");
  const canCancel = cash && canCancelCash(cash);
  async function backToGarden() {
    const returned = pending && cash ? await withdraw(cash, true) : await account.play();
    if (returned && section.current) {
      section.current.open = false;
      document.querySelector(".trade")?.scrollIntoView?.({ block: "center" });
    }
  }
  useEffect(() => {
    if (section.current && pending) {
      section.current.open = true;
      setAmount("");
    }
  }, [pending]);
  const blocked =
    player && hasPosition(player) && !m?.results.some((r) => r.seasonId === player.seasonId);
  return (
    <>
      {cash && device && !cash.cancelled && (cash.stage === "rejoin" || cash.stage === "done") && (
        <Payment key={cash.id} cash={cash} device={device} />
      )}
      <details id="cash" ref={section} hidden={!!account.restart && account.available === 0n}>
        <summary>Take your DEW home</summary>
        {pending && cash ? (
          <>
            <p className="cashStatus" role="status">
              Step {Object.keys(stages).indexOf(cash.stage) + 1} of 5 · {stages[cash.stage]}
              {cash.stage !== "rejoin" && (
                <>
                  <br />
                  <CashDetails cash={cash} sent={false} />
                </>
              )}
            </p>
            {account.error && !busy && (
              <>
                <p role="alert">{account.error}</p>
                {(canCancel || !account.retrying) && (
                  <div className="cashActions">
                    {canCancel && (
                      <>
                        <button
                          className="primary"
                          type="button"
                          disabled={disabled}
                          onClick={() => {
                            setDraft(cash);
                            setAmount(format(cash.amount, 6).replaceAll(",", ""));
                            void withdraw(cash, true);
                          }}
                        >
                          {account.refusal === "destination" ? "Change address" : "Edit withdrawal"}
                        </button>
                        <button type="button" disabled={disabled} onClick={backToGarden}>
                          Back to the garden
                        </button>
                      </>
                    )}
                    {!account.retrying && (
                      <button
                        className="primary"
                        type="button"
                        disabled={disabled}
                        onClick={() => withdraw(cash)}
                      >
                        {cash.stage === "rejoin" ? "Retry return" : "Retry withdrawal"}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        ) : cash?.cancelled && !player ? (
          <>
            <p>Withdrawal cancelled. No DEW was sent.</p>
            <button
              type="button"
              className="primary"
              disabled={disabled || !!busy || account.retrying}
              onClick={backToGarden}
            >
              Back to the garden
            </button>
          </>
        ) : !device || !player ? (
          <p>Press Play to join first.</p>
        ) : blocked ? (
          <p>Sell your shares or wait for settlement first.</p>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              setDraft(undefined);
              void withdraw({
                id: crypto.randomUUID(),
                owner: device.owner,
                destination: String(fields.get("destination")).trim(),
                amount: amountOf(String(fields.get("amount"))),
                rejoin: true,
              });
            }}
          >
            <p>
              Collect payouts, exit the rollup, send test DEW to Solana devnet, then rejoin. This
              browser saves each step and continues automatically after a reload.
            </p>
            <label>
              Solana address
              <input
                name="destination"
                defaultValue={draft?.destination}
                required
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label>
              DEW amount
              <input
                name="amount"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                required
                inputMode="decimal"
                placeholder={`Available ${format(account.available ?? player.balance, 6)}`}
              />
            </label>
            {account.available && amountOf(amount) === account.available ? (
              <p role="status">
                This will leave this player with 0 DEW. You'll need a new player to trade again.
              </p>
            ) : null}
            <p>Check the destination. A confirmed transfer cannot be undone.</p>
            <button type="submit" className="primary" disabled={!!busy || disabled}>
              Send DEW
            </button>
          </form>
        )}
        {!pending && account.error && device && <p>{account.error}</p>}
      </details>
    </>
  );
}

export function Rankings({
  session,
  m,
  owner,
  frozen,
}: {
  session?: Session;
  m?: MarketView;
  owner?: string;
  frozen?: boolean;
}) {
  const [total, setTotal] = useState(false);
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<
    Awaited<ReturnType<Leaderboard["run"]>> & { seasonId: bigint }
  >();
  const [failed, setFailed] = useState(false);
  const latest = useRef(m);
  useEffect(() => {
    latest.current = m;
  }, [m]);
  useEffect(() => {
    if (!open || !session?.ranks || frozen) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const { clock, ranks } = session;
    async function load() {
      try {
        const market = latest.current;
        if (market) {
          const list = await retryRead(clock, () => ranks.run(market));
          if (!stopped) {
            setRows({ ...list, seasonId: market.seasonId });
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
  }, [open, session, m?.seasonId, frozen]);
  const list = rows?.seasonId === m?.seasonId ? (total ? rows?.total : rows?.season) : undefined;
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
              <th>P&amp;L at pool price · DEW</th>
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
