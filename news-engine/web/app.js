const state = {
  activeView: 'frontpage',
  status: null,
  stories: [],
  arcs: [],
  npcs: [],
  outlets: [],
  queue: [],
  queueSummary: null,
  revisions: [],
  activeTag: null,
  selectedStoryId: null
};

const $ = (id) => document.getElementById(id);

const SIGNIFICANCE_LABELS = {
  1: 'Minor',
  2: 'Moderate',
  3: 'Significant',
  4: 'Major',
  5: 'Market-Moving'
};

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

async function api(url, options = {}) {
  const targetUrl = url.startsWith('/') ? url.slice(1) : url;
  const res = await fetch(targetUrl, options);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatSignificance(weight) {
  const n = Math.max(1, Math.min(5, Math.round(Number(weight) || 3)));
  return SIGNIFICANCE_LABELS[n] || 'Significant';
}

function formatSentiment(direction, weight) {
  const isUp = String(direction).toUpperCase() !== 'DOWN';
  const arrow = isUp ? '▲' : '▼';
  const stance = isUp ? 'Bullish' : 'Bearish';
  return `${arrow} ${stance} · ${formatSignificance(weight)}`;
}

function formatArcLabel(type) {
  return String(type).toUpperCase() === 'HEADLINE' ? 'Cover Story' : 'Following';
}

function formatPublicHeadline(headline) {
  return String(headline || '').replace(/^Day\s+\d+\s*[:—-]\s*/i, '');
}

function formatDurationShort(ms) {
  const sec = Math.max(1, Math.round(Number(ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.round(sec / 60);
  return `${mins} min`;
}

function renderClickableStoryBody(rawText) {
  const escaped = escapeHtml(rawText || '');
  // Convert markdown [Text](https://...) links safely into clickable anchor links
  const withLinks = escaped.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
    (_, label, href) => `<a class="article-link-btn" href="${href}" target="_blank" rel="noopener">${label} ↗</a>`
  );
  // Support **bold** highlights
  const withBold = withLinks.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  return withBold
    .split(/\n\n+/)
    .map((p) => `<p>${p}</p>`)
    .join('');
}

function formatImpactSummary(story) {
  const imp = story.exchangeImpact;
  if (!imp || !imp.ok || !imp.primaryImpact) {
    return '<span class="muted">Earlier Edition</span>';
  }
  const p = imp.primaryImpact;
  const sign = p.pctMove >= 0 ? '+' : '';
  const cls = p.pctMove >= 0 ? 'up' : 'down';
  const rippleCount = (imp.spillovers?.length || 0) + (imp.competitorInversions?.length || 0) + (imp.sectorImpacts?.length || 0);
  const rippleText = rippleCount > 0
    ? `${rippleCount} related ${rippleCount === 1 ? 'stock' : 'stocks'} moved`
    : 'Direct reaction';
  return `<span class="${cls}">${p.symbol} ${sign}${p.pctMove.toFixed(2)}%</span><span class="muted">${rippleText}</span>`;
}

async function loadAll() {
  const [status, stories, arcs, npcs, outlets, queueData, revisions] = await Promise.all([
    api('/api/status'),
    api('/api/news?limit=120'),
    api('/api/arcs'),
    api('/api/npcs'),
    api('/api/outlets'),
    api('/api/queue'),
    api('/api/revisions?limit=30')
  ]);
  state.status = status;
  state.stories = stories;
  state.arcs = arcs;
  state.npcs = npcs;
  state.outlets = outlets.outlets;
  state.queue = queueData.stories || [];
  state.queueSummary = queueData.summary || null;
  state.revisions = revisions || [];

  renderHeader();
  populateFilterControls();
  renderFrontPage();
  renderArcsView();
  renderAdminArcsTracker();
  renderNewsroomLists();
  renderDeepSeekConfig();
  renderReleaseQueue();
  renderRevisionsLog();
}

function renderHeader() {
  if (!state.status) return;
  const dateEl = $('masthead-date');
  if (dateEl) {
    const today = new Date().toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
    dateEl.textContent = `${today} · Digital Edition`;
  }

  const pill = $('exchange-conn-pill');
  pill.classList.toggle('connected', Boolean(state.status.exchangeConnected));
  $('exchange-conn-text').textContent = state.status.exchangeConnected
    ? `Markets Live · ${state.status.markets.length} Listings`
    : 'Markets Offline';
  let exUrl = state.status.exchangeUrl;
  try {
    const parsed = new URL(exUrl);
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
      parsed.hostname = window.location.hostname || '127.0.0.1';
      exUrl = parsed.origin;
    }
  } catch {
    // keep raw url
  }
  $('link-exchange-home').href = exUrl;

  if (state.stories.length > 0) {
    $('wire-headline').textContent = `${state.stories[0].outlet} — ${formatPublicHeadline(state.stories[0].headline)}`;
  }

  const sched = state.status.schedule;
  const mult = Number(sched.simSpeedMultiplier || 1);
  const effectiveLabel = formatDurationShort(sched.effectiveIntervalMs || sched.autoIntervalMs);
  const baseLabel = formatDurationShort(sched.autoIntervalMs);
  const haltedByHours = sched.syncWithSimSpeed && sched.marketNewsOpen === false;
  if (sched.paused) {
    $('auto-status-pill').textContent = 'Wire Updates: Paused';
  } else if (haltedByHours) {
    $('auto-status-pill').textContent =
      sched.marketPhase === 'PRE_OPEN_BATCH'
        ? 'Wire Halted: Pre-Open (7:00–7:45 AM ET)'
        : 'Wire Halted: After-Hours (Opens 7:45 AM ET)';
  } else if (sched.syncWithSimSpeed && sched.simPaused) {
    $('auto-status-pill').textContent = 'Wire Updates: Paused (Market Paused)';
  } else if (sched.syncWithSimSpeed && mult !== 1) {
    $('auto-status-pill').textContent = `Wire Dispatch: Every ${effectiveLabel} (Synced ${mult}x)`;
  } else {
    $('auto-status-pill').textContent = `Wire Dispatch: Every ${effectiveLabel} (${mult}x)`;
  }
  $('btn-news-pause').textContent = sched.paused ? 'Resume Wire' : 'Pause Wire';

  const syncBadge = $('schedule-sync-badge');
  if (syncBadge) {
    if (haltedByHours) {
      syncBadge.textContent =
        sched.marketPhase === 'PRE_OPEN_BATCH' ? 'Pre-Open Cutoff (ET)' : 'Market Hours Halted (ET)';
      syncBadge.className = 'badge badge-arc';
    } else {
      syncBadge.textContent = sched.simPaused ? `Market Paused (${mult}x)` : `Synced ${mult}x`;
      syncBadge.className = `badge ${sched.simPaused ? 'badge-arc' : 'badge-up'}`;
    }
  }
  const syncNote = $('schedule-sync-note');
  if (syncNote) {
    const hoursNote =
      sched.marketHoursMode === 'MARKET_HOURS_MF'
        ? ' Operating hours: Mon–Fri 7:45 AM – 2:45 PM EST.'
        : ' Operating hours: 24/7 Continuous.';
    syncNote.textContent = `Synced with AIX (${mult}x speed): ${baseLabel} simulated interval releases every ${effectiveLabel} real time.${hoursNote}`;
  }

  document.querySelectorAll('[data-news-ms]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.newsMs) === sched.autoIntervalMs);
  });
}

function populateFilterControls() {
  if (!state.status) return;
  const symSel = $('filter-symbol');
  const edSymSel = $('ed-symbol');
  const earnSymSel = $('earnings-symbol');
  if (symSel.options.length <= 1) {
    const opts = state.status.markets
      .map((m) => `<option value="${m.symbol}">${m.symbol} — ${m.name}</option>`)
      .join('');
    symSel.innerHTML = '<option value="">All Companies &amp; Markets</option>' + opts;
    edSymSel.innerHTML = opts;
    earnSymSel.innerHTML = opts;
  }

  const secSel = $('filter-sector');
  if (secSel.options.length <= 1) {
    const sectors = Array.from(new Set(state.status.markets.map((m) => m.sector)));
    secSel.innerHTML =
      '<option value="">All Industries</option>' +
      sectors.map((s) => `<option value="${s}">${s}</option>`).join('');
  }

  const outSel = $('filter-outlet');
  const edOutSel = $('ed-outlet');
  if (outSel.options.length <= 1 && state.outlets.length > 0) {
    const oOpts = state.outlets.map((o) => `<option value="${o.name}">${o.name}</option>`).join('');
    outSel.innerHTML = '<option value="">All Publications</option>' + oOpts;
    edOutSel.innerHTML = '<option value="">Auto-Select Publication</option>' + oOpts;
  }

  const edNpcSel = $('ed-npc');
  if (edNpcSel.options.length === 0 && state.npcs.length > 0) {
    edNpcSel.innerHTML =
      '<option value="">Assign Featured Source Automatically</option>' +
      state.npcs.map((n) => `<option value="${n.name}">${n.name} (${n.institution})</option>`).join('');
  }
}

function getFilteredStories() {
  const q = ($('filter-search')?.value || '').trim().toLowerCase();
  const sym = $('filter-symbol')?.value || '';
  const sec = $('filter-sector')?.value || '';
  const dir = $('filter-direction')?.value || '';
  const type = $('filter-type')?.value || '';
  const outlet = $('filter-outlet')?.value || '';

  return state.stories.filter((s) => {
    if (sym && s.targetSymbol !== sym) return false;
    if (sec && s.targetSector !== sec) return false;
    if (dir && s.direction !== dir) return false;
    if (outlet && s.outlet !== outlet) return false;
    if (type === 'EARNINGS' && !s.isEarningsReport) return false;
    if (type === 'WIRE' && s.isEarningsReport) return false;
    if (state.activeTag && !s.tags.some((t) => t.toLowerCase() === state.activeTag.toLowerCase())) return false;
    if (
      q &&
      !s.headline.toLowerCase().includes(q) &&
      !s.context.toLowerCase().includes(q) &&
      !(s.npcInvolved || '').toLowerCase().includes(q) &&
      !s.targetSymbol.toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });
}

function renderStoryCard(s, isLead = false) {
  const arcBadge = s.arcType
    ? `<span class="badge badge-arc">${formatArcLabel(s.arcType).toUpperCase()}</span>`
    : '';
  const earnBadge = s.isEarningsReport
    ? '<span class="badge badge-arc">EARNINGS REPORT</span>'
    : '';
  const publicHeadline = formatPublicHeadline(s.headline);

  return `
    <article class="${isLead ? 'lead-card' : 'story-card'}" data-story-id="${s.id}">
      <div class="story-kicker">${escapeHtml(s.targetSector)} · ${escapeHtml(s.outlet)}</div>
      <div class="badge-row">
        <span class="badge">${s.targetSymbol}</span>
        ${arcBadge}${earnBadge}
      </div>
      ${isLead ? `<h2>${escapeHtml(publicHeadline)}</h2>` : `<h3>${escapeHtml(publicHeadline)}</h3>`}
      <div class="byline">By <strong>${escapeHtml(s.reporter)}</strong> · ${new Date(s.publishedAt).toLocaleString()}${s.wasRevised ? ' · Updated' : ''}</div>
      <p class="story-summary">${escapeHtml(s.summary)}</p>
      <div class="impact-strip">
        <span class="muted">Source: ${escapeHtml(s.npcInvolved || 'Markets Desk')}</span>
        <span class="muted">Read Article →</span>
      </div>
    </article>
  `;
}

function renderFollowingSubcard(s) {
  const arcBadge = s.arcType
    ? `<span class="badge badge-arc">${formatArcLabel(s.arcType).toUpperCase()}</span>`
    : '';
  const publicHeadline = formatPublicHeadline(s.headline);
  return `
    <article class="following-subcard" data-story-id="${s.id}">
      <div class="story-kicker">${escapeHtml(s.targetSector)} · ${escapeHtml(s.outlet)}</div>
      <div class="badge-row">
        <span class="badge">${s.targetSymbol}</span>
        ${arcBadge}
      </div>
      <h4>${escapeHtml(publicHeadline)}</h4>
      <div class="byline">By <strong>${escapeHtml(s.reporter)}</strong> · ${new Date(s.publishedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>
      <p class="story-summary">${escapeHtml(s.summary)}</p>
    </article>
  `;
}

function selectTopFollowingStories(filtered, leadId, maxCount = 4) {
  const candidates = filtered.filter((s) => s.id !== leadId && Boolean(s.arcType));
  if (candidates.length === 0) return [];

  // Rank candidates favoring the latest chapter of each active Following Story,
  // ordered by importance (Cover Story + intensity) and recency.
  const latestByArc = new Map();
  const extras = [];
  for (const s of candidates) {
    const key = s.arcId || `story_${s.id}`;
    const existing = latestByArc.get(key);
    if (!existing || s.publishedAt > existing.publishedAt) {
      if (existing) extras.push(existing);
      latestByArc.set(key, s);
    } else {
      extras.push(s);
    }
  }

  const sortByImportanceAndRecency = (a, b) => {
    const scoreA = (a.arcType === 'HEADLINE' ? 2 : 0) + (a.intensityWeight || 3);
    const scoreB = (b.arcType === 'HEADLINE' ? 2 : 0) + (b.intensityWeight || 3);
    // Prioritize stories published recently while letting higher-impact stories rise first
    const timeBucketA = Math.floor((a.publishedAt || 0) / (60 * 60 * 1000));
    const timeBucketB = Math.floor((b.publishedAt || 0) / (60 * 60 * 1000));
    if (timeBucketB !== timeBucketA) return timeBucketB - timeBucketA;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return (b.publishedAt || 0) - (a.publishedAt || 0);
  };

  const primary = Array.from(latestByArc.values()).sort(sortByImportanceAndRecency);
  const secondary = extras.sort(sortByImportanceAndRecency);
  return [...primary, ...secondary].slice(0, maxCount);
}

function renderFrontPage() {
  const filtered = getFilteredStories();
  const clearBtn = $('btn-clear-tag');
  clearBtn.classList.toggle('hidden', !state.activeTag);
  if (state.activeTag) $('active-tag-label').textContent = state.activeTag;

  const lead = filtered.find((s) => s.arcType === 'HEADLINE') || filtered[0] || null;
  $('lead-story-slot').innerHTML = lead
    ? renderStoryCard(lead, true)
    : '<div class="lead-card"><h2>No stories match the current filters.</h2></div>';

  // Directly below the main front-page headline, showcase the most important & recent Following Stories
  const topFollowing = lead ? selectTopFollowingStories(filtered, lead.id, 4) : [];
  const followingIds = new Set(topFollowing.map((s) => s.id));
  const leadFollowingSlot = $('lead-following-slot');
  if (leadFollowingSlot) {
    leadFollowingSlot.innerHTML =
      topFollowing.length > 0
        ? `
          <div class="lead-following-section">
            <div class="lead-following-header">
              <h3>Following Stories · Top Updates</h3>
              <button type="button" class="btn btn-ghost btn-sm" id="btn-see-all-following">All Following Stories →</button>
            </div>
            <div class="lead-following-grid">
              ${topFollowing.map((s) => renderFollowingSubcard(s)).join('')}
            </div>
          </div>
        `
        : '';
    $('btn-see-all-following')?.addEventListener('click', () => switchView('arcs'));
  }

  const rest = lead ? filtered.filter((s) => s.id !== lead.id && !followingIds.has(s.id)) : [];
  $('stories-grid').innerHTML = rest.map((s) => renderStoryCard(s, false)).join('');

  const activeArcs = state.arcs
    .filter((a) => a.active)
    .sort((a, b) => {
      if (a.type === 'HEADLINE' && b.type !== 'HEADLINE') return -1;
      if (b.type === 'HEADLINE' && a.type !== 'HEADLINE') return 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  const shownArcs = activeArcs.slice(0, 6);
  $('sidebar-arcs-list').innerHTML =
    shownArcs.length === 0
      ? '<div class="small muted">No developing stories yet.</div>'
      : shownArcs
          .map((a) => {
            const latestHead = formatPublicHeadline(a.history[a.history.length - 1] || a.niche);
            return `
              <div class="arc-mini" data-arc-symbol="${a.symbol}">
                <div class="badge-row" style="justify-content:space-between;">
                  <div>
                    <span class="badge badge-arc">${formatArcLabel(a.type)}</span>
                    <strong>${a.symbol}</strong>
                  </div>
                  <span class="small muted">${escapeHtml(a.sector)}</span>
                </div>
                <div class="small" style="margin-top:6px;">${escapeHtml(latestHead)}</div>
                <div class="small muted" style="margin-top:4px;">Updated ${new Date(a.updatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>
              </div>
            `;
          })
          .join('');

  document.querySelectorAll('[data-story-id]').forEach((card) => {
    card.addEventListener('click', () => openArticleModal(Number(card.dataset.storyId)));
  });
  document.querySelectorAll('[data-arc-symbol]').forEach((card) => {
    card.addEventListener('click', () => {
      $('filter-symbol').value = card.dataset.arcSymbol;
      renderFrontPage();
    });
  });
}

function renderArcsView() {
  if (state.arcs.length === 0) {
    $('arcs-board').innerHTML = '<div class="panel"><div class="panel-body small muted">No developing stories on file yet.</div></div>';
    return;
  }

  $('arcs-board').innerHTML = state.arcs
    .map((a) => {
      return `
        <div class="panel">
          <div class="panel-header">
            <div>
              <span class="badge badge-arc">${formatArcLabel(a.type)}</span>
              <strong style="margin-left:6px;">${a.symbol}</strong>
            </div>
            <span class="badge">${a.active ? 'Developing' : 'Archive'}</span>
          </div>
          <div class="panel-body">
            <div class="small muted" style="margin-bottom:10px;">${escapeHtml(a.sector)} · ${escapeHtml(a.niche)}</div>
            <ul style="margin:0;padding-left:18px;">
              ${a.history.map((h) => `<li class="small" style="margin-bottom:5px;">${escapeHtml(formatPublicHeadline(h))}</li>`).join('')}
            </ul>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderAdminArcsTracker() {
  const el = $('admin-arcs-tracker');
  if (!el) return;
  if (state.arcs.length === 0) {
    el.innerHTML = '<div class="small muted">No active or past Following Stories yet.</div>';
    return;
  }

  el.innerHTML = state.arcs
    .map((a) => {
      const pct = Math.round((a.currentDay / a.duration) * 100);
      return `
        <div class="panel">
          <div class="panel-header">
            <div>
              <span class="badge badge-arc">${formatArcLabel(a.type)}</span>
              <strong style="margin-left:6px;">${a.symbol}</strong>
              <span class="badge ${a.direction === 'UP' ? 'badge-up' : 'badge-down'}" style="margin-left:4px;">${formatSentiment(a.direction, a.intensity)}</span>
            </div>
            <span class="badge ${a.active ? 'badge-up' : ''}">${a.active ? `Day ${a.currentDay} of ${a.duration}` : `Completed (${a.duration}/${a.duration})`}</span>
          </div>
          <div class="panel-body">
            <div class="small muted">${escapeHtml(a.sector)} · ${escapeHtml(a.niche)}</div>
            <div class="progress-track" style="margin:8px 0 10px;"><div class="progress-fill" style="width:${pct}%"></div></div>
            <ol style="margin:0;padding-left:18px;">
              ${a.history.map((h) => `<li class="small" style="margin-bottom:4px;">${escapeHtml(h)}</li>`).join('')}
            </ol>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderNewsroomLists() {
  $('npc-cast-list').innerHTML = state.npcs
    .map(
      (n) => `
      <div class="npc-item">
        <div><strong>${escapeHtml(n.name)}</strong> <span class="badge">${escapeHtml(n.category)}</span></div>
        <div class="small muted">${escapeHtml(n.title)} · ${escapeHtml(n.institution)}</div>
      </div>
    `
    )
    .join('');
}

function renderDeepSeekConfig() {
  const cfg = state.status?.deepseek;
  if (!cfg) return;
  const badge = $('deepseek-key-badge');
  if (badge) {
    badge.textContent = cfg.hasApiKey
      ? `API Key Ready (${cfg.apiKeySource})`
      : 'Local Fallback (No Key Set)';
    badge.className = `badge ${cfg.hasApiKey ? 'badge-up' : 'badge-arc'}`;
  }
  document.querySelectorAll('[data-deepseek-model]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.deepseekModel === cfg.model);
  });
}

function renderReleaseQueue() {
  const listEl = $('release-queue-list');
  const sumEl = $('queue-summary-line');
  if (!listEl || !sumEl) return;

  const sum = state.queueSummary;
  if (sum) {
    sumEl.textContent = `${sum.total} Prewritten · ${sum.queued} Queued · ${sum.flaggedForRevision} Flagged for Revision · ${sum.published} Published (${sum.revisedAndPublished} Revised)`;
  }

  const filter = $('queue-filter')?.value || 'ALL';
  const rows = state.queue.filter((item) => {
    if (filter === 'QUEUED') return item.status === 'QUEUED';
    if (filter === 'FLAGGED') return item.status === 'QUEUED' && item.needsRevision;
    if (filter.startsWith('E')) return item.editionDay === Number(filter.slice(1));
    return true;
  });

  if (rows.length === 0) {
    listEl.innerHTML = '<div class="small muted">No scheduled stories match this filter.</div>';
    return;
  }

  listEl.innerHTML = rows
    .map((q) => {
      const s = q.story;
      const isQueued = q.status === 'QUEUED';
      const statusBadge =
        q.status === 'REVISED_PUBLISHED'
          ? '<span class="badge badge-arc">REVISED &amp; PUBLISHED</span>'
          : q.status === 'PUBLISHED'
            ? '<span class="badge badge-up">PUBLISHED</span>'
            : q.needsRevision
              ? '<span class="badge badge-down">FLAGGED FOR REVISION</span>'
              : '<span class="badge">QUEUED</span>';
      const depsText =
        q.dependsOn && q.dependsOn.length > 0 ? `References: ${q.dependsOn.join(', ')}` : 'Standalone';
      const condCount = (q.revisionConditions || []).length;
      const upstreamFlags = (q.revisionReasons || []).filter((r) => r.type === 'UPSTREAM_STORY_ALTERED');

      const arcDayBadge =
        s.arcDay && s.arcDuration
          ? `<span class="badge badge-arc">${formatArcLabel(s.slotType)} · Day ${s.arcDay} of ${s.arcDuration}</span>`
          : '';
      const dirBadge = `<span class="badge ${s.direction === 'UP' ? 'badge-up' : 'badge-down'}">${s.direction} ${s.intensityWeight}/5</span>`;

      return `
        <div class="queue-row ${q.needsRevision ? 'flagged' : ''} ${!isQueued ? 'published' : ''}">
          <div class="queue-meta">
            <div class="badge-row" style="margin-bottom:4px;">
              <span class="badge">#${q.sequenceOrder} · ${q.storyKey}</span>
              <span class="badge">Edition ${q.editionDay}</span>
              <span class="badge">${s.targetSymbol}</span>
              ${dirBadge}
              ${arcDayBadge}
              ${statusBadge}
            </div>
            <div><strong>${escapeHtml(s.headline)}</strong></div>
            <div class="small muted" style="margin-top:3px;">
              ${escapeHtml(depsText)} · ${condCount} live ${condCount === 1 ? 'condition' : 'conditions'} · ${escapeHtml(s.outlet)}
            </div>
            ${
              upstreamFlags.length > 0
                ? `<div class="small" style="color:#fcd34d;margin-top:4px;">Upstream change noted from ${upstreamFlags.map((u) => u.sourceStoryKey).join(', ')} — will revise right before press.</div>`
                : ''
            }
          </div>
          <div class="queue-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-inspect-schema="${q.storyKey}">Inspect Schema</button>
            ${
              isQueued
                ? `<button type="button" class="btn btn-ghost btn-sm" data-flag-story="${q.storyKey}">Flag Revision</button>
                   <button type="button" class="btn btn-accent btn-sm" data-publish-story="${q.storyKey}">Publish Now</button>`
                : ''
            }
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-inspect-schema]').forEach((btn) => {
    btn.addEventListener('click', () => openSchemaModal(btn.dataset.inspectSchema));
  });
  listEl.querySelectorAll('[data-flag-story]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/queue/${encodeURIComponent(btn.dataset.flagStory)}/flag`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Editorial desk flagged this story for pre-publish live revision.' })
      });
      showToast(`Flagged ${btn.dataset.flagStory} for pre-publish revision.`);
      await loadAll();
    });
  });
  listEl.querySelectorAll('[data-publish-story]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const res = await api(`/api/queue/${encodeURIComponent(btn.dataset.publishStory)}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      const revNote = res.wasRevised
        ? ` (Revised JIT via ${res.revision?.modelUsed || 'DeepSeek'}; flagged ${res.flaggedDownstream?.length || 0} downstream)`
        : ' (Published directly — no revision needed)';
      showToast(`Published ${btn.dataset.publishStory}${revNote}`);
      await loadAll();
    });
  });
}

function renderRevisionsLog() {
  const el = $('revisions-log-list');
  if (!el) return;
  if (!state.revisions || state.revisions.length === 0) {
    el.innerHTML =
      '<div class="small muted">No stories have required pre-publish revision yet. Revisions run just-in-time right before publication whenever live market conditions or referenced stories change.</div>';
    return;
  }

  el.innerHTML = state.revisions
    .map(
      (r) => `
      <div class="revision-item">
        <div class="badge-row" style="justify-content:space-between;margin-bottom:4px;">
          <div>
            <span class="badge badge-arc">${escapeHtml(r.storyKey)}</span>
            <span class="badge">${escapeHtml(r.modelUsed)}</span>
            ${
              r.flaggedDownstream && r.flaggedDownstream.length > 0
                ? `<span class="badge badge-inv">Flagged downstream: ${escapeHtml(r.flaggedDownstream.join(', '))}</span>`
                : ''
            }
          </div>
          <span class="small muted">${new Date(r.revisedAt).toLocaleString()}</span>
        </div>
        <div><strong>${escapeHtml(r.revisedHeadline)}</strong></div>
        <div class="small muted">Original: ${escapeHtml(r.originalHeadline)}</div>
        <div class="small" style="margin-top:4px;">${escapeHtml(r.changeSummary)}</div>
      </div>
    `
    )
    .join('');
}

async function openSchemaModal(storyKey) {
  const preview = await api(`/api/queue/${encodeURIComponent(storyKey)}/schema`);
  const condHtml =
    preview.triggeredConditions.length > 0
      ? preview.triggeredConditions
          .map(
            (c) =>
              `<div class="small" style="margin-bottom:4px;">• <strong>[${escapeHtml(c.severity)}]</strong> ${escapeHtml(c.reason)} <span class="muted">(${escapeHtml(c.expectedRule)} · observed: ${escapeHtml(String(c.observedValue))})</span></div>`
          )
          .join('')
      : '<div class="small muted">No live conditions currently triggered — this story would publish directly with zero LLM calls unless flagged.</div>';

  $('schema-modal-content').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:12px;">
      <div>
        <div class="badge-row" style="margin-bottom:6px;">
          <span class="badge badge-arc">${escapeHtml(preview.storyKey)}</span>
          <span class="badge">Model: ${escapeHtml(preview.deepseekModel)}</span>
          <span class="badge ${preview.shouldRevise ? 'badge-down' : 'badge-up'}">${preview.shouldRevise ? 'WILL REVISE BEFORE PRESS' : 'READY AS WRITTEN'}</span>
        </div>
        <h3 style="margin:0;font-family:var(--serif);">DeepSeek Revision Prompt Schema (revision_request_v1)</h3>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" id="btn-close-schema">✕</button>
    </div>
    <div class="outcome-box">
      <div class="small muted" style="margin-bottom:4px;"><strong>Live Pre-Publish Condition Check:</strong></div>
      ${condHtml}
    </div>
    <div class="small muted" style="margin-bottom:6px;">Structured JSON payload fed to DeepSeek if revision runs:</div>
    <pre class="schema-pre">${escapeHtml(JSON.stringify(preview.payload, null, 2))}</pre>
  `;

  $('schema-modal').classList.remove('hidden');
  $('btn-close-schema').addEventListener('click', () => $('schema-modal').classList.add('hidden'));
}

async function openArticleModal(storyId) {
  const { story, related } = await api(`/api/news/${storyId}`);
  const exchangeUrl = '/';
  const publicHeadline = formatPublicHeadline(story.headline);
  const arcBadge = story.arcType
    ? `<span class="badge badge-arc">${formatArcLabel(story.arcType).toUpperCase()}</span>`
    : '';
  const earnBadge = story.isEarningsReport
    ? '<span class="badge badge-arc">EARNINGS REPORT</span>'
    : '';

  $('article-modal-content').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;border-bottom:1px solid var(--border);padding-bottom:14px;">
      <div>
        <div class="badge-row" style="margin-bottom:8px;">
          <span class="badge">${story.targetSymbol}</span>
          <span class="badge">${escapeHtml(story.targetSector)}</span>
          ${arcBadge}${earnBadge}
        </div>
        <h2 style="margin:0;font-family:var(--serif);font-size:26px;line-height:1.22;">${escapeHtml(publicHeadline)}</h2>
        <div class="small muted" style="margin-top:8px;">
          By <strong>${escapeHtml(story.reporter)}</strong> | ${escapeHtml(story.outlet)} · ${new Date(story.publishedAt).toLocaleString()}${story.wasRevised ? ' · Updated' : ''}
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-shrink:0;">
        <a class="btn btn-primary btn-sm" href="${exchangeUrl}/?symbol=${encodeURIComponent(story.targetSymbol)}" target="_blank" rel="noopener" style="text-decoration:none;">View ${story.targetSymbol} on AIX ↗</a>
        <button class="btn btn-ghost btn-sm" id="btn-close-article">✕</button>
      </div>
    </div>

    <div class="article-body">${renderClickableStoryBody(story.context)}</div>

    <div class="badge-row" style="margin-bottom:14px;">
      <span class="small muted">Topics:</span>
      ${story.tags
        .filter((t) => !/^(ArcDay|CompetitorInversion|Rival Spillover|RevisedLive|Updated Edition)/i.test(t))
        .map((t) => `<button class="tag-btn" data-pick-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`)
        .join('')}
    </div>

    ${
      related.length > 0
        ? `<div style="border-top:1px solid var(--border);padding-top:12px;">
             <strong>Related Coverage</strong>
             ${related
               .map(
                 (r) => `<div class="related-item" data-open-related="${r.id}">
                   <div class="small muted">${r.targetSymbol} · ${r.outlet} · ${new Date(r.publishedAt).toLocaleDateString()}</div>
                   <div><strong>${escapeHtml(formatPublicHeadline(r.headline))}</strong></div>
                 </div>`
               )
               .join('')}
           </div>`
        : ''
    }
  `;

  $('article-modal').classList.remove('hidden');
  $('btn-close-article').addEventListener('click', () => $('article-modal').classList.add('hidden'));
  $('article-modal-content').querySelectorAll('[data-pick-tag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTag = btn.dataset.pickTag;
      $('article-modal').classList.add('hidden');
      renderFrontPage();
    });
  });
  $('article-modal-content').querySelectorAll('[data-open-related]').forEach((el) => {
    el.addEventListener('click', () => openArticleModal(Number(el.dataset.openRelated)));
  });
}

function switchView(name) {
  state.activeView = name;
  document.querySelectorAll('.nav-tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.view === name);
  });
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('active', v.id === `view-${name}`);
  });
}

function connectSSE() {
  const es = new EventSource('api/stream');
  es.addEventListener('story', async () => {
    await loadAll();
  });
  es.addEventListener('edition', async () => {
    await loadAll();
  });
  es.addEventListener('queue', async () => {
    await loadAll();
  });
  es.addEventListener('config', async () => {
    await loadAll();
  });
  es.addEventListener('schedule', async () => {
    await loadAll();
  });
}

function bindEvents() {
  document.querySelectorAll('.nav-tab[data-view]').forEach((t) => {
    t.addEventListener('click', () => switchView(t.dataset.view));
  });

  ['filter-search', 'filter-symbol', 'filter-sector', 'filter-direction', 'filter-type', 'filter-outlet'].forEach(
    (id) => $(id)?.addEventListener(id === 'filter-search' ? 'input' : 'change', renderFrontPage)
  );

  $('btn-clear-tag').addEventListener('click', () => {
    state.activeTag = null;
    renderFrontPage();
  });

  $('article-modal').addEventListener('click', (e) => {
    if (e.target === $('article-modal')) $('article-modal').classList.add('hidden');
  });

  $('schema-modal')?.addEventListener('click', (e) => {
    if (e.target === $('schema-modal')) $('schema-modal').classList.add('hidden');
  });

  $('queue-filter')?.addEventListener('change', renderReleaseQueue);

  $('btn-publish-next-queued')?.addEventListener('click', async () => {
    const res = await api('/api/queue/publish-next', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    const note = res.wasRevised
      ? ` (Revised prior to press via ${res.revision?.modelUsed || 'DeepSeek'})`
      : '';
    showToast(`Now on the Wire: ${res.story.headline}${note}`);
    await loadAll();
  });

  document.querySelectorAll('[data-deepseek-model]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const model = btn.dataset.deepseekModel;
      await api('/api/admin/deepseek', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model })
      });
      showToast(`DeepSeek rewrite model switched to ${model}.`);
      await loadAll();
    });
  });

  $('btn-save-deepseek-key')?.addEventListener('click', async () => {
    const val = $('deepseek-key-input').value.trim();
    if (!val) return;
    await api('/api/admin/deepseek', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: val })
    });
    $('deepseek-key-input').value = '';
    showToast('DeepSeek API key saved for this server session.');
    await loadAll();
  });

  $('btn-quick-breaking').addEventListener('click', async () => {
    const res = await api('/api/news/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    showToast(`Now on the Wire: ${res.story.headline}`);
    await loadAll();
  });

  const runEdition = async () => {
    const res = await api('/api/news/daily-edition', { method: 'POST', body: '{}' });
    showToast(`Daily Edition printed — ${res.count} new stories on the wire.`);
    await loadAll();
  };
  $('btn-quick-edition').addEventListener('click', runEdition);
  $('btn-advance-edition').addEventListener('click', runEdition);

  $('custom-story-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await api('/api/news/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: $('ed-symbol').value,
        direction: $('ed-direction').value,
        intensityWeight: Number($('ed-intensity').value),
        impactScope: $('ed-scope').value,
        competitorInversion: $('ed-inversion').checked,
        npcName: $('ed-npc').value || null,
        outletName: $('ed-outlet').value || null,
        headline: $('ed-headline').value.trim() || null,
        context: $('ed-context').value.trim() || null
      })
    });
    showToast(`Breaking story published for ${res.story.targetSymbol}.`);
    $('ed-headline').value = '';
    $('ed-context').value = '';
    await loadAll();
    switchView('frontpage');
  });

  $('btn-publish-earnings').addEventListener('click', async () => {
    const sym = $('earnings-symbol').value;
    await api('/api/news/earnings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: sym })
    });
    showToast(`Quarterly earnings report published for ${sym}.`);
    await loadAll();
  });

  document.querySelectorAll('[data-news-ms]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api('/api/news/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intervalMs: Number(btn.dataset.newsMs) })
      });
      await loadAll();
    });
  });

  $('btn-news-pause').addEventListener('click', async () => {
    const paused = !(state.status?.schedule?.paused);
    await api('/api/news/schedule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused })
    });
    await loadAll();
  });
}

async function init() {
  bindEvents();
  await loadAll();
  connectSSE();
  const params = new URLSearchParams(window.location.search);
  const storyId = params.get('story');
  if (storyId) openArticleModal(Number(storyId));
}

init().catch((err) => {
  console.error(err);
  showToast(`Unable to load news wire: ${err.message}`);
});
