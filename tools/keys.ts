import { hkdfSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes } from "@solana/kit";

// The journal contains only a fresh public salt. No guest key needs to be saved.
export function guestSigner(sponsorSeed: Uint8Array, salt: string) {
  const seed = hkdfSync("sha256", sponsorSeed, salt, "volgarden/spike/guest/v1", 32);
  return createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(seed));
}

export async function loadKeys(dir: string, salt: string) {
  async function load(name: string) {
    try {
      const bytes = JSON.parse(await readFile(join(dir, name), "utf8"));
      if (
        !Array.isArray(bytes) ||
        bytes.length !== 64 ||
        !bytes.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      ) {
        throw new Error();
      }
      const raw = Uint8Array.from(bytes);
      return { signer: await createKeyPairSignerFromBytes(raw), raw };
    } catch {
      throw new Error(`Cannot load ${name} as a Solana CLI keypair`);
    }
  }
  const admin = await load("deployer.json");
  const sponsor = await load("sponsor.json");
  return {
    admin: admin.signer,
    sponsor: sponsor.signer,
    owner: await guestSigner(sponsor.raw.subarray(0, 32), salt),
  };
}
