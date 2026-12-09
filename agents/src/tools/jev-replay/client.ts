import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { JevClient, type DecisionsRequest, type DecisionsResult } from "../../jev.ts";

// $0.042 per million input tokens, rounded up for 64k tokens. One sequential
// replay process owns this ledger. Uncertain requests still consume a slot.
const MICRO_USD = 2700;

function reserve(file: string, capUsd: number) {
  const lines = (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n");
  if (lines.pop() !== "" || lines.some((line) => JSON.parse(line)?.reservedUsd !== MICRO_USD / 1e6))
    throw new Error("Invalid Jev reservation ledger");
  if (((lines.length + 1) * MICRO_USD) / 1e6 > capUsd) throw new Error("Jev budget cap reached");
  const entry = { at: new Date().toISOString(), reservedUsd: MICRO_USD / 1e6 };
  appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600, flush: true });
}

export function createLive(
  key: string,
  ledgerFile: string,
  capUsd: number,
): (request: DecisionsRequest) => Promise<DecisionsResult> {
  if (!Number.isFinite(capUsd) || capUsd < 0) throw new Error("Invalid Jev budget cap");
  if (!key.trim()) throw new Error("Missing Jev API key");
  const client = new JevClient({
    apiKey: key.trim(),
    fetch: async (url, init) => {
      // Check the exact bytes JevClient is about to send.
      const body = init?.body;
      if (typeof body !== "string" || Buffer.byteLength(body) > 50_000)
        throw new Error("Jev request exceeds 50000 bytes");
      if (JSON.parse(body).model !== "typesafe/jev-1.13") throw new Error("Unexpected Jev model");
      reserve(ledgerFile, capUsd);
      const response = await fetch(url, { ...init, redirect: "error" });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Jev HTTP ${response.status}`); // never echo provider response text
      }
      return response;
    },
  });
  return ({ model, state, questions }) => client.decide({ model, state, questions });
}

const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const probability = (x: unknown): x is number => typeof x === "number" && x >= 0 && x <= 1;

export function validateChoice(
  raw: unknown,
  keys: string[],
): { choice: string; probabilities: Record<string, number>; confidence: number | null } {
  if (object(raw) && raw.type === "refusal") throw new Error("Jev refusal");
  if (!object(raw) || raw.type !== "choice" || typeof raw.choice !== "string" || !keys.includes(raw.choice))
    throw new Error("Invalid Jev choice");
  const { probabilities, confidence } = raw;
  if (
    !object(probabilities) ||
    new Set(keys).size !== keys.length ||
    Object.keys(probabilities).length !== keys.length
  )
    throw new Error("Invalid Jev probability keys");
  const entries = keys.map((k) => {
    const p = probabilities[k];
    if (!Object.hasOwn(probabilities, k) || !probability(p)) throw new Error("Invalid Jev probability");
    return [k, p] as const;
  });
  if (Math.abs(entries.reduce((sum, [, p]) => sum + p, 0) - 1) > 1e-6)
    throw new Error("Invalid Jev probability sum");
  if (confidence != null && !probability(confidence)) throw new Error("Invalid Jev confidence");
  return { choice: raw.choice, probabilities: Object.fromEntries(entries), confidence: confidence ?? null };
}
