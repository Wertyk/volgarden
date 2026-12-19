import { useState } from "react";
import { Sky, Sprig } from "./etchings";
import { pairLabel } from "./session";
import "./proof.css";

const defaultMarket = "CQ6Hen1nt3LhdYQCcWL9nrSuv3Vxx44P7Hiwa8WHzyrt";
const legacy = "Legacy opening without a recorded observation time";

interface Check {
  season: number;
  checked_at?: string;
  ring: "matched" | "overwritten" | "mismatch" | "unchecked";
  rpc: string;
  command: string;
  addresses: Record<string, string>;
  links: Record<string, string>;
  trust: string[];
}

export type Evidence = Verified | (Check & { status: "mismatch"; mismatches: string[] });

export interface Verified extends Check {
  status: "verified";
  metrics: {
    crank_reads: number;
    median_tick_slots: number | null;
    worst_tick_slots: number | null;
    estimated_ms_per_slot: number | null;
    vrf_slots: number | null;
    trade_fee_units: string;
    player_network_lamports: string;
  };
  result: { bell: number; void_reason: number; storm_ppm: number };
  inputs: {
    opening: { last_tick_at?: number };
    ticks: [slot: number, second: number, price: number, published: number][];
  };
}

const files = import.meta.glob<Evidence>("../../../evidence/season-*.json", {
  eager: true,
  import: "default",
});

function units(amount: bigint, decimals: number) {
  const scale = 10n ** BigInt(decimals);
  const fraction = (amount % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (amount / scale).toLocaleString("en-US") + (fraction ? `.${fraction}` : "");
}

function median(sorted: number[]) {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length
    ? (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2
    : undefined;
}

function slots(value?: number) {
  return value === undefined ? "—" : `${value}\u00a0slots`;
}

function estimate(ms?: number) {
  return ms === undefined ? null : <small>≈ {Math.round(ms)}&nbsp;ms</small>;
}

function Totals({ records }: { records: Verified[] }) {
  // Pool the individual observations. A short season should not have as much
  // weight as a full one, and time between seasons is not a tick interval.
  const gaps: number[] = [];
  const milliseconds: number[] = [];
  const latency: number[] = [];
  let reads = 0;
  let dew = 0n;
  let lamports = 0n;
  for (const { inputs, metrics } of records) {
    for (let i = 1; i < inputs.ticks.length; i++) {
      const gap = inputs.ticks[i][0] - inputs.ticks[i - 1][0];
      gaps.push(gap);
      if (metrics.estimated_ms_per_slot != null) {
        milliseconds.push(gap * metrics.estimated_ms_per_slot);
      }
    }
    if (metrics.vrf_slots !== null) latency.push(metrics.vrf_slots);
    reads += metrics.crank_reads;
    dew += BigInt(metrics.trade_fee_units);
    lamports += BigInt(metrics.player_network_lamports);
  }
  gaps.sort((a, b) => a - b);
  milliseconds.sort((a, b) => a - b);
  latency.sort((a, b) => a - b);
  return (
    <dl className="proof-totals">
      <div>
        <dt>Seasons verified</dt>
        <dd>{records.length}</dd>
      </div>
      <div>
        <dt>Fresh readings</dt>
        <dd>{reads.toLocaleString("en-US")}</dd>
      </div>
      <div>
        <dt>Median tick gap</dt>
        <dd>
          {slots(median(gaps))}
          {milliseconds.length === gaps.length && estimate(median(milliseconds))}
        </dd>
      </div>
      <div>
        <dt>Worst tick gap</dt>
        <dd>
          {slots(gaps.at(-1))}
          {milliseconds.length === gaps.length && estimate(milliseconds.at(-1))}
        </dd>
      </div>
      <div>
        <dt>Median VRF wait</dt>
        <dd>{slots(median(latency))}</dd>
      </div>
      <div>
        <dt>Player trading fees</dt>
        <dd>{units(dew, 6)}&nbsp;DEW</dd>
      </div>
      <div>
        <dt>Player network fees</dt>
        <dd>{units(lamports, 9)}&nbsp;SOL</dd>
      </div>
    </dl>
  );
}

function Trace({ record }: { record: Verified }) {
  const { ticks } = record.inputs;
  if (ticks.length < 2) return <>—</>;
  const prices = ticks.map((t) => t[2]);
  const low = Math.min(...prices);
  const range = Math.max(...prices) - low;
  const start = ticks[0][0];
  const span = ticks[ticks.length - 1][0] - start || 1;
  const x = (slot: number) => ((slot - start) * 160) / span;
  const points = ticks.map(
    ([slot, , price]) =>
      `${x(slot).toFixed(1)},${range ? (31 - (28 * (price - low)) / range).toFixed(1) : 17}`,
  );
  const close = ticks.findLast((tick) => tick[1] <= record.result.bell);
  return (
    <svg viewBox="0 0 160 34" className="proof-trace" aria-hidden="true">
      <polyline points={points.join(" ")} fill="none" stroke="currentColor" />
      {close && !record.result.void_reason && (
        <path d={`M${x(close[0])} 0v34`} stroke="var(--red)" strokeWidth="2" />
      )}
    </svg>
  );
}

function Ledger({ records }: { records: Evidence[] }) {
  return (
    <section>
      <h2>Settlement ledger</h2>
      <p>
        Each price trace uses its own scale. The red mark is the last reading through the closing
        second. VRF wait runs from the first request to the callback. Voids have no draw.
      </p>
      <table>
        <thead>
          <tr>
            <th>Season</th>
            <th>Feed</th>
            <th>Reads</th>
            <th>
              Tick slots
              <br />
              median / worst
            </th>
            <th>
              VRF
              <br />
              slots
            </th>
            <th>Bell</th>
            <th>
              Storm
              <br />
              DEW per share
            </th>
            <th>Settlement</th>
          </tr>
        </thead>
        <tbody>
          {records.map((r) => (
            <tr key={r.season} className={r.status === "mismatch" ? "failed" : undefined}>
              <th scope="row">
                № {r.season} · {r.status === "verified" ? "Verified" : "Failed"}
                <small>Ring {r.ring}</small>
                {r.checked_at ? (
                  <time dateTime={r.checked_at}>
                    {r.checked_at.replace("T", " ").replace("Z", " UTC")}
                  </time>
                ) : (
                  <small>Check time unavailable</small>
                )}
              </th>
              <td>
                {pairLabel(r.addresses.feed) ?? "—"}
                {r.status === "verified" && <Trace record={r} />}
              </td>
              {r.status === "verified" ? (
                <>
                  <td data-label="Reads">{r.metrics.crank_reads.toLocaleString("en-US")}</td>
                  <td data-label="Tick slots · median / worst">
                    {r.metrics.median_tick_slots ?? "—"} / {r.metrics.worst_tick_slots ?? "—"}
                  </td>
                  <td data-label="VRF slots">{r.metrics.vrf_slots ?? "—"}</td>
                  <td data-label="Bell">{r.result.void_reason ? "VOID" : `${r.result.bell}s`}</td>
                  <td data-label="Storm DEW per share">{units(BigInt(r.result.storm_ppm), 6)}</td>
                </>
              ) : (
                <td colSpan={5}>{r.mismatches.join(" · ")}</td>
              )}
              <td data-label="Settlement">
                {r.links.settlement ? (
                  <a
                    href={r.links.settlement}
                    aria-label={`Settlement for season ${r.season}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Explorer ↗
                  </a>
                ) : (
                  "—"
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Instructions({ records }: { records: Evidence[] }) {
  const [index, select] = useState(0);
  const record = records[index];
  const trust = new Set(record.trust);
  if (record.status === "verified" && record.inputs.opening.last_tick_at == null) trust.add(legacy);
  return (
    <section className="proof-notes">
      <div>
        <h2>Repeat the check</h2>
        <label>
          Season{" "}
          <select value={index} onChange={(e) => select(Number(e.target.value))}>
            {records.map((r, i) => (
              <option key={r.season} value={i}>
                № {r.season}
              </option>
            ))}
          </select>
        </label>
        <p>
          Run this from the VolGarden repository root. The script uses the Python standard library
          and reads the rollup directly.
        </p>
        <code>{record.command}</code>
        <h3>What the check trusts</h3>
        <ul>
          {Array.from(trust, (entry) => (
            <li key={entry}>{entry}</li>
          ))}
        </ul>
      </div>
      <div>
        <h2>On-chain addresses</h2>
        <p>Rollup RPC · {record.rpc}</p>
        <dl>
          {Object.entries(record.addresses).map(([name, address]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>
                <a href={record.links[name]} target="_blank" rel="noreferrer">
                  {address}
                </a>
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

export function Proof({ records }: { records: Evidence[] }) {
  const checks = records
    .filter((r) => r.addresses.market === defaultMarket)
    .sort((a, b) => b.season - a.season);
  const verified = checks.filter((r) => r.status === "verified");
  return (
    <>
      <header>
        <a className="brand" href="/">
          <Sprig />
          VolGarden
        </a>
        <a href="/">Back to market</a>
      </header>
      <main className="proof">
        <div className="heading">
          <Sky storm />
          <h1>
            Season <em>evidence</em>
          </h1>
          <Sky storm={false} />
        </div>
        <p className="proof-intro">
          A price can jump and return before the next Solana base-layer slot. Both moves matter.
          MagicBlock’s Ephemeral Rollup lets the on-chain crank sample the feed between base-layer
          slots. The program squares each capped return and adds it to the season total.
        </p>
        {checks.length ? (
          <>
            <Totals records={verified} />
            <p>
              Totals include verified seasons only. Each check counts fresh reads and replays
              trades, the draw and payouts down to the last unit returned to the pool. Tick gaps are
              measured in rollup slots. Milliseconds are estimates based on each season’s average
              slot duration.
            </p>
            <Ledger records={checks} />
            <Instructions records={checks} />
          </>
        ) : (
          <p className="message">No verified seasons yet. Saved checks will appear here.</p>
        )}
      </main>
      <footer>
        Solana devnet · MagicBlock Ephemeral Rollup <span>Test DEW has no monetary value.</span>
        <a href="/THIRD_PARTY_NOTICES.txt">Third-party notices</a>
        {import.meta.env.PROD && <a href="/runtime-licenses.txt">Runtime licenses</a>}
      </footer>
    </>
  );
}

export default function ProofPage() {
  return <Proof records={Object.values(files)} />;
}
