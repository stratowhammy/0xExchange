import crypto from 'node:crypto';

export const DEFAULT_STUDENT_PASSWORD = process.env.DEFAULT_STUDENT_PASSWORD || 'aix2026';
export const DEFAULT_ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin2026';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

const FIXED_ACCOUNT_NUMBERS = {
  MARKET_MAKER: '000000',
  ETF_VAULT: '000001',
  alice: '100101',
  bob: '100102',
  charlie: '100103',
  diana: '100104',
  evan: '100105',
  admin: '900001'
};

export class AuthManager {
  constructor(exchange) {
    this.exchange = exchange;
    this.store = exchange.store;
    this.ensureSystemAndDefaultCredentials();
  }

  hashPassword(plain) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(plain), salt, 32).toString('hex');
    return `${salt}:${derived}`;
  }

  verifyPassword(plain, stored) {
    if (!stored || !stored.includes(':')) return false;
    const [salt, hashHex] = stored.split(':');
    if (!salt || !hashHex) return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(plain || ''), salt, 32);
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  }

  generateUniqueAccountNumber() {
    for (let attempt = 0; attempt < 200; attempt++) {
      const candidate = String(100000 + crypto.randomInt(0, 799999));
      if (!this.store.getAccountByNumber(candidate)) {
        return candidate;
      }
    }
    throw new Error('Unable to allocate unique 6-digit account number');
  }

  ensureSystemAndDefaultCredentials() {
    const now = Date.now();
    // Ensure ETF Vault custodial account exists
    if (!this.store.getAccount('ETF_VAULT')) {
      this.store.upsertAccount({
        id: 'ETF_VAULT',
        displayName: 'AIX ETF Collateral Vault',
        role: 'SYSTEM',
        initialDelta: 0,
        createdAt: now,
        accountNumber: FIXED_ACCOUNT_NUMBERS.ETF_VAULT
      });
    }

    // Ensure Admin account exists
    if (!this.store.getAccount('admin')) {
      this.store.upsertAccount({
        id: 'admin',
        displayName: 'Exchange Administrator',
        role: 'ADMIN',
        initialDelta: 100000,
        createdAt: now,
        accountNumber: FIXED_ACCOUNT_NUMBERS.admin,
        passwordHash: this.hashPassword(DEFAULT_ADMIN_PASSWORD)
      });
      this.store.setBalance('admin', this.exchange.fiat.symbol, 100000, 0);
    }

    // Backfill missing 6-digit account numbers or password hashes on all accounts
    const rows = this.store.db
      .prepare('SELECT id, role, account_number AS accountNumber, password_hash AS passwordHash FROM accounts')
      .all();
    for (const row of rows) {
      let nextNum = row.accountNumber;
      let nextHash = row.passwordHash;
      if (!nextNum) {
        const preferred = FIXED_ACCOUNT_NUMBERS[row.id];
        nextNum = preferred && !this.store.getAccountByNumber(preferred) ? preferred : this.generateUniqueAccountNumber();
      }
      if (!nextHash && row.role !== 'MARKET_MAKER' && row.role !== 'SYSTEM') {
        nextHash = this.hashPassword(row.role === 'ADMIN' ? DEFAULT_ADMIN_PASSWORD : DEFAULT_STUDENT_PASSWORD);
      }
      if (nextNum !== row.accountNumber || nextHash !== row.passwordHash) {
        this.store.setAccountCredentials(row.id, {
          accountNumber: nextNum !== row.accountNumber ? nextNum : null,
          passwordHash: nextHash !== row.passwordHash ? nextHash : null
        });
      }
    }
  }

  login({ username, password }, now = Date.now()) {
    const cleanId = String(username || '').trim();
    if (!cleanId || !password) {
      const err = new Error('Username/Account # and password are required.');
      err.statusCode = 400;
      throw err;
    }

    const acct = this.store.getAccountWithAuth(cleanId);
    if (!acct || acct.role === 'MARKET_MAKER' || acct.role === 'SYSTEM') {
      const err = new Error('Invalid credentials.');
      err.statusCode = 401;
      throw err;
    }

    if (!this.verifyPassword(password, acct.passwordHash)) {
      const err = new Error('Invalid username/account number or password.');
      err.statusCode = 401;
      throw err;
    }

    this.store.purgeExpiredSessions(now);
    const token = crypto.randomBytes(24).toString('hex');
    const session = this.store.createSession({
      token,
      accountId: acct.id,
      role: acct.role,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS
    });

    return {
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      account: {
        id: acct.id,
        displayName: acct.displayName,
        role: acct.role,
        accountNumber: acct.accountNumber,
        isGovernor: Boolean(acct.isGovernor)
      }
    };
  }

  getSession(token, now = Date.now()) {
    if (!token) return null;
    const sess = this.store.getSession(token);
    if (!sess) return null;
    if (sess.expiresAt <= now) {
      this.store.deleteSession(token);
      return null;
    }
    return sess;
  }

  logout(token) {
    this.store.deleteSession(token);
    return { ok: true };
  }

  extractToken(req) {
    const headerToken = req.headers['x-session-token'];
    if (headerToken) return String(headerToken).trim();
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim();
    }
    const cookieHeader = req.headers.cookie;
    if (cookieHeader) {
      for (const part of String(cookieHeader).split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const name = part.slice(0, idx).trim();
        if (name === 'aix_session') {
          return decodeURIComponent(part.slice(idx + 1).trim());
        }
      }
    }
    return null;
  }

  resolveRequestAuth(req) {
    const token = this.extractToken(req);
    if (token) {
      const sess = this.getSession(token);
      if (!sess) {
        return {
          authenticated: false,
          invalidToken: true,
          legacy: false,
          isAdmin: false,
          isStudent: false,
          isGovernor: false,
          canAccessCentralBank: false,
          accountId: null,
          role: null
        };
      }
      const isGovernor = Boolean(sess.isGovernor);
      const isAdmin = sess.role === 'ADMIN';
      return {
        authenticated: true,
        invalidToken: false,
        legacy: false,
        token: sess.token,
        isAdmin,
        isStudent: sess.role === 'STUDENT',
        isGovernor,
        canAccessCentralBank: isAdmin || isGovernor,
        accountId: sess.accountId,
        displayName: sess.displayName,
        accountNumber: sess.accountNumber,
        role: sess.role
      };
    }

    // Legacy tokenless programmatic/test access preserves backward compatibility
    return {
      authenticated: false,
      invalidToken: false,
      legacy: true,
      isAdmin: true,
      isStudent: false,
      isGovernor: false,
      canAccessCentralBank: true,
      accountId: req.headers['x-account-id'] ? String(req.headers['x-account-id']) : null,
      role: 'LEGACY'
    };
  }

  requireAdmin(req) {
    const auth = this.resolveRequestAuth(req);
    if (auth.invalidToken) {
      return { status: 401, error: 'Session expired or invalid. Please sign in again.' };
    }
    if (auth.isStudent) {
      return { status: 403, error: 'Administrator privileges required.' };
    }
    return null;
  }

  requireCentralBankAccess(req) {
    const auth = this.resolveRequestAuth(req);
    if (auth.invalidToken) {
      return { status: 401, error: 'Session expired or invalid. Please sign in again.' };
    }
    if (!auth.canAccessCentralBank) {
      return { status: 403, error: 'Central Bank Governor or Administrator privileges required.' };
    }
    return null;
  }

  createAccount({ id, displayName, password = DEFAULT_STUDENT_PASSWORD, role = 'STUDENT', initialDelta = null }) {
    const cleanId = String(id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!cleanId || cleanId.length < 2) {
      throw new Error('Account username must be at least 2 alphanumeric characters');
    }
    if (this.store.getAccount(cleanId)) {
      throw new Error(`Account "${cleanId}" already exists`);
    }
    const cleanRole = role === 'ADMIN' ? 'ADMIN' : 'STUDENT';
    const cleanPass = String(password || DEFAULT_STUDENT_PASSWORD);
    if (cleanPass.length < 4) {
      throw new Error('Password must be at least 4 characters');
    }
    const gift = initialDelta !== null && initialDelta !== undefined ? Number(initialDelta) : this.exchange.fiat.gift;
    const accountNumber = this.generateUniqueAccountNumber();
    const now = Date.now();

    this.store.upsertAccount({
      id: cleanId,
      displayName: String(displayName || cleanId).trim(),
      role: cleanRole,
      initialDelta: gift,
      createdAt: now,
      accountNumber,
      passwordHash: this.hashPassword(cleanPass)
    });
    this.store.setBalance(cleanId, this.exchange.fiat.symbol, gift, 0);
    return this.store.getAccount(cleanId);
  }

  resetPassword(accountId, newPassword) {
    const acct = this.store.getAccount(accountId);
    if (!acct) throw new Error(`Unknown account: ${accountId}`);
    if (!newPassword || String(newPassword).length < 4) {
      throw new Error('New password must be at least 4 characters');
    }
    this.store.setAccountCredentials(acct.id, { passwordHash: this.hashPassword(newPassword) });
    return { ok: true, accountId: acct.id, accountNumber: acct.accountNumber };
  }

  setGovernor(accountId, isGovernor) {
    const acct = this.store.getAccount(accountId);
    if (!acct) throw new Error(`Unknown account: ${accountId}`);
    if (acct.role === 'ADMIN') {
      throw new Error('Administrator already has full Central Bank access');
    }
    const updated = this.store.setAccountGovernor(acct.id, Boolean(isGovernor));
    return { ok: true, account: { ...updated, isGovernor: Boolean(updated.isGovernor) } };
  }

  deleteAccount(accountId, { actorId = null } = {}) {
    const acct = this.store.getAccount(String(accountId || '').trim());
    if (!acct) {
      const err = new Error(`Unknown account: ${accountId}`);
      err.statusCode = 404;
      throw err;
    }
    if (acct.role === 'MARKET_MAKER' || acct.role === 'SYSTEM' || acct.id === 'MARKET_MAKER' || acct.id === 'ETF_VAULT') {
      const err = new Error('Cannot delete system custodial accounts.');
      err.statusCode = 403;
      throw err;
    }
    if (acct.id === 'admin') {
      const err = new Error('Cannot delete the primary administrator account.');
      err.statusCode = 403;
      throw err;
    }
    if (actorId && acct.id === actorId) {
      const err = new Error('You cannot delete your own active account.');
      err.statusCode = 400;
      throw err;
    }

    let cancelSummary = { cancelledOrdersCount: 0, cancelledBracketsCount: 0, cancelledQueuedCount: 0 };
    if (typeof this.exchange.cancelAllOrders === 'function') {
      cancelSummary = this.exchange.cancelAllOrders({ accountId: acct.id });
    }

    this.store.deleteAccountData(acct.id);
    this.exchange._emit('account_deleted', { accountId: acct.id, timestamp: Date.now() });
    return {
      ok: true,
      deletedAccount: {
        id: acct.id,
        displayName: acct.displayName,
        role: acct.role,
        accountNumber: acct.accountNumber
      },
      ...cancelSummary
    };
  }

  _formatInvite(row) {
    if (!row) return null;
    const now = Date.now();
    const revoked = Boolean(row.revoked);
    const expired = row.expiresAt !== null && row.expiresAt !== undefined && Number(row.expiresAt) <= now;
    const exhausted = Number(row.maxUses) > 0 && Number(row.usesCount) >= Number(row.maxUses);
    const active = !revoked && !expired && !exhausted;
    return {
      ...row,
      revoked,
      expired,
      exhausted,
      active
    };
  }

  createInviteCode({ code = null, label = '', maxUses = 1, expiresInHours = null, createdBy = 'admin' } = {}) {
    let cleanCode = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!cleanCode) {
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      for (let attempt = 0; attempt < 20; attempt++) {
        let token = 'AIX-';
        for (let i = 0; i < 6; i++) {
          token += alphabet[crypto.randomInt(alphabet.length)];
        }
        if (!this.store.getInviteCode(token)) {
          cleanCode = token;
          break;
        }
      }
    }
    if (!cleanCode || cleanCode.length < 4) {
      throw new Error('Invite code must be at least 4 alphanumeric characters.');
    }
    if (this.store.getInviteCode(cleanCode)) {
      throw new Error(`Invite code "${cleanCode}" already exists.`);
    }
    const parsedMax = maxUses === null || maxUses === undefined || maxUses === '' ? 1 : Number(maxUses);
    if (!Number.isInteger(parsedMax) || parsedMax < 0) {
      throw new Error('Max uses must be 0 (unlimited) or a positive integer.');
    }
    let expiresAt = null;
    if (expiresInHours !== null && expiresInHours !== undefined && expiresInHours !== '') {
      const hrs = Number(expiresInHours);
      if (!Number.isFinite(hrs) || hrs <= 0) {
        throw new Error('Expiration hours must be a positive number.');
      }
      expiresAt = Date.now() + Math.round(hrs * 3600 * 1000);
    }
    const created = this.store.createInviteCode({
      code: cleanCode,
      label: String(label || '').trim(),
      maxUses: parsedMax,
      expiresAt,
      createdBy: String(createdBy || 'admin'),
      createdAt: Date.now()
    });
    return this._formatInvite(created);
  }

  listInviteCodes() {
    return this.store.listInviteCodes().map((r) => this._formatInvite(r));
  }

  revokeInviteCode(code) {
    const existing = this.store.getInviteCode(code);
    if (!existing) throw new Error(`Unknown invite code: ${code}`);
    return this._formatInvite(this.store.revokeInviteCode(existing.code));
  }

  registerWithInvite({ username, displayName = null, password, inviteCode }) {
    const cleanCode = String(inviteCode || '').trim().toUpperCase();
    if (!cleanCode) {
      const err = new Error('An administrator invite code is required to create an account.');
      err.statusCode = 403;
      throw err;
    }
    const invite = this._formatInvite(this.store.getInviteCode(cleanCode));
    if (!invite) {
      const err = new Error('Invalid invite code.');
      err.statusCode = 403;
      throw err;
    }
    if (invite.revoked) {
      const err = new Error('This invite code has been revoked.');
      err.statusCode = 403;
      throw err;
    }
    if (invite.expired) {
      const err = new Error('This invite code has expired.');
      err.statusCode = 403;
      throw err;
    }
    if (invite.exhausted) {
      const err = new Error('This invite code has reached its maximum number of uses.');
      err.statusCode = 403;
      throw err;
    }

    const cleanId = String(username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!cleanId || cleanId.length < 2) {
      throw new Error('Username must be at least 2 alphanumeric characters.');
    }
    if (cleanId === 'market_maker' || cleanId === 'etf_vault' || cleanId === 'central_reserve') {
      throw new Error('That username is reserved.');
    }
    if (this.store.getAccount(cleanId)) {
      throw new Error(`Username "${cleanId}" is already taken.`);
    }
    if (!password || String(password).length < 4) {
      throw new Error('Password must be at least 4 characters.');
    }

    const consumed = this.store.consumeInviteCode(cleanCode, Date.now());
    if (!consumed) {
      const err = new Error('Invite code is no longer valid.');
      err.statusCode = 403;
      throw err;
    }

    const created = this.createAccount({
      id: cleanId,
      displayName: String(displayName || cleanId).trim(),
      password: String(password),
      role: 'STUDENT'
    });
    const loginRes = this.login({ username: created.id, password: String(password) });
    return {
      ...loginRes,
      registered: true,
      inviteCode: cleanCode
    };
  }
}
