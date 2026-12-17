import { describe, expect, it } from "vitest";
import { isNetworkFailure, isRunnerLost, isSetupStep } from "./ci-retry";
import { pendingSince } from "./ci-state";

describe("CI fallita per la rete", () => {
  it("riconosce i passi di preparazione, non test e build", () => {
    for (const s of ["Run npm ci", "Run pnpm install --frozen-lockfile", "Run actions/checkout@v4", "Run actions/setup-node@v4", "Set up job", "Installa le dipendenze", "Run npx playwright install chromium"])
      expect(isSetupStep(s), s).toBe(true);
    for (const s of ["Run npx vitest run", "Run npm run build", "Run npm test", "Test installazione", "Run pnpm run typecheck"]) expect(isSetupStep(s), s).toBe(false);
  });

  it("riconosce gli errori di rete e del runner", () => {
    expect(isNetworkFailure("npm error code EIDLETIMEOUT\nnpm error Idle timeout reached for host `registry.npmjs.org:443`")).toBe(true);
    expect(isNetworkFailure("npm error code ERESOLVE\nnpm error could not resolve dependency")).toBe(false);
    expect(isNetworkFailure("npm error code E404")).toBe(false);
    expect(isRunnerLost("The hosted runner lost communication with the server.")).toBe(true);
    expect(isRunnerLost("AssertionError: expected 1 to be 2")).toBe(false);
  });

  it("attesa contata dall'ultimo tra commit, rilancio e avvio dei check in corso", () => {
    const commit = new Date("2026-12-02T16:00:00Z");
    const check = (status: string, startedAt: string | null) => ({ id: 1, name: "t", status, conclusion: null, jobId: 1, runId: 1, startedAt });
    expect(pendingSince({ checks: [check("completed", "2026-12-05T00:00:00Z"), check("queued", null)], statuses: [] }, commit, null)).toEqual(commit);
    expect(pendingSince({ checks: [check("in_progress", "2026-12-17T19:48:00Z")], statuses: [] }, commit, null)).toEqual(new Date("2026-12-17T19:48:00Z"));
    expect(pendingSince({ checks: [], statuses: [] }, commit, new Date("2026-12-03T00:00:00Z"))).toEqual(new Date("2026-12-03T00:00:00Z"));
  });
});
