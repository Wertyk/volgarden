import { canCancelCash, type Leaderboard, refusalMessage, retryRead } from "@volgarden/application";
import { hasPosition, type MarketView, SHARE } from "@volgarden/domain";
import { useEffect, useRef, useState } from "react";
import { type Account, stages } from "./account";
import {
  amountOf,
  card,
  displayedPair,
  format,
  holding,
  names,
  plate,
  shortAddress,
  sides,
  signed,
} from "./model";
import { explorer } from "./scene";
import { type Device, ownerLabel, type Session, type WithdrawalState } from "./session";

export function Trade({
  m,
  now,
  account,
  disabled,
  preview,
  recorded,
  hint,
  useHint,
}: {
  m?: MarketView;
  now?: bigint;
  account: Account;
  disabled: boolean;
  preview: boolean;
  recorded: boolean;
  hint: boolean;
  useHint: () => void;
}) {
  const [amount, setAmount] = useState<number | "Max">(10);
  const { player, ready, pending, busy, trade, receipt } = account;
  const vm = m && plate(m, now);
  const stake = amount === "Max" ? (account.available ?? 1000n * SHARE) : BigInt(amount) * SHARE;
  const block = disabled || !vm?.canTrade || !!busy || pending || account.updating;
  const orders = sides.map((side) => ({ side, quote: m && card(m, player, side, stake, now) }));
  const unavailable = orders.find((order) => order.quote?.reason)?.quote?.reason;
  const position =
    m && player && hasPosition(player) && player.seasonId !== vm?.result?.seasonId
      ? holding(m, player, now)
      : null;
  return (
    <section className="trade" aria-label="Trade DEW">
      <div className="orders">
        <div className="ticket">
          <span className="linePrice">
            {m?.phase === "idle" && vm ? (
              <>
                Est. next line <b>{vm.ticketLine.toFixed(1)} bp</b>
              </>
            ) : (
              <>
                <b>{vm?.line.toFixed(1) ?? "—"} bp</b> pays 0.50 each
              </>
            )}
          </span>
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
            <fieldset className="stake" aria-label="Stake in DEW">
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
            </fieldset>
          )}
        </div>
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
            <span className="bet">
              <span className="call">
                <em>{side === "storm" ? "It will shake" : "It will settle"}</em>{" "}
                <b>{names[side]}</b>
              </span>
              <small className={vm?.result ? "nextSeason" : undefined}>
                {recorded ? (
                  "Recorded, not live"
                ) : !vm?.canTrade ? (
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
                    {quote.atBell !== null && (
                      <span>
                        {" "}
                        {format(quote.atBell)} if <span className="pronoun">it </span>ended now
                      </span>
                    )}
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
      <div className="afterTrade">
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
              <div className="sale" key={side}>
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
          {preview ? (
            (unavailable ?? "")
          ) : account.restart ? (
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
            (account.updating && "Updating your balance…") ||
            (receipt && receipt.seasonId === vm?.season && receipt.text) ||
            (!block && unavailable) ||
            (vm?.result && !disabled ? (
              <>
                Season {m?.seasonId.toString()} is over. Your next buy opens season{" "}
                {vm.season.toString()}.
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
        {shortAddress(destination)}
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

export function Receipt({ account }: { account: Account }) {
  const { cash, device } = account;
  return cash && device && !cash.cancelled && (cash.stage === "rejoin" || cash.stage === "done") ? (
    <Payment key={cash.id} cash={cash} device={device} />
  ) : null;
}

export function Withdrawal({
  account,
  disabled,
  close,
  m,
}: {
  account: Account;
  disabled: boolean;
  close: () => void;
  m?: MarketView;
}) {
  const { player, device, withdraw, pending, cash, busy } = account;

  const [draft, setDraft] = useState<WithdrawalState>();
  const [amount, setAmount] = useState("");
  const canCancel = cash && canCancelCash(cash);
  async function backToGarden() {
    const returned = pending && cash ? await withdraw(cash, true) : await account.play();
    if (returned) {
      close();
      document.querySelector(".trade")?.scrollIntoView?.({ block: "center" });
    }
  }
  useEffect(() => {
    if (pending) {
      setAmount("");
    }
  }, [pending]);
  const blocked =
    player && hasPosition(player) && !m?.results.some((r) => r.seasonId === player.seasonId);
  return (
    <section hidden={!!account.restart && account.available === 0n}>
      <h2>Take your DEW home.</h2>
      {pending && cash ? (
        <>
          <p className="cashStatus" role="status">
            Step {Object.keys(stages).indexOf(cash.stage) + 1} of 5 ·{" "}
            {cash.stage === "rejoin" && account.error && !busy
              ? "DEW delivered. Return pending."
              : stages[cash.stage]}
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
              placeholder="Wallet address"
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
      <ol className="steps">
        {Object.entries(stages)
          .filter(([id]) => id !== "done")
          .map(([id, title]) => (
            <li key={id} aria-current={cash?.stage === id ? "step" : undefined}>
              {title}
            </li>
          ))}
      </ol>
    </section>
  );
}

export function Rankings({
  open,
  session,
  m,
  owner,
  frozen,
}: {
  open: boolean;
  session?: Session;
  m?: MarketView;
  owner?: string;
  frozen?: boolean;
}) {
  const [total, setTotal] = useState(false);

  const v = m && plate(m);
  const settlement = v?.result?.stormPpm;
  const [rows, setRows] = useState<
    Awaited<ReturnType<Leaderboard["run"]>> & { seasonId: bigint; settlement?: bigint }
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
            setRows({ ...list, seasonId: market.seasonId, settlement });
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
  }, [open, session, m?.seasonId, settlement, frozen, session?.botsReady, session?.bots.length]);
  const list =
    rows && rows.seasonId === m?.seasonId && rows.settlement === settlement
      ? total
        ? rows.total
        : rows.season
      : undefined;
  const split = v?.result && displayedPair(v.result.stormPpm);
  return (
    <section>
      <h2>{total ? "All-time" : `Season ${m?.seasonId.toString() ?? "—"}`}</h2>
      {!total && v?.result && split && (
        <p>
          {v.result.void
            ? "VOID."
            : `It shook ${v.real?.toFixed(1)}, the line was ${v.line.toFixed(1)}.`}{" "}
          Calm paid {split.calm} · Storm paid {split.storm}.
        </p>
      )}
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
              <th>{v?.result ? "Settled P&L" : "P&L at pool price"} · DEW</th>
            </tr>
          </thead>
          <tbody>
            {list.map((p, i) => (
              <tr key={p.owner}>
                <td>{i + 1}</td>
                <td>{ownerLabel(session, p.owner, owner, 8)}</td>
                <td className={(total ? p.totalPnl : p.seasonPnl) < 0n ? "loss" : "gain"}>
                  {signed(total ? p.totalPnl : p.seasonPnl)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
