export const OPERATING_MODES = ['ALWAYS_OPEN_24_7', 'MARKET_HOURS_MF'];
export const DEFAULT_OPERATING_MODE = 'ALWAYS_OPEN_24_7';

// Eastern Time (America/New_York) schedule boundaries in minutes from midnight:
// - 7:00 AM (420m) to 7:45 AM (465m): Pre-open batch processing window (no new orders accepted)
// - 7:45 AM (465m) to 2:45 PM (885m): Regular trading & news session (Mon-Fri)
// - All other times (Mon-Fri 2:45 PM–7:00 AM, Sat–Sun): Trading & news halted; orders queued FIFO
export const PRE_OPEN_START_MIN = 7 * 60;       // 07:00 ET
export const MARKET_OPEN_MIN = 7 * 60 + 45;     // 07:45 ET
export const MARKET_CLOSE_MIN = 14 * 60 + 45;   // 14:45 ET
export const PRE_OPEN_WINDOW_MS = 45 * 60 * 1000;
const SAFETY_BUFFER_BEFORE_OPEN_MS = 15 * 1000; // Finish batch 15s before 7:45 AM bell

const ET_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

export function getEasternClock(nowMs = Date.now()) {
  const parts = {};
  for (const p of ET_FORMATTER.formatToParts(new Date(nowMs))) {
    parts[p.type] = p.value;
  }
  const weekday = parts.weekday || 'Mon';
  const rawHour = Number(parts.hour || 0);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(parts.minute || 0);
  const second = Number(parts.second || 0);
  const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
  const secondsSinceMidnight = hour * 3600 + minute * 60 + second;
  const minutesSinceMidnight = secondsSinceMidnight / 60;

  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const ss = String(second).padStart(2, '0');
  const formatted = `${weekday} ${parts.year}-${parts.month}-${parts.day} ${hh}:${mm}:${ss} ET`;

  return {
    weekday,
    isWeekday,
    hour,
    minute,
    second,
    secondsSinceMidnight,
    minutesSinceMidnight,
    formatted
  };
}

export class MarketHoursManager {
  constructor(exchange, { defaultMode = DEFAULT_OPERATING_MODE } = {}) {
    this.exchange = exchange;
    this.store = exchange.store;
    this._draining = false;
    this._lastSpacingMs = null;

    const saved = this.store.getSetting('operating_mode', null);
    if (!saved) {
      this.store.setSetting('operating_mode', defaultMode);
    }
  }

  getMode() {
    const saved = this.store.getSetting('operating_mode', DEFAULT_OPERATING_MODE);
    return OPERATING_MODES.includes(saved) ? saved : DEFAULT_OPERATING_MODE;
  }

  setMode(mode, nowMs = Date.now()) {
    const normalized = String(mode || '').trim().toUpperCase();
    if (!OPERATING_MODES.includes(normalized)) {
      throw new Error(`Invalid operating mode "${mode}". Allowed: ${OPERATING_MODES.join(', ')}`);
    }
    this.store.setSetting('operating_mode', normalized);
    const status = this.getStatus(nowMs);
    this.exchange._emit('market_hours', status);
    return status;
  }

  /**
   * Computes current session phase, order acceptance permissions, and pre-open batch timing.
   */
  getStatus(nowMs = Date.now()) {
    const mode = this.getMode();
    const et = getEasternClock(nowMs);
    const queue = this.store.getAfterHoursQueueCounts();

    if (mode === 'ALWAYS_OPEN_24_7') {
      return {
        mode,
        phase: 'OPEN_24_7',
        label: '24/7 Continuous',
        marketOpen: true,
        newsOpen: true,
        acceptsLiveOrders: true,
        acceptsBackOrders: false,
        preOpenCutoff: false,
        preOpenRemainingMs: 0,
        lastBatchSpacingMs: this._lastSpacingMs,
        etTime: et.formatted,
        etClock: et,
        queue
      };
    }

    // MARKET_HOURS_MF: Mon–Fri 7:45 AM – 2:45 PM EST, Pre-Open Batch 7:00 AM – 7:45 AM EST
    let phase = 'CLOSED_ACCEPTING_BACKORDERS';
    let label = 'After-Hours · Orders Queued';
    let marketOpen = false;
    let newsOpen = false;
    let acceptsLiveOrders = false;
    let acceptsBackOrders = true;
    let preOpenCutoff = false;
    let preOpenRemainingMs = 0;

    if (et.isWeekday && et.minutesSinceMidnight >= MARKET_OPEN_MIN && et.minutesSinceMidnight < MARKET_CLOSE_MIN) {
      phase = 'OPEN';
      label = 'Market Open (7:45 AM–2:45 PM ET)';
      marketOpen = true;
      newsOpen = true;
      acceptsLiveOrders = true;
      acceptsBackOrders = false;
      preOpenCutoff = false;
    } else if (et.isWeekday && et.minutesSinceMidnight >= PRE_OPEN_START_MIN && et.minutesSinceMidnight < MARKET_OPEN_MIN) {
      phase = 'PRE_OPEN_BATCH';
      label = 'Pre-Open Batch (7:00–7:45 AM ET · Cutoff Active)';
      marketOpen = false;
      newsOpen = false;
      acceptsLiveOrders = false;
      acceptsBackOrders = false;
      preOpenCutoff = true;
      preOpenRemainingMs = Math.max(0, (MARKET_OPEN_MIN * 60 - et.secondsSinceMidnight) * 1000);
    }

    return {
      mode,
      phase,
      label,
      marketOpen,
      newsOpen,
      acceptsLiveOrders,
      acceptsBackOrders,
      preOpenCutoff,
      preOpenRemainingMs,
      lastBatchSpacingMs: this._lastSpacingMs,
      etTime: et.formatted,
      etClock: et,
      queue
    };
  }

  /**
   * Evaluates whether an incoming trade should execute immediately, queue as a back-order,
   * or be rejected during the 7:00–7:45 AM ET pre-open cutoff.
   */
  checkOrderGate(nowMs = Date.now()) {
    const status = this.getStatus(nowMs);
    if (status.acceptsLiveOrders) {
      return { action: 'EXECUTE_LIVE', status };
    }
    if (status.preOpenCutoff) {
      return {
        action: 'REJECT_CUTOFF',
        status,
        error:
          'Pre-open order cutoff active (7:00–7:45 AM EST). No new trades are accepted while queued orders are processed; markets open at 7:45 AM EST.'
      };
    }
    return { action: 'QUEUE_BACKORDER', status };
  }

  enqueueBackOrder({ accountId, orderKind, symbol, payload, nowMs = Date.now() }) {
    const gate = this.checkOrderGate(nowMs);
    if (gate.action === 'REJECT_CUTOFF') {
      const err = new Error(gate.error);
      err.statusCode = 423;
      throw err;
    }
    // Validate account exists before accepting into back-order queue
    const acct = this.store.getAccount(accountId);
    if (!acct) throw new Error(`Unknown account: ${accountId}`);

    const cleanSym = this.exchange.etfs?.isEtfSymbol(symbol) || symbol === '0XAI'
      ? String(symbol).trim().toUpperCase()
      : this.exchange.normalizeTicker(symbol);
    if (!cleanSym) throw new Error(`Unknown market symbol: ${symbol}`);

    const queued = this.store.enqueueAfterHoursOrder({
      accountId,
      orderKind,
      symbol: cleanSym,
      payload: { ...payload, symbol: cleanSym },
      receivedAt: nowMs
    });

    const counts = this.store.getAfterHoursQueueCounts();
    this.exchange._emit('backorder_queue', {
      action: 'ENQUEUED',
      order: queued,
      queue: counts
    });

    return {
      queued: true,
      status: 'QUEUED_AFTER_HOURS',
      queueId: queued.queueId,
      queuePosition: counts.pendingTotal,
      order: queued,
      message: `Market closed — order #${queued.queueId} queued in FIFO order for 7:00–7:45 AM EST pre-open processing.`
    };
  }

  /**
   * Schedules all pending QUEUED back-orders evenly across the remaining 45-minute
   * pre-open window (7:00–7:45 AM EST) to prevent database bottlenecks while preserving
   * exact FIFO receipt order (`id ASC`).
   */
  schedulePreOpenBatch(nowMs = Date.now(), { windowMsOverride = null } = {}) {
    const queued = this.store.getAfterHoursOrdersByStatus('QUEUED', 10_000);
    if (queued.length === 0) {
      return { scheduledCount: 0, spacingMs: this._lastSpacingMs || 0, assignments: [] };
    }

    const status = this.getStatus(nowMs);
    let effectiveWindowMs;
    if (windowMsOverride !== null && windowMsOverride !== undefined) {
      effectiveWindowMs = Math.max(0, Number(windowMsOverride));
    } else if (status.phase === 'PRE_OPEN_BATCH' && status.preOpenRemainingMs > 0) {
      effectiveWindowMs = Math.max(1000, status.preOpenRemainingMs - SAFETY_BUFFER_BEFORE_OPEN_MS);
    } else if (status.marketOpen) {
      // Catch-up drain if switching to 24/7 or arriving right after 7:45 AM: space softly (50ms) to avoid DB spike
      effectiveWindowMs = Math.min(30_000, queued.length * 50);
    } else {
      // Fallback: full 45-minute window minus 15s cushion
      effectiveWindowMs = PRE_OPEN_WINDOW_MS - SAFETY_BUFFER_BEFORE_OPEN_MS;
    }

    const spacingMs =
      queued.length <= 1 || effectiveWindowMs === 0
        ? 0
        : Math.max(50, Math.floor(effectiveWindowMs / queued.length));

    const assignments = queued.map((item, idx) => ({
      queueId: item.queueId,
      scheduledForAt: nowMs + idx * spacingMs
    }));

    this.store.scheduleAfterHoursBatch(assignments);
    this._lastSpacingMs = spacingMs;

    this.store.insertEvent({
      eventType: 'PRE_OPEN_BATCH',
      symbol: null,
      headline: `Pre-open batch scheduled ${assignments.length} back-orders in FIFO order (1 order every ${(spacingMs / 1000).toFixed(2)}s)`,
      details: { scheduledCount: assignments.length, spacingMs, windowMs: effectiveWindowMs },
      timestamp: nowMs
    });

    this.exchange._emit('backorder_queue', {
      action: 'BATCH_SCHEDULED',
      scheduledCount: assignments.length,
      spacingMs,
      queue: this.store.getAfterHoursQueueCounts()
    });

    return { scheduledCount: assignments.length, spacingMs, assignments };
  }

  _executeQueuedItem(item, nowMs) {
    const p = item.payload || {};
    if (item.orderKind === 'SPOT') {
      const res = this.exchange.submitOrder({
        accountId: item.accountId,
        symbol: item.symbol,
        side: p.side,
        type: p.type || 'LIMIT',
        price: p.price !== undefined && p.price !== null ? Number(p.price) : null,
        quantity: Number(p.quantity),
        takeProfitPrice: p.takeProfitPrice ?? null,
        stopLossPrice: p.stopLossPrice ?? null,
        enforceBand: false, // Queued after-hours orders execute cleanly even if earlier FIFO orders shifted mid
        propagate: p.propagate !== false,
        clientOrderId: p.clientOrderId || `BACKORDER-${item.queueId}`,
        timestamp: nowMs
      });
      return {
        orderId: res.order.orderId,
        status: res.order.status,
        filledQuantity: res.order.filledQuantity,
        priceAfter: res.priceAfter
      };
    }
    if (item.orderKind === 'MARGIN_OPEN') {
      const res = this.exchange.margin.openPosition({
        accountId: item.accountId,
        symbol: item.symbol,
        side: p.side,
        leverage: Number(p.leverage),
        quantity: Number(p.quantity),
        takeProfitPrice: p.takeProfitPrice ?? null,
        stopLossPrice: p.stopLossPrice ?? null,
        timestamp: nowMs
      });
      return {
        positionId: res.position.positionId,
        entryPrice: res.position.entryPrice,
        liquidationPrice: res.position.liquidationPrice
      };
    }
    if (item.orderKind === 'MARGIN_CLOSE') {
      const res = this.exchange.margin.closePosition({
        accountId: item.accountId,
        positionId: p.positionId,
        now: nowMs
      });
      return {
        positionId: res.position.positionId,
        realizedPnlDelta: res.realizedPnlDelta
      };
    }
    if (item.orderKind === 'INDEX_BUY' || item.orderKind === 'ETF_BUY') {
      const res = this.exchange.etfs
        ? this.exchange.etfs.buyEtf({
            accountId: item.accountId,
            etfSymbol: p.etfSymbol || item.symbol || '0XAI',
            amountDelta: Number(p.amountDelta),
            timestamp: nowMs
          })
        : this.exchange.buyIndexFund({
            accountId: item.accountId,
            amountDelta: Number(p.amountDelta),
            timestamp: nowMs
          });
      return { shares: res.shares, indexValue: res.index?.indexValue, nav: res.nav };
    }
    if (item.orderKind === 'INDEX_SELL' || item.orderKind === 'ETF_SELL') {
      const res = this.exchange.etfs
        ? this.exchange.etfs.sellEtf({
            accountId: item.accountId,
            etfSymbol: p.etfSymbol || item.symbol || '0XAI',
            shares: Number(p.shares),
            timestamp: nowMs
          })
        : this.exchange.sellIndexFund({
            accountId: item.accountId,
            shares: Number(p.shares),
            timestamp: nowMs
          });
      return { proceedsDelta: res.proceedsDelta, indexValue: res.index?.indexValue, nav: res.nav };
    }
    throw new Error(`Unsupported queued order kind: ${item.orderKind}`);
  }

  /**
   * Executes due SCHEDULED back-orders in strict FIFO receipt order (`id ASC`),
   * capped at `maxPerTick` per tick to prevent SQLite write contention.
   */
  processDueBackOrders(nowMs = Date.now(), { maxPerTick = 5 } = {}) {
    if (this._draining) return { executed: [], failed: [] };
    this._draining = true;
    const executed = [];
    const failed = [];
    try {
      const due = this.store.getDueScheduledAfterHoursOrders(nowMs, maxPerTick);
      for (const item of due) {
        try {
          const result = this._executeQueuedItem(item, nowMs);
          const done = this.store.completeAfterHoursOrder(item.queueId, {
            status: 'EXECUTED',
            executedAt: nowMs,
            result
          });
          executed.push(done);
        } catch (err) {
          const errRow = this.store.completeAfterHoursOrder(item.queueId, {
            status: 'FAILED',
            executedAt: nowMs,
            errorMessage: err.message
          });
          failed.push(errRow);
        }
      }

      if (executed.length > 0 || failed.length > 0) {
        this.exchange._emit('backorder_queue', {
          action: 'PROCESSED',
          executedCount: executed.length,
          failedCount: failed.length,
          queue: this.store.getAfterHoursQueueCounts()
        });
      }
    } finally {
      this._draining = false;
    }
    return { executed, failed };
  }

  /**
   * Called periodically by the exchange daemon (every 250ms):
   * - During 7:00–7:45 AM ET (PRE_OPEN_BATCH), schedules QUEUED orders across the 45m window and drains due orders.
   * - If OPEN (or 24/7) and any leftover orders exist, drains them smoothly so nothing is stranded.
   */
  tick(nowMs = Date.now()) {
    const status = this.getStatus(nowMs);
    if (status.phase === 'PRE_OPEN_BATCH' || status.marketOpen) {
      if (status.queue.QUEUED > 0) {
        this.schedulePreOpenBatch(nowMs);
      }
      if (this.store.getAfterHoursQueueCounts().SCHEDULED > 0) {
        return this.processDueBackOrders(nowMs, { maxPerTick: 5 });
      }
    }
    return { executed: [], failed: [] };
  }

  /**
   * Admin helper to immediately schedule and drain all queued back-orders in strict FIFO order.
   */
  drainAllNow(nowMs = Date.now()) {
    this.schedulePreOpenBatch(nowMs, { windowMsOverride: 0 });
    const allExecuted = [];
    const allFailed = [];
    let guard = 0;
    while (guard++ < 5000) {
      const { executed, failed } = this.processDueBackOrders(nowMs + 1, { maxPerTick: 25 });
      allExecuted.push(...executed);
      allFailed.push(...failed);
      if (executed.length === 0 && failed.length === 0) break;
    }
    return {
      executedCount: allExecuted.length,
      failedCount: allFailed.length,
      executed: allExecuted,
      failed: allFailed
    };
  }
}
