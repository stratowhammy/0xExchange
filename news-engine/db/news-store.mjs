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
        published_at INTEGER NOT NULL,
        story_key TEXT,
        was_revised INTEGER NOT NULL DEFAULT 0,
        revision_summary TEXT,
        revision_model TEXT
      );

      CREATE TABLE IF NOT EXISTS story_queue (
        story_key TEXT PRIMARY KEY,
        sequence_order INTEGER NOT NULL,
        edition_day INTEGER NOT NULL,
        slot_type TEXT NOT NULL,
        arc_key TEXT,
        status TEXT NOT NULL DEFAULT 'QUEUED',
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        revision_conditions_json TEXT NOT NULL DEFAULT '[]',
        needs_revision INTEGER NOT NULL DEFAULT 0,
        revision_reasons_json TEXT NOT NULL DEFAULT '[]',
        story_json TEXT NOT NULL,
        published_story_id INTEGER,
        published_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS story_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        story_key TEXT NOT NULL,
        published_story_id INTEGER,
        model_used TEXT NOT NULL,
        used_fallback INTEGER NOT NULL DEFAULT 0,
        trigger_reasons_json TEXT NOT NULL,
        upstream_changes_json TEXT NOT NULL,
        original_headline TEXT NOT NULL,
        revised_headline TEXT NOT NULL,
        change_summary TEXT NOT NULL,
        altered_facts_json TEXT NOT NULL,
        downstream_impact_flag INTEGER NOT NULL DEFAULT 0,
        downstream_guidance TEXT,
        flagged_downstream_json TEXT NOT NULL DEFAULT '[]',
        prompt_payload_json TEXT,
        revised_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS engine_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_news_published ON news_stories(published_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_news_symbol ON news_stories(target_symbol, published_at DESC);
      CREATE INDEX IF NOT EXISTS idx_queue_order ON story_queue(sequence_order ASC);
      CREATE INDEX IF NOT EXISTS idx_revisions_key ON story_revisions(story_key, revised_at DESC);
    `);

    // Safe forward migration for existing SQLite databases created before revision tracking
    const cols = new Set(
      this.db.prepare('PRAGMA table_info(news_stories)').all().map((c) => c.name)
    );
    if (!cols.has('story_key')) {
      this.db.exec('ALTER TABLE news_stories ADD COLUMN story_key TEXT;');
    }
    if (!cols.has('was_revised')) {
      this.db.exec('ALTER TABLE news_stories ADD COLUMN was_revised INTEGER NOT NULL DEFAULT 0;');
    }
    if (!cols.has('revision_summary')) {
      this.db.exec('ALTER TABLE news_stories ADD COLUMN revision_summary TEXT;');
    }
    if (!cols.has('revision_model')) {
      this.db.exec('ALTER TABLE news_stories ADD COLUMN revision_model TEXT;');
    }
  }

  close() {
    this.db.close();
  }

  getSetting(key, defaultValue = null) {
    const row = this.db.prepare('SELECT value FROM engine_settings WHERE key = ?').get(String(key));
    return row ? row.value : defaultValue;
  }

  setSetting(key, value) {
    this.db.prepare(`
      INSERT INTO engine_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `).run(String(key), String(value), Date.now());
  }

  countStories() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM news_stories').get();
    return Number(row.cnt);
  }

  countQueuedStories() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM story_queue').get();
    return Number(row.cnt);
  }

  seedStoryQueue(stories) {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO story_queue (
        story_key, sequence_order, edition_day, slot_type, arc_key,
        status, depends_on_json, revision_conditions_json,
        needs_revision, revision_reasons_json, story_json
      ) VALUES (?, ?, ?, ?, ?, 'QUEUED', ?, ?, 0, '[]', ?)
    `);
    for (const s of stories) {
      stmt.run(
        s.storyKey,
        Number(s.sequenceOrder),
        Number(s.editionDay || 1),
        s.slotType || 'SINGLE',
        s.arcKey || null,
        JSON.stringify(s.dependsOn || []),
        JSON.stringify(s.revisionConditions || []),
        JSON.stringify(s)
      );
    }
  }

  _mapQueueRow(r) {
    if (!r) return null;
    const story = JSON.parse(r.story_json);
    return {
      storyKey: r.story_key,
      sequenceOrder: r.sequence_order,
      editionDay: r.edition_day,
      slotType: r.slot_type,
      arcKey: r.arc_key,
      status: r.status,
      dependsOn: JSON.parse(r.depends_on_json || '[]'),
      revisionConditions: JSON.parse(r.revision_conditions_json || '[]'),
      needsRevision: Boolean(r.needs_revision),
      revisionReasons: JSON.parse(r.revision_reasons_json || '[]'),
      publishedStoryId: r.published_story_id,
      publishedAt: r.published_at,
      story
    };
  }

  getStoryQueue({ status = null } = {}) {
    const rows = status
      ? this.db
          .prepare('SELECT * FROM story_queue WHERE status = ? ORDER BY sequence_order ASC')
          .all(String(status).toUpperCase())
      : this.db.prepare('SELECT * FROM story_queue ORDER BY sequence_order ASC').all();
    return rows.map((r) => this._mapQueueRow(r));
  }

  getQueuedStoryByKey(storyKey) {
    const row = this.db
      .prepare('SELECT * FROM story_queue WHERE story_key = ?')
      .get(String(storyKey).trim().toUpperCase());
    return this._mapQueueRow(row);
  }

  getNextQueuedStory() {
    const row = this.db
      .prepare("SELECT * FROM story_queue WHERE status = 'QUEUED' ORDER BY sequence_order ASC LIMIT 1")
      .get();
    return this._mapQueueRow(row);
  }

  getNextQueuedEdition() {
    const first = this.getNextQueuedStory();
    if (!first) return [];
    const rows = this.db
      .prepare(
        "SELECT * FROM story_queue WHERE status = 'QUEUED' AND edition_day = ? ORDER BY sequence_order ASC"
      )
      .all(first.editionDay);
    return rows.map((r) => this._mapQueueRow(r));
  }

  flagStoryForRevision(storyKey, reasonObj) {
    const item = this.getQueuedStoryByKey(storyKey);
    if (!item || item.status !== 'QUEUED') return null;
    const reasons = Array.isArray(item.revisionReasons) ? [...item.revisionReasons] : [];
    const dup =
      reasonObj.type === 'UPSTREAM_STORY_ALTERED' &&
      reasons.some(
        (r) => r.type === 'UPSTREAM_STORY_ALTERED' && r.sourceStoryKey === reasonObj.sourceStoryKey
      );
    if (!dup) {
      reasons.push(reasonObj);
    }
    this.db
      .prepare(`
        UPDATE story_queue
        SET needs_revision = 1, revision_reasons_json = ?
        WHERE story_key = ?
      `)
      .run(JSON.stringify(reasons), item.storyKey);
    return this.getQueuedStoryByKey(item.storyKey);
  }

  /**
   * Flags all queued downstream stories that reference `sourceStoryKey` in `dependsOn`
   * (or belong to the same Following Story arc at a later sequence order) without
   * rewriting them early. Each flagged story will be revised JIT immediately before publication.
   */
  flagDownstreamStories(sourceStoryKey, changeNote, arcKey = null) {
    const queued = this.getStoryQueue({ status: 'QUEUED' });
    const sourceRow = this.getQueuedStoryByKey(sourceStoryKey);
    const sourceOrder = sourceRow ? sourceRow.sequenceOrder : -1;
    const flaggedKeys = [];

    for (const q of queued) {
      if (q.storyKey === sourceStoryKey) continue;
      const referencesSource = Array.isArray(q.dependsOn) && q.dependsOn.includes(sourceStoryKey);
      const laterInSameArc = Boolean(arcKey && q.arcKey === arcKey && q.sequenceOrder > sourceOrder);
      if (referencesSource || laterInSameArc) {
        this.flagStoryForRevision(q.storyKey, {
          type: 'UPSTREAM_STORY_ALTERED',
          sourceStoryKey,
          originalHeadline: changeNote.originalHeadline,
          revisedHeadline: changeNote.revisedHeadline,
          changeSummary: changeNote.changeSummary,
          alteredFacts: changeNote.alteredFacts || [],
          downstreamRevisionGuidance: changeNote.downstreamRevisionGuidance || '',
          revisedAt: changeNote.revisedAt || Date.now()
        });
        flaggedKeys.push(q.storyKey);
      }
    }
    return flaggedKeys;
  }

  markQueuedStoryPublished(storyKey, publishedStoryId, publishedAt, wasRevised = false) {
    const status = wasRevised ? 'REVISED_PUBLISHED' : 'PUBLISHED';
    this.db
      .prepare(`
        UPDATE story_queue
        SET status = ?, needs_revision = 0, published_story_id = ?, published_at = ?
        WHERE story_key = ?
      `)
      .run(status, Number(publishedStoryId), Number(publishedAt || Date.now()), String(storyKey).toUpperCase());
    return this.getQueuedStoryByKey(storyKey);
  }

  insertRevision(rev) {
    const res = this.db
      .prepare(`
        INSERT INTO story_revisions (
          story_key, published_story_id, model_used, used_fallback,
          trigger_reasons_json, upstream_changes_json,
          original_headline, revised_headline, change_summary, altered_facts_json,
          downstream_impact_flag, downstream_guidance, flagged_downstream_json,
          prompt_payload_json, revised_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        rev.storyKey,
        rev.publishedStoryId ?? null,
        rev.modelUsed,
        rev.usedFallback ? 1 : 0,
        JSON.stringify(rev.triggerReasons || []),
        JSON.stringify(rev.upstreamChanges || []),
        rev.originalHeadline,
        rev.revisedHeadline,
        rev.changeSummary,
        JSON.stringify(rev.alteredFacts || []),
        rev.downstreamImpactFlag ? 1 : 0,
        rev.downstreamGuidance ?? null,
        JSON.stringify(rev.flaggedDownstream || []),
        rev.promptPayload ? JSON.stringify(rev.promptPayload) : null,
        rev.revisedAt || Date.now()
      );
    return this.getRevisionById(Number(res.lastInsertRowid));
  }

  _mapRevision(r) {
    if (!r) return null;
    return {
      id: r.id,
      storyKey: r.story_key,
      publishedStoryId: r.published_story_id,
      modelUsed: r.model_used,
      usedFallback: Boolean(r.used_fallback),
      triggerReasons: JSON.parse(r.trigger_reasons_json || '[]'),
      upstreamChanges: JSON.parse(r.upstream_changes_json || '[]'),
      originalHeadline: r.original_headline,
      revisedHeadline: r.revised_headline,
      changeSummary: r.change_summary,
      alteredFacts: JSON.parse(r.altered_facts_json || '[]'),
      downstreamImpactFlag: Boolean(r.downstream_impact_flag),
      downstreamGuidance: r.downstream_guidance,
      flaggedDownstream: JSON.parse(r.flagged_downstream_json || '[]'),
      promptPayload: r.prompt_payload_json ? JSON.parse(r.prompt_payload_json) : null,
      revisedAt: r.revised_at
    };
  }

  getRevisionById(id) {
    const row = this.db.prepare('SELECT * FROM story_revisions WHERE id = ?').get(Number(id));
    return this._mapRevision(row);
  }

  getRevisions(limit = 50) {
    const rows = this.db
      .prepare('SELECT * FROM story_revisions ORDER BY revised_at DESC, id DESC LIMIT ?')
      .all(Number(limit));
    return rows.map((r) => this._mapRevision(r));
  }

  getRevisionsForStoryKeys(keys = []) {
    if (!Array.isArray(keys) || keys.length === 0) return [];
    const placeholders = keys.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM story_revisions WHERE story_key IN (${placeholders}) ORDER BY revised_at DESC, id DESC`
      )
      .all(...keys);
    return rows.map((r) => this._mapRevision(r));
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

  getArcById(id) {
    const r = this.db.prepare('SELECT * FROM story_arcs WHERE id = ?').get(String(id));
    if (!r) return null;
    return {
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
    };
  }

  upsertArc(arc) {
    this.db.prepare(`
      INSERT INTO story_arcs (
        id, type, symbol, sector, niche, direction, intensity, duration,
        current_day, active, history_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        symbol = excluded.symbol,
        sector = excluded.sector,
        niche = excluded.niche,
        direction = excluded.direction,
        intensity = excluded.intensity,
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
        dispatched, exchange_impact_json, published_at,
        story_key, was_revised, revision_summary, revision_model
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      story.publishedAt || Date.now(),
      story.storyKey ?? null,
      story.wasRevised ? 1 : 0,
      story.revisionSummary ?? null,
      story.revisionModel ?? null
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
      storyKey: r.story_key || null,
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
      wasRevised: Boolean(r.was_revised),
      revisionSummary: r.revision_summary || null,
      revisionModel: r.revision_model || null,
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
