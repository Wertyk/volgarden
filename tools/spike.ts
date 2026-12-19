import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { type Address, getAddressDecoder } from "@solana/kit";
import {
  crankAddress,
  delegationAddresses,
  DELEGATION_PROGRAM_ID as dlp,
  explorerLink,
  WIF as feed,
  findGuestPda,
  findProbePda,
  GUEST_DISCRIMINATOR,
  getCancelTickInstruction,
  getCloseGuestInstruction,
  getDelegateProbeInstructionAsync,
  getGuestDecoder,
  getInitializeProbeInstruction,
  getOpenGuestInstructionAsync,
  getPokeInstruction,
  getRequestRandomInstructionAsync,
  getScheduleTickInstruction,
  getTickInstruction,
  HYDRA,
  VOLGARDEN_PROGRAM_ADDRESS as program,
  VALIDATOR,
  VrfStatus,
} from "@volgarden/solana";
import { loadKeys } from "./keys";
import { median } from "./metrics";
import { jsonNumbers, Network, type Receipt, rpcTimeout, until } from "./network";
import { decodeProbe, observe } from "./observe";

type State = {
  salt: string;
  admin: Address;
  owner: Address;
  transactions: Record<string, Receipt>;
  balancesBefore?: number[];
  balancesAfter?: number[];
  settled?: boolean;
  vrf?: {
    requestSlot: number;
    fulfilSlot: number;
    latencySlots: number;
    latencyMs: number;
    resumed: boolean;
    randomness: string;
    callback?: ReturnType<typeof link>;
  };
  ticks?: Awaited<ReturnType<typeof observe>>;
  trigger?: ReturnType<typeof link>;
};

const inactive = "11111111111111111111111111111111";
const file = "evidence/spike.json";
const journal = "evidence/spike.state.json";
const baseUrl = process.env.BASE_RPC ?? "https://api.devnet.solana.com";
const erUrl = process.env.ER_RPC ?? "https://devnet-eu.magicblock.app";
const wsUrl = process.env.ER_WS ?? erUrl.replace(/^http/, "ws");

function write(path: string, data: unknown) {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(data, jsonNumbers, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

function link(signature: string) {
  return { signature, explorer: explorerLink(signature, erUrl) };
}

// A validator may prune history. Only attach links backed by a successful transaction and program logs.
async function findExecution(er: Network, probe: Address, slot: number, instruction: string) {
  try {
    const recent = await er.rpc
      .getSignaturesForAddress(probe, { limit: 100, commitment: "confirmed" })
      .send(rpcTimeout());
    for (const entry of recent) {
      if (entry.err || entry.slot !== BigInt(slot)) continue;
      const tx = await er.details(entry.signature);
      if (tx?.meta?.logMessages?.includes(`Program log: Instruction: ${instruction}`))
        return link(entry.signature);
    }
  } catch {
    console.warn(`History unavailable for ${instruction} at slot ${slot}`);
  }
}

async function waitForClone(base: Network, er: Network, key: Address) {
  const [, record] = await delegationAddresses(key);
  await until(
    "base delegation",
    async () => {
      if ((await base.account(key))?.owner !== dlp) return;
      const info = await base.account(record);
      if (!info || info.owner !== dlp) return;
      const validator = getAddressDecoder().decode(
        Buffer.from(info.data[0], "base64").subarray(8, 40),
      );
      if (validator !== VALIDATOR) throw new Error(`Unexpected delegation validator ${validator}`);
      return true;
    },
    600,
  );
  await until("writable EU clone", async () => {
    if ((await er.account(key))?.owner === program && (await er.delegated(key))) return true;
  });
}

async function run() {
  const dir = process.env.KEYS_DIR;
  if (!dir)
    throw new Error("Set KEYS_DIR to the directory containing deployer.json and sponsor.json");
  const prior: State | undefined = existsSync(journal)
    ? JSON.parse(readFileSync(journal, "utf8"))
    : undefined;
  const salt = prior?.salt ?? randomBytes(32).toString("hex");
  const { admin, sponsor, owner } = await loadKeys(dir, salt);
  const state: State = prior ?? {
    salt,
    admin: admin.address,
    owner: owner.address,
    transactions: {},
  };
  if (state.admin !== admin.address || state.owner !== owner.address)
    throw new Error("Journal belongs to different signers");
  const save = () => write(journal, state);
  const tx = state.transactions;
  const base = new Network("base", baseUrl, tx, save);
  const er = new Network("er", erUrl, tx, save);
  const { identity } = await er.rpc.getIdentity().send(rpcTimeout());
  const version = await er.rpc.getVersion().send(rpcTimeout());
  if (identity !== VALIDATOR) throw new Error(`Wrong ER validator: ${identity}`);
  if (!(await base.account(program))?.executable)
    throw new Error(`Deploy ${program} to devnet first`);
  const [probe] = await findProbePda({ feed });
  const crank = await crankAddress(probe, feed);
  const [guest] = await findGuestPda({ owner: owner.address });
  const control = { admin, probe, crank };
  mkdirSync("evidence", { recursive: true });
  save();
  for (const [name, receipt] of Object.entries(tx)) {
    if (!receipt.outcome) await (receipt.layer === "base" ? base : er).confirm(name, true);
  }

  const readProbe = async () => {
    const info = await er.account(probe);
    if (!info) throw new Error("Probe missing on ER");
    const data = decodeProbe(info);
    if (data.admin !== admin.address || data.feed !== feed)
      throw new Error("Unexpected probe admin or feed");
    return data;
  };

  if (process.argv.includes("--cancel")) {
    if ((await readProbe()).crank === crank) {
      await er.send("cancelTick", admin, getCancelTickInstruction(control));
      if ((await readProbe()).crank !== inactive) throw new Error("Crank was not cancelled");
    }
    console.log("Crank inactive");
    return;
  }

  const baseProbe = await base.account(probe);
  if (!baseProbe)
    await base.send(
      "initializeProbe",
      admin,
      getInitializeProbeInstruction({ admin, probe, feed }),
    );
  if (!baseProbe || baseProbe.owner === program) {
    await base.send(
      "delegateProbe",
      admin,
      await getDelegateProbeInstructionAsync({ admin, probe, feed, validator: VALIDATOR }),
    );
  }
  await waitForClone(base, er, probe);

  if (!state.ticks) {
    const current = await readProbe();
    if (current.crank === inactive) {
      // A manual cancellation can interrupt an unfinished observation.
      for (const step of ["scheduleTick", "cancelTick"]) {
        const receipt = tx[step];
        if (receipt?.outcome === "confirmed") {
          tx[`${step}-${receipt.slot}`] = receipt;
          delete tx[step];
        }
      }
      await er.send(
        "scheduleTick",
        admin,
        getScheduleTickInstruction({ ...control, intervalSlots: 10 }),
      );
    }
    const active = await er.account(crank);
    if (
      (await readProbe()).crank !== crank ||
      active?.owner !== HYDRA ||
      Buffer.from(active.data[0], "base64").readBigUInt64LE(72) !== 10n
    )
      throw new Error("Missing or incorrect Hydra schedule");
    await er.send("directTick", admin, getTickInstruction({ probe, feed }));
  }
  if (tx.directTick?.outcome !== "IncorrectAuthority")
    throw new Error("Missing direct tick rejection");

  if (!state.vrf) {
    const before = await readProbe();
    const previous = tx.requestRandom;
    if (
      previous?.outcome === "confirmed" &&
      (BigInt(previous.slot ?? -1) !== before.requestSlot ||
        (before.vrfStatus === VrfStatus.Pending && before.lastTickTime - before.requestTime >= 15n))
    ) {
      // Retain the old signature, including when a different signer superseded our request.
      tx[`requestRandom-${previous.slot}`] = previous;
      delete tx.requestRandom;
    }
    if (tx.requestRandom?.outcome !== "confirmed") {
      if (before.vrfStatus !== VrfStatus.Idle) {
        await until("VRF retry window", async () => {
          const p = await readProbe();
          if (p.lastTickTime - p.requestTime >= 15n) return true;
        });
      }
      await er.send(
        "requestRandom",
        sponsor,
        await getRequestRandomInstructionAsync({ payer: sponsor, probe }),
      );
    }
    const request = tx.requestRandom;
    const fulfilled = await until(
      "authenticated VRF callback",
      async () => {
        const p = await readProbe();
        if (p.requestSlot !== BigInt(request.slot ?? -1)) throw new Error("VRF request superseded");
        if (p.vrfStatus === VrfStatus.Fulfilled) return p;
      },
      40,
      30_000,
    );
    state.vrf = {
      requestSlot: Number(fulfilled.requestSlot),
      fulfilSlot: Number(fulfilled.fulfilSlot),
      latencySlots: Number(fulfilled.fulfilSlot - fulfilled.requestSlot),
      latencyMs: Date.now() - request.startedMs,
      resumed: previous === request,
      randomness: Buffer.from(fulfilled.randomness).toString("hex"),
    };
    save();
    state.vrf.callback = await findExecution(er, probe, state.vrf.fulfilSlot, "OnRandom");
    save();
  }

  async function balances() {
    const amounts = await Promise.all(
      [base, er].map(async (layer) =>
        Number(
          (
            await layer.rpc
              .getBalance(owner.address, { commitment: "confirmed" })
              .send(rpcTimeout())
          ).value,
        ),
      ),
    );
    if (amounts.some((n) => n !== 0)) throw new Error("Guest signer has SOL");
    return amounts;
  }
  const guestCounter = async (network: Network) => {
    const info = await network.account(guest);
    if (info?.owner !== program) return;
    const data = Buffer.from(info.data[0], "base64");
    const decoded = getGuestDecoder().decode(data);
    if (
      !data.subarray(0, 8).equals(Uint8Array.from(GUEST_DISCRIMINATOR)) ||
      decoded.owner !== owner.address
    )
      throw new Error("Wrong Guest account");
    return Number(decoded.counter);
  };
  if (!state.balancesBefore) {
    state.balancesBefore = await balances();
    save();
  }
  if (!state.settled) {
    if (!(await base.account(guest))) {
      await base.send(
        "openGuest",
        sponsor,
        await getOpenGuestInstructionAsync({
          payer: sponsor,
          owner: owner.address,
          guest,
          validator: VALIDATOR,
        }),
      );
    }
    if (tx.closeGuest?.outcome !== "confirmed" && (await guestCounter(base)) !== 10) {
      await waitForClone(base, er, guest);
      for (let n = 1; n <= 10; n++) {
        const counter = await guestCounter(er);
        if (counter === undefined || counter > 10 || counter < n - 1)
          throw new Error("Unexpected guest counter");
        if (counter === n - 1)
          await er.send(`poke${n}`, owner, getPokeInstruction({ owner, guest }));
      }
      if ((await guestCounter(er)) !== 10) throw new Error("Guest did not reach ten pokes");
      await er.send("closeGuest", owner, getCloseGuestInstruction({ owner, guest }));
    }
    await until(
      "settlement of all ten pokes on Solana",
      async () => ((await guestCounter(base)) === 10 ? true : undefined),
      750,
      120_000,
    );
    state.balancesAfter = await balances();
    state.settled = true;
    save();
  }
  const pokes = Array.from({ length: 10 }, (_, i) => `poke${i + 1}`);
  for (const name of [...pokes, "closeGuest"]) {
    if (tx[name]?.outcome !== "confirmed") throw new Error(`Missing confirmation for ${name}`);
    await er.captureFee(name);
  }
  if (!state.ticks) {
    state.ticks = await observe(wsUrl, probe);
    save();
    state.trigger = await findExecution(er, probe, state.ticks.lastSlot, "Tick");
    save();
  }
  if ((await readProbe()).crank === crank)
    await er.send("cancelTick", admin, getCancelTickInstruction(control));
  if ((await readProbe()).crank !== inactive) throw new Error("Crank was not cancelled");
  const latencies = pokes.flatMap((name) => tx[name].latencyMs ?? []);
  const report = {
    identity,
    version,
    program,
    feed,
    probe,
    crank,
    guest,
    owner: owner.address,
    ...state.ticks,
    vrf: state.vrf,
    trigger: state.trigger,
    zeroSolWorked: state.settled,
    balancesBefore: state.balancesBefore,
    balancesAfter: state.balancesAfter,
    pokeLatencyMedianMs: median(latencies),
    pokeLatencySamples: latencies.length,
    transactions: tx,
  };
  write(file, report);
  console.log(
    file,
    state.ticks,
    "VRF slots",
    state.vrf.latencySlots,
    "median poke ms",
    report.pokeLatencyMedianMs,
  );
  if (report.staleTicks >= report.ticksElapsed || !report.priceChanges)
    throw new Error("No changing fresh WIF prices observed");
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : "Spike failed");
  process.exitCode = 1;
});
