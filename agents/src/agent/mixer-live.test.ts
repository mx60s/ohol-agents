// Against the real mixer service, when one is up (skipped otherwise):
//   MIXER_TEST_URL=https://<pod>-8002.proxy.runpod.net MIXER_TEST_LLM_URL=https://<pod>-8000.proxy.runpod.net/v1 \
//   MIXER_TEST_KEY_FILE=~/.config/ohol/serving_api_key npx tsx --test src/agent/mixer-live.test.ts
// Registers one test life (id "harness-test:<time>") with a real genome's coefficients, makes one chat call with
// the returned model at the study's settings, checks idempotency and the 400 rules, and deletes the life again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { MixerClient, coefficientProblem } from "./router.ts";
import { drawGenome, genomeParamsFromEnv, poleCoefficients } from "../traits.ts";
import { Llm } from "./llm.ts";
import { capOptions } from "./agent.ts";
import type { Config } from "../config.ts";

const url = process.env.MIXER_TEST_URL;
// the pole set the server serves (the study: raw, MIXER_SET)
const set = process.env.MIXER_TEST_SET ?? "raw";
const keyFile = process.env.MIXER_TEST_KEY_FILE?.replace(/^~(?=\/)/, os.homedir());
const key = process.env.MIXER_TEST_KEY ?? (keyFile && existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "");

test("live mixer: register, call with the adapter, idempotent re-POST, refusals, release", { skip: !url && "MIXER_TEST_URL not set" }, async () => {
  const m = new MixerClient(url!.replace(/\/+$/, ""), key, 600_000);
  const health = await m.health();
  assert.equal(health.vllm, "up", JSON.stringify(health));
  const params = genomeParamsFromEnv({});
  const g = drawGenome(params, { kind: "founder", founderIndex: 0 }, [params.seed, 1]);
  const coefficients = poleCoefficients(params.traits, g.p);
  assert.equal(coefficientProblem(coefficients), null);
  const id = `harness-test:${Date.now()}`;
  try {
    const r = await m.register(id, coefficients, set);
    assert.match(r.model, /^agent-/);
    // a scaling spec in force: the reply says so (weights, cap, spec version and hash)
    if (r.scaling) assert.ok(typeof (r.scaling as any).sha256 === "string" && r.weights, JSON.stringify(r));
    const again = await m.register(id, coefficients, set);
    assert.equal(again.model, r.model);
    assert.equal(again.created, false);
    const listed = (await m.list()).agents.find((a) => a.id === id);
    assert.ok(listed && listed.model === r.model);
    // refusals: both poles of a trait, a value above 1 (400, not transient)
    const bads: Record<string, number>[] = [{ O_high: 0.2, O_low: 0.1 }, { O_high: 1.5 }];
    for (const bad of bads) {
      await assert.rejects(m.register(`${id}-bad`, bad, set), (e: any) => e.status === 400 && e.transient === false);
    }
    const llmUrl = process.env.MIXER_TEST_LLM_URL;
    if (llmUrl) {
      const cfg = { llmBaseUrl: llmUrl, llmApiKey: key, llmModel: "base", llmMaxTokens: 4000, maxCostUsd: 0, llmReasoningCap: true, llmReasoningStyle: "vllm", llmReasoningMaxTokens: 2000, llmDecisionMaxTokens: 4000 } as unknown as Config;
      const res = await new Llm(cfg, undefined, undefined, 300_000).chat(
        [{ role: "system", content: "You are a character in a survival game." }, { role: "user", content: 'Reply with JSON only: {"action":{"type":"wait"}}' }],
        { ...capOptions(cfg)!, route: { model: r.model, baseUrl: null } },
      );
      assert.equal(res.servedModel, r.model);
      assert.ok(res.text.length > 0);
    }
  } finally {
    const d = await m.release(id);
    assert.equal(d.deleted, true);
  }
});
