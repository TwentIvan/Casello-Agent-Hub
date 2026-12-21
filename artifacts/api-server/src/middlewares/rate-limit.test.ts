import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixedWindowCounter } from "./rate-limit";

// Contatore in memoria: la mappa non deve crescere senza limite né essere scandita tutta a ogni richiesta.

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("fixedWindowCounter", () => {
  it("conta per chiave e si azzera a fine finestra", () => {
    const c = fixedWindowCounter({ limit: 2, windowMs: 60_000 });
    expect(c.consume("a").ok).toBe(true);
    expect(c.consume("a").ok).toBe(true);
    const over = c.consume("a");
    expect(over.ok).toBe(false);
    expect(over.retryAfterSec).toBe(60);
    expect(c.consume("b").ok).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(c.consume("a").ok).toBe(true);
  });

  it("le finestre scadute si tolgono con la pulizia periodica, non a ogni richiesta", () => {
    const c = fixedWindowCounter({ limit: 5, windowMs: 60_000 });
    for (let i = 0; i < 1500; i++) c.consume(`k${i}`);
    expect(c.size()).toBe(1500);
    // Ancora dentro la finestra: nessuna chiave è scaduta, nessuna sparisce
    vi.advanceTimersByTime(30_000);
    c.consume("x");
    expect(c.size()).toBe(1501);
    // Finestre scadute: alla prima richiesta dopo l'intervallo di pulizia restano solo le chiavi vive
    vi.advanceTimersByTime(31_000);
    c.consume("y");
    expect(c.size()).toBe(2);
  });

  it("oltre il numero massimo di chiavi si toglie la più vecchia: la memoria resta limitata", () => {
    const c = fixedWindowCounter({ limit: 5, windowMs: 60_000, maxKeys: 100 });
    for (let i = 0; i < 1000; i++) c.consume(`k${i}`);
    expect(c.size()).toBe(100);
    // Le chiavi recenti hanno ancora il loro conteggio
    for (let i = 0; i < 4; i++) c.consume("k999");
    expect(c.consume("k999").ok).toBe(false);
  });

  it("reset svuota tutto", () => {
    const c = fixedWindowCounter({ limit: 1, windowMs: 60_000 });
    c.consume("a");
    c.reset();
    expect(c.size()).toBe(0);
    expect(c.consume("a").ok).toBe(true);
  });
});
