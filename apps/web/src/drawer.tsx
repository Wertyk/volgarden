import type { MarketView } from "@volgarden/domain";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Account } from "./account";
import { Sprig } from "./etchings";
import { format, plate } from "./model";
import { pairLabel, type Session } from "./session";
import { Rankings, Receipt, Withdrawal } from "./trading";

const titles = { guide: "How it works", leaderboard: "Leaderboard", cash: "Withdraw" };
type Tab = keyof typeof titles;
const tabs = Object.keys(titles) as Tab[];
function fragment() {
  return tabs.find((t) => location.hash === `#${t}`);
}

export function useDrawer(pending: boolean) {
  const [active, set] = useState(fragment);
  function open(tab?: Tab) {
    history.replaceState(
      history.state,
      "",
      location.pathname + location.search + (tab ? `#${tab}` : ""),
    );
    set(tab);
  }
  useEffect(() => {
    const change = () => set(fragment());
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  useEffect(() => {
    if (pending) open("cash");
  }, [pending]);
  return { active, open };
}

function Guide({ m, session, now }: { m?: MarketView; session?: Session; now?: bigint }) {
  return (
    <section>
      <h2>You trade how hard the price shakes.</h2>
      <h3 className="gain">Calm</h3>
      <p>Pays more when the price stays quieter than the line.</p>
      <h3 className="loss">Storm</h3>
      <p>
        Pays more when it shakes harder than the line. Up or down doesn’t matter. Together the two
        always pay 1 DEW.
      </p>
      <h3 className="expected">The bell</h3>
      <p>
        Trade for 90 seconds, then the market locks. A verifiable random number picks one of the
        last 30 seconds, from 90 to 119, as the end. Missing coverage or a timed-out bell makes the
        season VOID.
      </p>
      <h3>The garden</h3>
      <p>
        Plants show open positions, then positions held at settlement. Calm grows cacti, Storm grows
        flowers, and more shares grow more blooms.
      </p>
      <p className="fine">
        The trace follows {pairLabel(session?.feedAddress) ?? "price"} returns. Shaking now measures
        the season so far. Market expects translates the pool price to the same scale. One basis
        point (bp) is 0.01%. At the line, both shares pay 0.50.{" "}
        {m &&
          (m.phase === "idle"
            ? `Estimated next line · ${plate(m, now).ticketLine.toFixed(1)} bp. It moves until the first buy.`
            : `This season’s line · ${plate(m, now).line.toFixed(1)} bp.`)}
      </p>
      <p>
        Solana devnet. DEW is a test token with no value. New players receive 1,000 DEW when
        sponsorship is available. Your key lives in this browser only. We fund the pool and run the
        labelled bots. MagicBlock supplies the crank and price feed.
      </p>
      <p>
        {m && (
          <>
            A {format(m.config.feePpm * 100n)}% trading fee on buys and sales goes to the treasury.{" "}
          </>
        )}
        Trades allow 1% price movement from the quote you click.
      </p>
    </section>
  );
}

export function Drawer({
  active,
  open,
  account,
  session,
  m,
  now,
  frozen,
  disabled,
}: ReturnType<typeof useDrawer> & {
  account: Account;
  session?: Session;
  m?: MarketView;
  now?: bigint;
  frozen: boolean;
  disabled: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const recorded = session?.mode === "recorded";
  const available = tabs.filter((tab) => tab !== "cash" || !recorded);
  const tab = active === "cash" && recorded ? "guide" : active;
  const close = () => open();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (tab) {
      if (!dialog.open) {
        const target = document.activeElement;
        if (dialog.showModal) dialog.showModal();
        else dialog.open = true;
        returnFocus.current =
          target instanceof HTMLElement && target !== document.body ? target : null;
      }
      dialog.scrollTop = 0;
      dialog
        .querySelector<HTMLButtonElement>('[aria-selected="true"]')
        ?.focus({ preventScroll: true });
    } else if (dialog.open) {
      if (dialog.close) dialog.close();
      else dialog.open = false;
      const fallback = Array.from(
        document.querySelectorAll<HTMLElement>("header button,header a"),
      ).find((el) => el.offsetWidth > 0);
      (returnFocus.current?.isConnected ? returnFocus.current : fallback)?.focus({
        preventScroll: true,
      });
    }
  }, [tab]);
  return (
    <>
      {!recorded && tab !== "cash" && <Receipt account={account} />}
      <dialog
        ref={ref}
        aria-label="VolGarden menu"
        onCancel={(e) => {
          e.preventDefault();
          close();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            close();
          }
        }}
      >
        <div className="drawerHead">
          <span className="brand">
            <Sprig />
            VolGarden
          </span>
          <button type="button" aria-label="Close menu" onClick={close}>
            ×
          </button>
        </div>
        <div role="tablist" aria-label="Menu">
          {available.map((id, i) => (
            <button
              type="button"
              role="tab"
              id={`tab-${id}`}
              key={id}
              aria-controls={id}
              aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => open(id)}
              onKeyDown={(e) => {
                const next = (
                  {
                    ArrowRight: i + 1,
                    ArrowLeft: i - 1,
                    Home: 0,
                    End: available.length - 1,
                  } as Record<string, number>
                )[e.key];
                if (next !== undefined) {
                  e.preventDefault();
                  open(available[(next + available.length) % available.length]);
                }
              }}
            >
              {titles[id]}
            </button>
          ))}
        </div>
        <div role="tabpanel" hidden={tab !== "guide"} aria-labelledby="tab-guide" id="guide">
          <Guide m={m} now={now} session={session} />
        </div>
        <div
          role="tabpanel"
          hidden={tab !== "leaderboard"}
          aria-labelledby="tab-leaderboard"
          id="leaderboard"
        >
          <Rankings
            session={session}
            m={m}
            owner={account.device?.owner}
            frozen={frozen}
            open={tab === "leaderboard"}
          />
        </div>
        {!recorded && (
          <div role="tabpanel" hidden={tab !== "cash"} aria-labelledby="tab-cash" id="cash">
            {tab === "cash" && <Receipt account={account} />}
            <Withdrawal account={account} disabled={disabled} m={m} close={close} />
          </div>
        )}
        <a href="/proof">Proof ↗</a>
      </dialog>
    </>
  );
}
