import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

export const BACKUP_INTERVAL_MS = 60 * 60 * 1000; // Every 1 hour
export const BACKUP_RETENTION_MS = 48 * 60 * 60 * 1000; // Keep last 48 hours

export class BackupManager {
  constructor(
    exchange,
    {
      backupDir = null,
      retentionMs = BACKUP_RETENTION_MS
    } = {}
  ) {
    this.exchange = exchange;
    this.store = exchange.store;
    this.explicitBackupDir = Boolean(backupDir);
    this.backupDir = backupDir || path.join(rootDir, 'data', 'backups');
    this.retentionMs = retentionMs;
    this._timer = null;
  }

  isEnabled() {
    return this.store.dbPath !== ':memory:' || this.explicitBackupDir;
  }

  _buildFilename(nowMs) {
    const isoSafe = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
    return `aix-backup-${isoSafe}-${Math.random().toString(36).slice(2, 6)}.db`;
  }

  createBackup({ reason = 'hourly', nowMs = Date.now() } = {}) {
    if (this.store.dbPath === ':memory:') {
      throw new Error('Cannot create SQLite file backup on an in-memory database.');
    }
    fs.mkdirSync(this.backupDir, { recursive: true });
    const filename = this._buildFilename(nowMs);
    const dbDest = path.join(this.backupDir, filename);
    const metaDest = dbDest.replace(/\.db$/, '.json');

    this.store.backupToFile(dbDest);
    const stat = fs.statSync(dbDest);

    const aiIdx = this.exchange.getAiExchangeIndex();
    const policy = this.exchange.bonds ? this.exchange.bonds.getPolicyState() : null;
    const accountsCount = this.store.getAccounts().filter((a) => a.role !== 'MARKET_MAKER' && a.role !== 'SYSTEM').length;
    const tradesCount = Number(this.store.db.prepare('SELECT COUNT(*) AS cnt FROM trades').get().cnt || 0);

    const marketStates = this.store.getAllMarketStates();
    const securityPrices = {};
    for (const st of marketStates) {
      const open = Number(st.openPrice || st.currentPrice || 0);
      const cur = Number(st.currentPrice || 0);
      const changePct = open > 0 ? Number((((cur - open) / open) * 100).toFixed(2)) : 0;
      securityPrices[st.symbol] = {
        currentPrice: cur,
        openPrice: open,
        highPrice: Number(st.highPrice || cur),
        lowPrice: Number(st.lowPrice || cur),
        changePct
      };
    }

    const etfPrices = {};
    if (typeof this.exchange.getEtfSummaries === 'function') {
      try {
        for (const etf of this.exchange.getEtfSummaries()) {
          etfPrices[etf.symbol] = Number(etf.nav || 0);
        }
      } catch {
        // Ignore if catalog ETFs are unavailable during partial startup
      }
    }

    const meta = {
      filename,
      createdAt: Number(nowMs),
      reason,
      sizeBytes: stat.size,
      aiIndexValue: aiIdx.indexValue,
      policyRate: policy?.policyRate ?? null,
      accountsCount,
      tradesCount,
      securitiesCount: marketStates.length,
      securityPrices,
      etfPrices
    };
    fs.writeFileSync(metaDest, JSON.stringify(meta, null, 2));

    const pruned = this.pruneOldBackups(nowMs);
    return { ...meta, prunedCount: pruned.deletedCount };
  }

  pruneOldBackups(nowMs = Date.now()) {
    if (!fs.existsSync(this.backupDir)) {
      return { deletedCount: 0, deletedFiles: [] };
    }
    const entries = fs.readdirSync(this.backupDir).filter((f) => /^aix-backup-.+\.db$/.test(f));
    const deletedFiles = [];

    for (const file of entries) {
      const fullDb = path.join(this.backupDir, file);
      const fullMeta = fullDb.replace(/\.db$/, '.json');
      let createdAt = null;
      if (fs.existsSync(fullMeta)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fullMeta, 'utf8'));
          if (Number.isFinite(Number(parsed.createdAt))) createdAt = Number(parsed.createdAt);
        } catch {
          // fallback to mtime
        }
      }
      if (createdAt === null) {
        createdAt = fs.statSync(fullDb).mtimeMs;
      }

      if (nowMs - createdAt > this.retentionMs) {
        try { fs.unlinkSync(fullDb); } catch { /* ignore */ }
        try { if (fs.existsSync(fullMeta)) fs.unlinkSync(fullMeta); } catch { /* ignore */ }
        deletedFiles.push(file);
      }
    }

    return { deletedCount: deletedFiles.length, deletedFiles };
  }

  listBackups() {
    if (!fs.existsSync(this.backupDir)) return [];
    const entries = fs.readdirSync(this.backupDir).filter((f) => /^aix-backup-.+\.db$/.test(f));
    const list = [];

    for (const file of entries) {
      const fullDb = path.join(this.backupDir, file);
      const fullMeta = fullDb.replace(/\.db$/, '.json');
      let meta = null;
      if (fs.existsSync(fullMeta)) {
        try {
          meta = JSON.parse(fs.readFileSync(fullMeta, 'utf8'));
        } catch {
          meta = null;
        }
      }
      const stat = fs.statSync(fullDb);
      list.push({
        filename: file,
        createdAt: Number(meta?.createdAt || stat.mtimeMs),
        reason: meta?.reason || 'hourly',
        sizeBytes: stat.size,
        aiIndexValue: meta?.aiIndexValue ?? null,
        policyRate: meta?.policyRate ?? null,
        accountsCount: meta?.accountsCount ?? null,
        tradesCount: meta?.tradesCount ?? null,
        securitiesCount: meta?.securitiesCount ?? (meta?.securityPrices ? Object.keys(meta.securityPrices).length : null),
        securityPrices: meta?.securityPrices ?? null,
        etfPrices: meta?.etfPrices ?? null
      });
    }

    return list.sort((a, b) => b.createdAt - a.createdAt);
  }

  restoreBackup(filename, scheduler = null) {
    if (!/^aix-backup-[A-Za-z0-9_.-]+\.db$/.test(String(filename || ''))) {
      throw new Error('Invalid backup filename.');
    }
    const sourceDb = path.join(this.backupDir, filename);
    if (!fs.existsSync(sourceDb)) {
      throw new Error(`Backup not found: ${filename}`);
    }
    if (this.store.dbPath === ':memory:') {
      throw new Error('Cannot restore file backup onto an in-memory database.');
    }

    // Save a safety snapshot right before rolling back
    this.createBackup({ reason: 'pre-restore' });

    const targetDb = this.store.dbPath;
    this.store.close();
    for (const suffix of ['-wal', '-shm']) {
      const side = `${targetDb}${suffix}`;
      if (fs.existsSync(side)) fs.unlinkSync(side);
    }
    fs.copyFileSync(sourceDb, targetDb);
    this.store.reopen();
    this.exchange.reloadFromStore();

    if (scheduler) {
      scheduler._initSlots(Date.now());
    }
    this.exchange._emit('reset', { restoredFrom: filename, restoredAt: Date.now() });

    return {
      ok: true,
      restoredFrom: filename,
      restoredAt: Date.now()
    };
  }

  startHourlySchedule() {
    if (this._timer || this.store.dbPath === ':memory:') return;
    this.pruneOldBackups(Date.now());
    const existing = this.listBackups();
    const newestAt = existing[0]?.createdAt || 0;
    if (Date.now() - newestAt >= BACKUP_INTERVAL_MS) {
      try {
        this.createBackup({ reason: 'startup-hourly' });
      } catch (err) {
        console.error('[AIX] Initial hourly backup failed:', err.message);
      }
    }

    this._timer = setInterval(() => {
      try {
        this.createBackup({ reason: 'hourly' });
      } catch (err) {
        console.error('[AIX] Hourly backup error:', err.message);
      }
    }, BACKUP_INTERVAL_MS);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
