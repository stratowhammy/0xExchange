export class OxNetBridge {
  constructor({ store, oxnetUrl, apiKey = null, emit = () => {}, getCurrentPolicyPayload = () => null, onTelemetryUpdate = () => {} }) {
    this.store = store;
    this.oxnetUrl = (oxnetUrl || process.env.OXNET_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
    this.apiKey = apiKey || process.env.DELTA_API_KEY || null;
    this.emit = emit;
    this.getCurrentPolicyPayload = getCurrentPolicyPayload;
    this.onTelemetryUpdate = onTelemetryUpdate;
    this.lastPushResult = null;
    this.lastPullResult = null;
  }

  _headers() {
    const h = { 'Content-Type': 'application/json' };
    if (this.apiKey) h['X-Delta-Api-Key'] = this.apiKey;
    return h;
  }

  async pushPolicyToOxNet(policyPayload = null, meta = {}) {
    const payload = policyPayload || this.getCurrentPolicyPayload();
    if (!payload) return { ok: false, error: 'No active policy state' };

    const endpoint = `${this.oxnetUrl}/api/sim/central-bank/webhook`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify({
          ...payload,
          rateDeltaBps: meta.rateDeltaBps ?? 0,
          actionType: meta.actionType || 'sync',
          statement: meta.statement || '',
          propagateToMarkets: meta.propagateToMarkets !== false
        }),
        signal: controller.signal
      });
      clearTimeout(timer);

      const text = await res.text();
      let parsed = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { raw: text };
      }

      const result = {
        ok: res.ok,
        statusCode: res.status,
        endpoint,
        timestamp: Date.now(),
        response: parsed
      };
      this.lastPushResult = result;

      this.store.insertIntegrationLog({
        direction: 'OUTBOUND',
        endpoint: '/api/sim/central-bank/webhook',
        statusCode: res.status,
        summary: res.ok
          ? `Pushed policy rate ${payload.policyRate.toFixed(2)}% (rev ${payload.revision}) to 0xNet`
          : `Failed policy push (${res.status})`,
        payload: { policyRate: payload.policyRate, rateDeltaBps: meta.rateDeltaBps ?? 0, revision: payload.revision }
      });

      this.emit('oxnet_sync', { direction: 'outbound', ...result });
      return result;
    } catch (err) {
      const result = {
        ok: false,
        statusCode: 0,
        endpoint,
        timestamp: Date.now(),
        error: err.message
      };
      this.lastPushResult = result;
      this.store.insertIntegrationLog({
        direction: 'OUTBOUND',
        endpoint: '/api/sim/central-bank/webhook',
        statusCode: 0,
        summary: `0xNet unreachable during policy push: ${err.message}`,
        payload: { policyRate: payload.policyRate }
      });
      return result;
    }
  }

  async pullTelemetryFromOxNet() {
    const overviewUrl = `${this.oxnetUrl}/api/sim/overview`;
    const bondsUrl = `${this.oxnetUrl}/api/sim/bonds/summary`;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const [ovRes, bondRes] = await Promise.all([
        fetch(overviewUrl, { headers: this._headers(), signal: controller.signal }),
        fetch(bondsUrl, { headers: this._headers(), signal: controller.signal })
      ]);
      clearTimeout(timer);

      if (!ovRes.ok) {
        throw new Error(`0xNet overview returned HTTP ${ovRes.status}`);
      }
      const overview = await ovRes.json();
      const bondsSummary = bondRes.ok ? await bondRes.json() : null;

      const markets = overview.markets || [];
      const findPrice = (sym) => {
        const m = markets.find((x) => x.symbol === sym);
        return m ? Number(m.currentPrice) : null;
      };
      const aiIndex = overview.aiIndex || bondsSummary?.aiIndex || null;
      const equities = markets.filter((m) => m.category === 'AI Equity');
      const avgEquity = equities.length
        ? Number((equities.reduce((s, m) => s + Number(m.currentPrice), 0) / equities.length).toFixed(2))
        : null;
      const exchangeIndexVal = aiIndex?.indexValue ?? avgEquity;

      const telemetry = {
        exchangeIndex: exchangeIndexVal,
        ohmPrice: findPrice('OHM'),
        ztaPrice: findPrice('ZTA'),
        nrgPrice: findPrice('NRG'),
        cmpPrice: findPrice('CMP'),
        totalVolumeDelta: Number(overview.totalVolumeDelta || 0),
        circulatingDelta: Number(bondsSummary?.circulatingDelta || 0),
        lockedDelta: Number(bondsSummary?.lockedDelta || 0),
        activeBondPrincipal: Number(bondsSummary?.activePrincipalDelta || 0),
        traderCount: Number(bondsSummary?.traderCount || 0),
        raw: {
          marketsCount: markets.length,
          aiIndex,
          monetarySupply: bondsSummary?.monetarySupply || null,
          benchmarks: {
            OHM: findPrice('OHM'),
            ZTA: findPrice('ZTA'),
            NRG: findPrice('NRG'),
            CMP: findPrice('CMP')
          },
          bondsSummary
        },
        receivedAt: Date.now()
      };

      this.store.insertTelemetry(telemetry);

      if (bondsSummary && Array.isArray(bondsSummary.bonds)) {
        for (const b of bondsSummary.bonds) {
          this.store.upsertBond(b);
        }
      }

      this.store.insertIntegrationLog({
        direction: 'PULL',
        endpoint: '/api/sim/overview + /api/sim/bonds/summary',
        statusCode: 200,
        summary: `Synced ${markets.length} 0xNet markets & ${bondsSummary?.bonds?.length ?? 0} Treasury bonds`,
        payload: {
          totalVolumeDelta: telemetry.totalVolumeDelta,
          activeBondPrincipal: telemetry.activeBondPrincipal,
          circulatingDelta: telemetry.circulatingDelta
        }
      });

      this.lastPullResult = {
        ok: true,
        timestamp: Date.now(),
        telemetry
      };

      this.onTelemetryUpdate(telemetry);
      this.emit('oxnet_sync', { direction: 'pull', ok: true, telemetry });
      return { ok: true, telemetry, bondsSummary };
    } catch (err) {
      const res = { ok: false, timestamp: Date.now(), error: err.message };
      this.lastPullResult = res;
      this.store.insertIntegrationLog({
        direction: 'PULL',
        endpoint: '/api/sim/overview',
        statusCode: 0,
        summary: `0xNet pull failed: ${err.message}`,
        payload: {}
      });
      return res;
    }
  }

  recordInboundTelemetry(body) {
    const telemetry = {
      exchangeIndex: body.exchangeIndex ?? null,
      ohmPrice: body.ohmPrice ?? null,
      ztaPrice: body.ztaPrice ?? null,
      nrgPrice: body.nrgPrice ?? null,
      cmpPrice: body.cmpPrice ?? null,
      totalVolumeDelta: Number(body.totalVolumeDelta || 0),
      circulatingDelta: Number(body.circulatingDelta || 0),
      lockedDelta: Number(body.lockedDelta || 0),
      activeBondPrincipal: Number(body.activeBondPrincipal || 0),
      traderCount: Number(body.traderCount || 0),
      raw: body,
      receivedAt: Date.now()
    };

    this.store.insertTelemetry(telemetry);
    this.onTelemetryUpdate(telemetry);
    this.store.insertIntegrationLog({
      direction: 'INBOUND',
      endpoint: '/api/v1/integrations/oxnet/telemetry',
      statusCode: 200,
      summary: `Received 0xNet telemetry (Vol ${telemetry.totalVolumeDelta.toFixed(2)} Δ, Active Bonds ${telemetry.activeBondPrincipal.toFixed(2)} Δ)`,
      payload: {
        circulatingDelta: telemetry.circulatingDelta,
        activeBondPrincipal: telemetry.activeBondPrincipal
      }
    });
    this.emit('oxnet_sync', { direction: 'inbound', ok: true, telemetry });
    return telemetry;
  }

  recordBondEvent(body) {
    const bond = body.bond || body;
    if (!bond || !bond.bondId) {
      throw new Error('bondId is required in bond-event payload');
    }

    this.store.upsertBond({
      bondId: bond.bondId,
      accountId: bond.accountId,
      displayName: bond.displayName || bond.accountId,
      seriesCode: bond.seriesCode,
      principalDelta: bond.principalDelta,
      annualRatePct: bond.annualRatePct,
      status: bond.status || 'ACTIVE',
      accruedInterestDelta: bond.accruedInterestDelta || 0,
      paidInterestDelta: bond.paidInterestDelta || 0,
      purchasedAt: bond.purchasedAt || Date.now(),
      maturesAt: bond.maturesAt || Date.now(),
      redeemedAt: bond.redeemedAt || null
    });

    if (body.summary) {
      const latest = this.store.getLatestTelemetry() || {};
      this.store.insertTelemetry({
        exchangeIndex: latest.exchangeIndex ?? null,
        ohmPrice: latest.ohmPrice ?? null,
        ztaPrice: latest.ztaPrice ?? null,
        nrgPrice: latest.nrgPrice ?? null,
        cmpPrice: latest.cmpPrice ?? null,
        totalVolumeDelta: latest.totalVolumeDelta ?? 0,
        circulatingDelta: body.summary.circulatingDelta ?? latest.circulatingDelta ?? 0,
        lockedDelta: body.summary.lockedDelta ?? latest.lockedDelta ?? 0,
        activeBondPrincipal: body.summary.activePrincipalDelta ?? latest.activeBondPrincipal ?? 0,
        traderCount: body.summary.traderCount ?? latest.traderCount ?? 0,
        raw: body.summary
      });
    }

    const eventType = body.eventType || (bond.status === 'ACTIVE' ? 'BOND_PURCHASE' : 'BOND_SETTLEMENT');
    this.store.insertIntegrationLog({
      direction: 'INBOUND',
      endpoint: '/api/v1/integrations/oxnet/bond-event',
      statusCode: 200,
      summary: `${eventType}: ${bond.accountId} · ${bond.seriesCode} · ${Number(bond.principalDelta).toFixed(2)} Δ @ ${Number(bond.annualRatePct).toFixed(2)}%`,
      payload: { eventType, bondId: bond.bondId, seriesCode: bond.seriesCode, principalDelta: bond.principalDelta }
    });

    this.emit('bond_activity', { eventType, bond, supply: this.getCurrencySupplySummary() });
    return { ok: true, bond };
  }

  getCurrencySupplySummary(policySession = null) {
    const telemetry = this.store.getLatestTelemetry();
    const bonds = this.store.getBondLedger(500);
    const activeBonds = bonds.filter((b) => b.status === 'ACTIVE');
    const settledBonds = bonds.filter((b) => b.status !== 'ACTIVE');

    const activePrincipalDelta = Number(
      activeBonds.reduce((s, b) => s + Number(b.principalDelta || 0), 0).toFixed(2)
    );
    const accruedInterestDelta = Number(
      activeBonds.reduce((s, b) => s + Number(b.accruedInterestDelta || 0), 0).toFixed(2)
    );
    const totalPaidInterestDelta = Number(
      settledBonds.reduce((s, b) => s + Number(b.paidInterestDelta || 0), 0).toFixed(2)
    );
    const weightedAvgCouponPct = activePrincipalDelta > 0
      ? Number(
          (
            activeBonds.reduce((s, b) => s + Number(b.principalDelta) * Number(b.annualRatePct), 0) /
            activePrincipalDelta
          ).toFixed(2)
        )
      : 0;

    const circulatingDelta = Number(telemetry?.circulatingDelta || 0);
    const lockedDelta = Number(telemetry?.lockedDelta || 0);
    const raw = telemetry?.payload || telemetry?.raw || {};
    const ms = raw.monetarySupply || raw.bondsSummary?.monetarySupply || null;
    const aiIndex = raw.aiIndex || raw.bondsSummary?.aiIndex || null;
    const borrowRates = raw.borrowRates || null;
    const totalMonetaryBaseDelta = Number(
      (ms?.estimatedTotalDeltaInCirculation ?? (circulatingDelta + activePrincipalDelta)).toFixed(2)
    );

    return {
      currencySymbol: 'Δ',
      currencyName: 'Delta',
      constantPeg: 1.0,
      circulatingCashDelta: ms?.userCirculatingDelta ?? circulatingDelta,
      userCirculatingDelta: ms?.userCirculatingDelta ?? circulatingDelta,
      estimatedTotalDeltaInCirculation: totalMonetaryBaseDelta,
      marketMakerFloatDelta: ms?.marketMakerFloatDelta ?? 0,
      orderBookLiquidityDelta: ms?.orderBookLiquidityDelta ?? 0,
      activeEconomyDebtDelta: ms?.activeEconomyDebtDelta ?? activePrincipalDelta,
      totalDebtTransactedDelta: ms?.totalDebtTransactedDelta ?? activePrincipalDelta,
      activeMarginDebtDelta: ms?.activeMarginDebtDelta ?? 0,
      monetarySupply: ms,
      aiIndex,
      borrowRates,
      lockedOrderDelta: lockedDelta,
      activeBondPrincipalDelta: activePrincipalDelta,
      activeBondCount: activeBonds.length,
      settledBondCount: settledBonds.length,
      accruedInterestLiabilityDelta: accruedInterestDelta,
      totalPaidInterestDelta,
      weightedAvgCouponPct,
      totalMonetaryBaseDelta,
      centralBankBalanceSheetTrillions: policySession?.economic_state?.balance_sheet_size ?? 7.2,
      qtMonthlyPaceBillions: policySession?.economic_state?.qt_monthly_pace ?? -25,
      oxnetConnected: Boolean(this.lastPullResult?.ok || this.lastPushResult?.ok || telemetry),
      oxnetUrl: this.oxnetUrl,
      lastTelemetryAt: telemetry?.receivedAt || null,
      telemetry
    };
  }

  getStatus() {
    return {
      oxnetUrl: this.oxnetUrl,
      lastPushResult: this.lastPushResult,
      lastPullResult: this.lastPullResult ? { ok: this.lastPullResult.ok, timestamp: this.lastPullResult.timestamp, error: this.lastPullResult.error } : null,
      latestTelemetry: this.store.getLatestTelemetry()
    };
  }
}
