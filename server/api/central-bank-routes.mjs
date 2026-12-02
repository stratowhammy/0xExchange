import { parseRequestParams, resolveEffectiveAccountId, sendJson } from './opex-routes.mjs';

export async function handleCentralBankRoute(req, res, urlObj, exchange) {
  const pathname = urlObj.pathname;
  const method = req.method;

  try {
    // ---- Central Bank State & Integration ----

    if (method === 'GET' && pathname === '/api/sim/central-bank/state') {
      const refresh = urlObj.searchParams.get('refresh') === '1';
      if (refresh) {
        const synced = await exchange.bonds.syncFromDeltaCb({ propagateToMarkets: false });
        return sendJson(res, 200, {
          ...synced.policy,
          liveConnected: synced.ok,
          syncError: synced.ok ? null : synced.error
        });
      }
      return sendJson(res, 200, exchange.bonds.getPolicyState());
    }

    if (method === 'POST' && pathname === '/api/sim/central-bank/webhook') {
      const params = await parseRequestParams(req, urlObj);
      if (params.actionType === 'startup' || params.actionType === 'sync') {
        const local = exchange.bonds.getPolicyState();
        const remoteTs = Number(params.policyUpdatedAt ?? params.updatedAt ?? 0);
        if (local.source !== 'default_seed' && Number(local.updatedAt || 0) > remoteTs + 500) {
          exchange.bonds.pushPolicyToDeltaCb(local).catch(() => {});
          return sendJson(res, 200, {
            ok: true,
            preservedLocal: true,
            policyRate: local.policyRate,
            rateDeltaBps: 0,
            offerings: local.offerings,
            marketReactions: []
          });
        }
      }
      const result = exchange.bonds.applyCentralBankUpdate(params, {
        propagateToMarkets: params.propagateToMarkets !== false
      });
      return sendJson(res, 200, {
        ok: true,
        policyRate: result.policy.policyRate,
        rateDeltaBps: result.rateDeltaBps,
        offerings: result.policy.offerings,
        marketReactions: result.marketReactions
      });
    }

    if (method === 'POST' && pathname === '/api/sim/central-bank/sync') {
      const denial = exchange.auth.requireCentralBankAccess(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const pull = await exchange.bonds.syncFromDeltaCb({ propagateToMarkets: false });
      const push = await exchange.bonds.pushTelemetryToDeltaCb();
      return sendJson(res, 200, {
        ok: Boolean(pull.ok || push.ok),
        pull,
        push,
        policy: pull.policy
      });
    }

    if (method === 'POST' && pathname === '/api/sim/central-bank/action') {
      const denial = exchange.auth.requireCentralBankAccess(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const actionMap = {
        'rate-decision': '/api/v1/actions/rate-decision',
        guidance: '/api/v1/actions/guidance',
        'balance-sheet': '/api/v1/actions/balance-sheet',
        'fx-intervention': '/api/v1/actions/fx-intervention',
        'inject-event': '/api/v1/actions/inject-event',
        reset: '/api/v1/actions/reset'
      };
      const targetEndpoint = actionMap[params.action];
      if (!targetEndpoint) {
        return sendJson(res, 400, { error: `Unsupported Central Bank action: ${params.action}` });
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      try {
        const cbRes = await fetch(`${exchange.bonds.deltaCbUrl}${targetEndpoint}`, {
          method: 'POST',
          headers: exchange.bonds._deltaCbHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(params.payload || params),
          signal: controller.signal
        });
        const cbJson = await cbRes.json();
        if (!cbRes.ok) {
          return sendJson(res, cbRes.status, cbJson);
        }
        if (cbJson.policy) {
          exchange.bonds.applyCentralBankUpdate(
            { ...cbJson.policy, rateDeltaBps: cbJson.rateDeltaBps ?? 0 },
            { propagateToMarkets: params.action === 'rate-decision' }
          );
        }
        return sendJson(res, 200, {
          ok: true,
          ...cbJson,
          localPolicy: exchange.bonds.getPolicyState()
        });
      } finally {
        clearTimeout(timer);
      }
    }

    if (method === 'GET' && pathname === '/api/sim/central-bank/autopilot') {
      return sendJson(res, 200, {
        autopilot: exchange.bonds.getAutopilotConfig(),
        policy: exchange.bonds.getPolicyState()
      });
    }

    if (method === 'POST' && pathname === '/api/sim/central-bank/autopilot') {
      const denial = exchange.auth.requireCentralBankAccess(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const autopilot = exchange.bonds.setAutopilotConfig({
        enabled: params.enabled,
        mode: params.mode,
        baseIntervalMs: params.baseIntervalMs
      });
      return sendJson(res, 200, {
        ok: true,
        autopilot,
        policy: exchange.bonds.getPolicyState()
      });
    }

    if (method === 'POST' && pathname === '/api/sim/central-bank/autopilot/step') {
      const denial = exchange.auth.requireCentralBankAccess(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      if (params.mode) {
        exchange.bonds.setAutopilotConfig({ mode: params.mode });
      }
      const resStep = exchange.bonds.runAutopilotStep({
        propagateToMarkets: params.propagateToMarkets !== false
      });
      await exchange.bonds.pushPolicyToDeltaCb(resStep.policy, {
        rateDeltaBps: resStep.rateDeltaBps,
        statement: resStep.autopilot?.lastActionSummary,
        botMode: resStep.autopilot?.mode,
        qtQeLabel: resStep.autopilot?.qtQeStance
      });
      return sendJson(res, 200, { ok: true, ...resStep });
    }

    // ---- Delta Treasury Bonds ----

    if (method === 'GET' && pathname === '/api/sim/bonds/offerings') {
      const policy = exchange.bonds.getPolicyState();
      return sendJson(res, 200, {
        policyRate: policy.policyRate,
        yieldCurve: policy.yieldCurve,
        revision: policy.revision,
        updatedAt: policy.updatedAt,
        deltaCbUrl: policy.deltaCbUrl,
        offerings: policy.offerings
      });
    }

    if (method === 'GET' && pathname === '/api/sim/bonds/portfolio') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      return sendJson(res, 200, exchange.bonds.getPortfolioBonds(accountId));
    }

    if (method === 'GET' && pathname === '/api/sim/bonds/summary') {
      return sendJson(res, 200, exchange.bonds.getBondsSummary());
    }

    if (method === 'POST' && pathname === '/api/sim/bonds/buy') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const bond = exchange.bonds.buyBond({
        accountId,
        seriesCode: params.seriesCode,
        principalDelta: Number(params.principalDelta)
      });
      return sendJson(res, 201, {
        ok: true,
        bond,
        portfolio: exchange.getPortfolio(accountId)
      });
    }

    if (method === 'POST' && pathname === '/api/sim/bonds/redeem') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const result = exchange.bonds.redeemBond({
        accountId,
        bondId: params.bondId
      });
      return sendJson(res, 200, {
        ok: true,
        ...result,
        portfolio: exchange.getPortfolio(accountId)
      });
    }

    if (method === 'POST' && pathname === '/api/sim/bonds/settle') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const settled = params.advanceMs
        ? exchange.bonds.fastForwardBonds({
            accountId: params.accountId || null,
            bondId: params.bondId || null,
            advanceMs: Number(params.advanceMs)
          })
        : exchange.bonds.settleMaturedBonds();
      return sendJson(res, 200, { ok: true, settledCount: settled.length, settled });
    }

    return false;
  } catch (err) {
    return sendJson(res, err.statusCode || 400, { error: err.message });
  }
}
