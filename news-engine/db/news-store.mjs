import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class NewsStore {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS story_arcs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        symbol TEXT NOT NULL,
        sector TEXT NOT NULL,
        niche TEXT NOT NULL,
        direction TEXT NOT NULL,
        intensity INTEGER NOT NULL,
        duration INTEGER NOT NULL,
        current_day INTEGER NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1,
        history_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS news_stories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        headline TEXT NOT NULL,
        context TEXT NOT NULL,
        summary TEXT NOT NULL,
        expected_outcome TEXT NOT NULL,
        target_symbol TEXT NOT NULL,
        target_sector TEXT NOT NULL,
        target_specialty TEXT NOT NULL,
        impact_scope TEXT NOT NULL,
        direction TEXT NOT NULL,
        intensity_weight INTEGER NOT NULL,
        competitor_inversion INTEGER NOT NULL DEFAULT 0,
        npc_involved TEXT,
        outlet TEXT NOT NULL,
        reporter TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        arc_id TEXT,
        arc_type TEXT,
        arc_day INTEGER,
        arc_duration INTEGER,
        is_earnings_report INTEGER NOT NULL DEFAULT 0,
        dispatched INTEGER NOT NULL DEFAULT 0,
        exchange_impact_json TEXT,
        published_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_news_published ON news_stories(published_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_news_symbol ON news_stories(target_symbol, published_at DESC);
    `);
  }

  close() {
    this.db.close();
  }

  countStories() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM news_stories').get();
    return Number(row.cnt);
  }

  getActiveArcs() {
    const rows = this.db
      .prepare('SELECT * FROM story_arcs WHERE active = 1 ORDER BY updated_at DESC')
      .all();
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      symbol: r.symbol,
      sector: r.sector,
      niche: r.niche,
      direction: r.direction,
      intensity: r.intensity,
      duration: r.duration,
      currentDay: r.current_day,
      active: Boolean(r.active),
      history: JSON.parse(r.history_json),
      updatedAt: r.updated_at
    }));
  }

  getAllArcs(limit = 30) {
    const rows = this.db
      .prepare('SELECT * FROM story_arcs ORDER BY active DESC, updated_at DESC LIMIT ?')
      .all(limit);
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      symbol: r.symbol,
      sector: r.sector,
      niche: r.niche,
      direction: r.direction,
      intensity: r.intensity,
      duration: r.duration,
      currentDay: r.current_day,
      active: Boolean(r.active),
      history: JSON.parse(r.history_json),
      updatedAt: r.updated_at
    }));
  }

  upsertArc(arc) {
    this.db.prepare(`
      INSERT INTO story_arcs (
        id, type, symbol, sector, niche, direction, intensity, duration,
        current_day, active, history_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        current_day = excluded.current_day,
        active = excluded.active,
        history_json = excluded.history_json,
        updated_at = excluded.updated_at
    `).run(
      arc.id,
      arc.type,
      arc.symbol,
      arc.sector,
      arc.niche,
      arc.direction,
      arc.intensity,
      arc.duration,
      arc.currentDay,
      arc.active ? 1 : 0,
      JSON.stringify(arc.history || []),
      arc.updatedAt || Date.now()
    );
  }

  insertStory(story) {
    const res = this.db.prepare(`
      INSERT INTO news_stories (
        headline, context, summary, expected_outcome,
        target_symbol, target_sector, target_specialty,
        impact_scope, direction, intensity_weight, competitor_inversion,
        npc_involved, outlet, reporter, tags_json,
        arc_id, arc_type, arc_day, arc_duration, is_earnings_report,
        dispatched, exchange_impact_json, published_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      story.headline,
      story.context,
      story.summary,
      story.expectedOutcome,
      story.targetSymbol,
      story.targetSector,
      story.targetSpecialty,
      story.impactScope,
      story.direction,
      story.intensityWeight,
      story.competitorInversion ? 1 : 0,
      story.npcInvolved ?? null,
      story.outlet,
      story.reporter,
      JSON.stringify(story.tags || []),
      story.arcId ?? null,
      story.arcType ?? null,
      story.arcDay ?? null,
      story.arcDuration ?? null,
      story.isEarningsReport ? 1 : 0,
      story.dispatched ? 1 : 0,
      story.exchangeImpact ? JSON.stringify(story.exchangeImpact) : null,
      story.publishedAt || Date.now()
    );
    return this.getStoryById(Number(res.lastInsertRowid));
  }

  updateStoryImpact(storyId, exchangeImpact) {
    this.db.prepare(`
      UPDATE news_stories
      SET dispatched = 1, exchange_impact_json = ?
      WHERE id = ?
    `).run(JSON.stringify(exchangeImpact), storyId);
    return this.getStoryById(storyId);
  }

  _mapStory(r) {
    if (!r) return null;
    return {
      id: r.id,
      headline: r.headline,
      context: r.context,
      summary: r.summary,
      expectedOutcome: r.expected_outcome,
      targetSymbol: r.target_symbol,
      targetSector: r.target_sector,
      targetSpecialty: r.target_specialty,
      impactScope: r.impact_scope,
      direction: r.direction,
      intensityWeight: r.intensity_weight,
      competitorInversion: Boolean(r.competitor_inversion),
      npcInvolved: r.npc_involved,
      outlet: r.outlet,
      reporter: r.reporter,
      tags: JSON.parse(r.tags_json || '[]'),
      arcId: r.arc_id,
      arcType: r.arc_type,
      arcDay: r.arc_day,
      arcDuration: r.arc_duration,
      isEarningsReport: Boolean(r.is_earnings_report),
      dispatched: Boolean(r.dispatched),
      exchangeImpact: r.exchange_impact_json ? JSON.parse(r.exchange_impact_json) : null,
      publishedAt: r.published_at
    };
  }

  getStoryById(id) {
    const row = this.db.prepare('SELECT * FROM news_stories WHERE id = ?').get(Number(id));
    return this._mapStory(row);
  }

  queryStories({ symbol = null, sector = null, direction = null, outlet = null, tag = null, type = null, limit = 100 } = {}) {
    const clauses = [];
    const args = [];
    if (symbol) {
      clauses.push('target_symbol = ?');
      args.push(String(symbol).toUpperCase());
    }
    if (sector) {
      clauses.push('target_sector = ?');
      args.push(sector);
    }
    if (direction) {
      clauses.push('direction = ?');
      args.push(String(direction).toUpperCase());
    }
    if (outlet) {
      clauses.push('outlet = ?');
      args.push(outlet);
    }
    if (type === 'EARNINGS') {
      clauses.push('is_earnings_report = 1');
    } else if (type === 'WIRE') {
      clauses.push('is_earnings_report = 0');
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM news_stories ${where} ORDER BY published_at DESC, id DESC LIMIT ?`)
      .all(...args, Number(limit));

    let mapped = rows.map((r) => this._mapStory(r));
    if (tag) {
      const tLower = String(tag).toLowerCase();
      mapped = mapped.filter((s) => s.tags.some((t) => String(t).toLowerCase() === tLower));
    }
    return mapped;
  }

  getRecentStoriesForSymbol(symbol, sinceMs) {
    const rows = this.db
      .prepare('SELECT * FROM news_stories WHERE target_symbol = ? AND published_at >= ? ORDER BY published_at DESC')
      .all(String(symbol).toUpperCase(), sinceMs);
    return rows.map((r) => this._mapStory(r));
  }
}
