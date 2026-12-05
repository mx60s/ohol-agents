// Test fixtures for the mixed arm's pinned identity: the repository's scaling spec (a copy of
// ~/ohol-traits/adapters/scaling.json), ten made-up pole hashes, and the settings that pin them.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Text } from "./scaling.ts";
import { parseMixedIdentity } from "./mixed-identity.ts";

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
export const SPEC_TEXT = readFileSync(path.join(fx, "scaling-spec.json"), "utf8");
export const HEX = (c: string) => c.repeat(64);
export const POLES: Record<string, string> = Object.fromEntries(["A", "C", "E", "N", "O"].flatMap((t, i) => [[`${t}_high`, HEX("0123456789"[2 * i])], [`${t}_low`, HEX("0123456789"[2 * i + 1])]]));
export const PIN_ENV = {
  MIXER_SET: "raw",
  MIXED_POLES_B_SHA256: Object.entries(POLES).map(([p, h]) => `${p}:${h}`).join(","),
  MIXED_A0_SHA256: HEX("a"),
  MIXED_SCALING_VERSION: JSON.parse(SPEC_TEXT).version as string,
  MIXED_SCALING_SHA256: sha256Text(SPEC_TEXT),
  MIXED_ISOLATION_AUDIT: "1",
};
export const PIN = parseMixedIdentity(PIN_ENV)!;
/** what the fake mixer reports for that pin (tools/fake-mixer.ts `pin`) */
export const FAKE_PIN = { set: "raw", poles: POLES, a0Sha256: HEX("a") };
