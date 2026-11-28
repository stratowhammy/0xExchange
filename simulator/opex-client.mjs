/**
 * Lightweight OPEX REST API Client for Node 22+ (uses global fetch).
 * Works against both our local OPEX-compatible server and a Dockerized opexdev/core API gateway.
 */
export class OpexClient {
  constructor(baseUrl, { accountId = 'MARKET_MAKER', bearerToken = null } = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.accountId = accountId;
    this.bearerToken = bearerToken;
  }

  _headers(extra = {}) {
    const headers = {
      'X-Account-Id': this.accountId,
      ...extra
    };
    if (this.bearerToken) {
      headers.Authorization = `Bearer ${this.bearerToken}`;
    }
    return headers;
  }

  async getPrice(symbol = null) {
    const q = symbol ? `?symbol=${encodeURIComponent(symbol)}` : '';
    const res = await fetch(`${this.baseUrl}/api/v3/ticker/price${q}`, { headers: this._headers() });
    if (!res.ok) throw new Error(`GET /api/v3/ticker/price failed: ${res.status}`);
    return res.json();
  }

  async getDepth(symbol, limit = 20) {
    const res = await fetch(
      `${this.baseUrl}/api/v3/depth?symbol=${encodeURIComponent(symbol)}&limit=${limit}`,
      { headers: this._headers() }
    );
    if (!res.ok) throw new Error(`GET /api/v3/depth failed: ${res.status}`);
    return res.json();
  }

  async createOrder({ symbol, side, type = 'LIMIT', quantity, price = null, timeInForce = 'GTC', enforceBand = false, propagate = true }) {
    const params = new URLSearchParams();
    params.append('symbol', symbol);
    params.append('side', side);
    params.append('type', type);
    params.append('timeInForce', timeInForce);
    params.append('quantity', String(quantity));
    params.append('timestamp', String(Date.now()));
    params.append('enforceBand', String(enforceBand));
    params.append('propagate', String(propagate));
    if (price !== null && price !== undefined) {
      params.append('price', String(price));
    }

    const res = await fetch(`${this.baseUrl}/api/v3/order`, {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: params.toString()
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(`POST /api/v3/order failed (${res.status}): ${data.msg || JSON.stringify(data)}`);
    }
    return data;
  }
}
