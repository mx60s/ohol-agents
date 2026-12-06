// How a launch probe ends (deploy/study/launch-checks.sh, launch-park.sh): exit 0 = passed; PROBE_TRANSIENT_EXIT (75,
// EX_TEMPFAIL) = every failure was "could not reach / not ready / timed out", which may pass by itself (launch-park.sh
// checks again in place with a backoff); 1 = the probe reached the service and the answer was wrong (an identity, hash,
// mode or scaling mismatch, a refused key): a configuration error, parked after three in a row. A wrong answer anywhere
// wins over transient failures elsewhere.

import { LlmDeadlineError, LlmHttpError, LlmStreamError, LlmUnavailableError } from "../agent/llm.ts";

export const PROBE_TRANSIENT_EXIT = 75;

/** an error from reaching a service: true = transient (network, timeout, 5xx, 429, 408, a client backing off) */
export function transientProbeError(e: unknown): boolean {
  if (e instanceof LlmHttpError) return e.status >= 500 || e.status === 429 || e.status === 408 || e.status === 0;
  if (e instanceof LlmDeadlineError || e instanceof LlmStreamError || e instanceof LlmUnavailableError) return true;
  const err = e as { name?: string; message?: string; code?: string; cause?: { code?: string; name?: string } } | null;
  if (err?.name === "AbortError" || err?.name === "TimeoutError" || err?.cause?.name === "TimeoutError") return true;
  const msg = String(err?.message ?? e ?? "");
  const http = msg.match(/\bHTTP (\d{3})\b/);
  if (http) {
    const st = Number(http[1]);
    return st >= 500 || st === 429 || st === 408;
  }
  if (err?.code || err?.cause?.code) return true;
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|UND_ERR|timed out|timeout/i.test(msg);
}

/** counts a probe's failures and gives its exit code */
export class ProbeTally {
  failed = 0;
  transient = 0;
  constructor(private print: (line: string) => void = (l) => console.log(l)) {}

  /** a failure; transient = could not reach / not ready / timed out (tagged in the line) */
  fail(msg: string, transient = false) {
    this.failed++;
    if (transient) this.transient++;
    this.print(`FAIL ${msg}${transient ? " (transient: could not reach / not ready)" : ""}`);
  }

  /** a failure from a thrown error, classified by transientProbeError */
  failOn(msg: string, e: unknown) {
    this.fail(msg, transientProbeError(e));
  }

  /** 0 = passed, PROBE_TRANSIENT_EXIT = only transient failures, 1 = a wrong answer (configuration) */
  get exitCode(): number {
    return probeExitCode(this.failed, this.transient);
  }
}

export function probeExitCode(failed: number, transient: number): number {
  return failed === 0 ? 0 : failed === transient ? PROBE_TRANSIENT_EXIT : 1;
}
