/**
 * Staggered 15-minute market activity scheduler.
 * Across 24 securities, each security is assigned a deterministic staggered slot
 * spaced by 900,000 ms / 24 = 37,500 ms (37.5 seconds) so every 15 minutes
 * each security processes the buy/sell order closest to its current price
 * and replaces it with a new order 5% from the new price.
 */
export const CYCLE_DURATION_MS = 15 * 60 * 1000; // 900,000 ms = 15 minutes

export class StaggeredScheduler {
  constructor(exchange, { speedMultiplier = 1, paused = false, epochStart = Date.now() } = {}) {
    this.exchange = exchange;
    this.speedMultiplier = speedMultiplier;
    this.paused = paused;
    this.epochStart = epochStart;
    this.timer = null;
    this.slots = [];
    this._initSlots(epochStart);
  }

  _initSlots(baseTime = Date.now()) {
    const symbols = this.exchange.getAllSymbols();
    const effectiveCycle = this.effectiveCycleMs();
    const spacingMs = Math.round(effectiveCycle / symbols.length);

    this.slots = symbols.map((symbol, index) => ({
      symbol,
      slotIndex: index,
      offsetMs: (index + 1) * spacingMs,
      nextTickAt: baseTime + (index + 1) * spacingMs,
      lastTickAt: null,
      tickCount: 0
    }));
  }

  effectiveCycleMs() {
    return Math.max(2400, Math.round(CYCLE_DURATION_MS / this.speedMultiplier));
  }

  slotIntervalMs() {
    return Math.round(this.effectiveCycleMs() / Math.max(1, this.slots.length));
  }

  setSpeed(speedMultiplier) {
    const allowed = Number(speedMultiplier);
    if (!Number.isFinite(allowed) || allowed <= 0 || allowed > 120) {
      throw new Error('speedMultiplier must be between 0.1 and 120');
    }
    this.speedMultiplier = allowed;
    const now = Date.now();
    const effectiveCycle = this.effectiveCycleMs();
    const spacingMs = Math.round(effectiveCycle / Math.max(1, this.slots.length));
    this.slots.forEach((slot, idx) => {
      slot.offsetMs = (idx + 1) * spacingMs;
      slot.nextTickAt = now + (idx + 1) * spacingMs;
    });
    return this.getSchedule();
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    return this.getSchedule();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.paused) return;
      if (this.exchange.marketHours && !this.exchange.marketHours.getStatus().marketOpen) return;
      this.checkDueTicks(Date.now());
    }, 1000);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  checkDueTicks(now = Date.now()) {
    const executed = [];
    const cycleMs = this.effectiveCycleMs();

    for (const slot of this.slots) {
      if (now >= slot.nextTickAt) {
        const result = this.exchange.processScheduledTick(slot.symbol, { timestamp: now });
        slot.lastTickAt = now;
        slot.tickCount += 1;
        while (slot.nextTickAt <= now) {
          slot.nextTickAt += cycleMs;
        }
        executed.push(result);
      }
    }
    return executed;
  }

  triggerSymbolNow(symbol) {
    const cleanSymbol = this.exchange.normalizeTicker(symbol);
    const slot = this.slots.find((s) => s.symbol === cleanSymbol);
    if (!slot) {
      throw new Error(`Unknown symbol: ${symbol}`);
    }
    const now = Date.now();
    const result = this.exchange.processScheduledTick(cleanSymbol, { timestamp: now });
    slot.lastTickAt = now;
    slot.tickCount += 1;
    slot.nextTickAt = now + this.effectiveCycleMs();
    return result;
  }

  triggerNextNow() {
    if (this.slots.length === 0) return null;
    let nextSlot = this.slots[0];
    for (const slot of this.slots) {
      if (slot.nextTickAt < nextSlot.nextTickAt) {
        nextSlot = slot;
      }
    }
    return this.triggerSymbolNow(nextSlot.symbol);
  }

  getSchedule(now = Date.now()) {
    const sorted = [...this.slots].sort((a, b) => a.nextTickAt - b.nextTickAt);
    return {
      cycleDurationMs: CYCLE_DURATION_MS,
      effectiveCycleMs: this.effectiveCycleMs(),
      slotSpacingMs: this.slotIntervalMs(),
      speedMultiplier: this.speedMultiplier,
      paused: this.paused,
      marketHours: this.exchange.marketHours ? this.exchange.marketHours.getStatus() : null,
      slots: sorted.map((s) => ({
        symbol: s.symbol,
        slotIndex: s.slotIndex,
        nextTickAt: s.nextTickAt,
        msRemaining: Math.max(0, s.nextTickAt - now),
        lastTickAt: s.lastTickAt,
        tickCount: s.tickCount
      }))
    };
  }
}
