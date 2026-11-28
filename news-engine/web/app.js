const state = {
  activeView: 'frontpage',
  status: null,
  stories: [],
  arcs: [],
  npcs: [],
  outlets: [],
  activeTag: null,
  selectedStoryId: null
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

async function api(url, options = {}) {
  const res = await fetch(url, options);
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
    return '<span class="muted">Archival Edition</span>';
  }
  const p = imp.primaryImpact;
  const sign = p.pctMove >= 0 ? '+' : '';
  const cls = p.pctMove >= 0 ? 'up' : 'down';
  const rippleCount = (imp.spillovers?.length || 0) + (imp.competitorInversions?.length || 0) + (imp.sectorImpacts?.length || 0);
  return `<span class="${cls}">${p.symbol} ${sign}${p.pctMove.toFixed(2)}%</span><span class="muted">${rippleCount} linked moves</span>`;
}

async function loadAll() {
  const [status, stories, arcs, npcs, outlets] = await Promise.all([
    api('/api/status'),
    api('/api/news?limit=120'),
    api('/api/arcs'),
    api('/api/npcs'),
    api('/api/outlets')
  ]);
  state.status = status;
  state.stories = stories;
  state.arcs = arcs;
  state.npcs = npcs;
  state.outlets = outlets.outlets;

  renderHeader();
  populateFilterControls();
  renderFrontPage();
  renderArcsView();
  renderNewsroomLists();
}

function renderHeader() {
  if (!state.status) return;
  const pill = $('exchange-conn-pill');
  pill.classList.toggle('connected', Boolean(state.status.exchangeConnected));
  $('exchange-conn-text').textContent = state.status.exchangeConnected
    ? `Connected to 0xExchange (${state.status.markets.length} markets)`
    : '0xExchange Offline (Cached Catalog)';
  $('link-exchange-home').href = state.status.exchangeUrl;

  if (state.stories.length > 0) {
    $('wire-headline').textContent = `[${state.stories[0].outlet}] ${state.stories[0].headline}`;
  }

  const sched = state.status.schedule;
  const mins = Math.round(sched.autoIntervalMs / 60000);
  $('auto-status-pill').textContent = sched.paused
    ? 'Auto-Publish: PAUSED'
    : `Auto-Publish: Every ${mins}m`;
  $('btn-news-pause').textContent = sched.paused ? 'Resume Auto-Publish' : 'Pause';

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
    symSel.innerHTML = '<option value="">All Securities (24)</option>' + opts;
    edSymSel.innerHTML = opts;
    earnSymSel.innerHTML = opts;
  }

  const secSel = $('filter-sector');
  if (secSel.options.length <= 1) {
    const sectors = Array.from(new Set(state.status.markets.map((m) => m.sector)));
    secSel.innerHTML =
      '<option value="">All Sectors</option>' +
      sectors.map((s) => `<option value="${s}">${s}</option>`).join('');
  }

  const outSel = $('filter-outlet');
  const edOutSel = $('ed-outlet');
  if (outSel.options.length <= 1 && state.outlets.length > 0) {
    const oOpts = state.outlets.map((o) => `<option value="${o.name}">${o.name}</option>`).join('');
    outSel.innerHTML = '<option value="">All Outlets</option>' + oOpts;
    edOutSel.innerHTML = '<option value="">Random Outlet</option>' + oOpts;
  }

  const edNpcSel = $('ed-npc');
  if (edNpcSel.options.length === 0 && state.npcs.length > 0) {
    edNpcSel.innerHTML =
      '<option value="">Random OxNet NPC</option>' +
      state.npcs.map((n) => `<option value="${n.name}">${n.name} (${n.institution})</option>`).join('');
  }
}

function getFilteredStories() {
  const q = ($('filter-search').value || '').trim().toLowerCase();
  const sym = $('filter-symbol').value;
  const sec = $('filter-sector').value;
  const dir = $('filter-direction').value;
  const type = $('filter-type').value;
  const outlet = $('filter-outlet').value;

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
  const dirClass = s.direction === 'UP' ? 'badge-up' : 'badge-down';
  const arcBadge = s.arcType
    ? `<span class="badge badge-arc">${s.arcType} DAY ${s.arcDay}/${s.arcDuration}</span>`
    : '';
  const invBadge = s.competitorInversion
    ? '<span class="badge badge-inv">COMPETITOR INVERSION</span>'
    : '';
  const earnBadge = s.isEarningsReport
    ? '<span class="badge badge-arc">QUARTERLY REPORT</span>'
    : '';

  return `
    <article class="${isLead ? 'lead-card' : 'story-card'}" data-story-id="${s.id}">
      <div class="badge-row">
        <span class="badge">${s.targetSymbol}</span>
        <span class="badge ${dirClass}">${s.direction} · ${s.intensityWeight}/5</span>
        ${arcBadge}${invBadge}${earnBadge}
      </div>
      ${isLead ? `<h2>${escapeHtml(s.headline)}</h2>` : `<h3>${escapeHtml(s.headline)}</h3>`}
      <div class="small muted">By <strong>${escapeHtml(s.reporter)}</strong> · ${escapeHtml(s.outlet)} · ${new Date(s.publishedAt).toLocaleString()}</div>
      <p style="margin:2px 0;">${escapeHtml(s.summary)}</p>
      <div class="small muted">Quoted: ${escapeHtml(s.npcInvolved || 'Market Desk')}</div>
      <div class="impact-strip">${formatImpactSummary(s)}</div>
    </article>
  `;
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

  const rest = lead ? filtered.filter((s) => s.id !== lead.id) : [];
  $('stories-grid').innerHTML = rest.map((s) => renderStoryCard(s, false)).join('');

  const activeArcs = state.arcs.filter((a) => a.active);
  $('sidebar-arcs-list').innerHTML =
    activeArcs.length === 0
      ? '<div class="small muted">No active multi-day arcs. Click "Publish Daily Edition (8)" to start new arcs.</div>'
      : activeArcs
          .map((a) => {
            const pct = Math.round((a.currentDay / a.duration) * 100);
            return `
              <div class="arc-mini" data-arc-symbol="${a.symbol}">
                <div class="badge-row" style="justify-content:space-between;">
                  <div>
                    <span class="badge badge-arc">${a.type}</span>
                    <strong>${a.symbol}</strong>
                  </div>
                  <span class="badge ${a.direction === 'UP' ? 'badge-up' : 'badge-down'}">${a.direction} ${a.intensity}/5</span>
                </div>
                <div class="small" style="margin-top:5px;">${escapeHtml(a.history[a.history.length - 1] || a.niche)}</div>
                <div class="small muted" style="margin-top:4px;">Day ${a.currentDay} of ${a.duration}</div>
                <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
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
  $('arcs-board').innerHTML = state.arcs
    .map((a) => {
      const pct = Math.round((a.currentDay / a.duration) * 100);
      return `
        <div class="panel">
          <div class="panel-header">
            <div>
              <span class="badge badge-arc">${a.type}</span>
              <strong style="margin-left:6px;">${a.symbol}</strong>
            </div>
            <span class="badge ${a.active ? 'badge-up' : ''}">${a.active ? `Active Day ${a.currentDay}/${a.duration}` : 'Completed'}</span>
          </div>
          <div class="panel-body">
            <div class="small muted">${escapeHtml(a.sector)} · ${escapeHtml(a.niche)}</div>
            <div class="progress-track" style="margin:8px 0 12px;"><div class="progress-fill" style="width:${pct}%"></div></div>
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

async function openArticleModal(storyId) {
  const { story, related } = await api(`/api/news/${storyId}`);
  const imp = story.exchangeImpact;
  const exchangeUrl = state.status?.exchangeUrl || 'http://127.0.0.1:8080';

  let impactHtml = '<div class="small muted">Archival story (no live shock executed on startup seed).</div>';
  if (imp && imp.ok && imp.primaryImpact) {
    const p = imp.primaryImpact;
    const pSign = p.pctMove >= 0 ? '+' : '';
    const extraMoves = [
      ...(imp.sectorImpacts || []).map((x) => `${x.symbol} ${x.pctMove >= 0 ? '+' : ''}${x.pctMove}% (sector)`),
      ...(imp.competitorInversions || []).map((x) => `${x.symbol} ${x.pctMove >= 0 ? '+' : ''}${x.pctMove}% (inversion)`),
      ...(imp.spillovers || []).map((x) => `${x.targetSymbol} ${x.pctChange >= 0 ? '+' : ''}${x.pctChange}% (ripple)`)
    ];
    impactHtml = `
      <div class="mono">
        Primary Move: <strong>${p.symbol}</strong> ${p.priceBefore} Δ → <strong>${p.priceAfter} Δ</strong>
        (<span class="${p.pctMove >= 0 ? 'up' : 'down'}">${pSign}${p.pctMove}%</span>)
      </div>
      ${
        extraMoves.length > 0
          ? `<div class="small muted" style="margin-top:6px;">Connected Market Moves: ${extraMoves.join(' · ')}</div>`
          : ''
      }
    `;
  }

  $('article-modal-content').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;">
      <div>
        <div class="badge-row" style="margin-bottom:8px;">
          <span class="badge">${story.targetSymbol}</span>
          <span class="badge ${story.direction === 'UP' ? 'badge-up' : 'badge-down'}">${story.direction} · ${story.intensityWeight}/5</span>
          <span class="badge">${escapeHtml(story.targetSector)}</span>
          ${story.competitorInversion ? '<span class="badge badge-inv">COMPETITOR INVERSION</span>' : ''}
        </div>
        <h2 style="margin:0;font-family:var(--serif);font-size:24px;">${escapeHtml(story.headline)}</h2>
        <div class="small muted" style="margin-top:6px;">
          By <strong>${escapeHtml(story.reporter)}</strong> | ${escapeHtml(story.outlet)} · ${new Date(story.publishedAt).toLocaleString()}
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        <a class="btn btn-primary btn-sm" href="${exchangeUrl}/?symbol=${encodeURIComponent(story.targetSymbol)}" target="_blank" rel="noopener" style="text-decoration:none;">Trade ${story.targetSymbol} ↗</a>
        <button class="btn btn-ghost btn-sm" id="btn-close-article">✕</button>
      </div>
    </div>

    <div class="article-body">${renderClickableStoryBody(story.context)}</div>

    <div class="outcome-box">
      <div class="small muted"><strong>Expected Economic Outcome:</strong></div>
      <div>${escapeHtml(story.expectedOutcome)}</div>
    </div>

    <div class="impact-box">
      <div class="small muted" style="margin-bottom:4px;"><strong>Live 0xExchange Price Impact:</strong></div>
      ${impactHtml}
    </div>

    <div class="badge-row" style="margin-bottom:14px;">
      <span class="small muted">Tags:</span>
      ${story.tags.map((t) => `<button class="tag-btn" data-pick-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`).join('')}
    </div>

    ${
      related.length > 0
        ? `<div style="border-top:1px solid var(--border);padding-top:12px;">
             <strong>Related Stories</strong>
             ${related
               .map(
                 (r) => `<div class="related-item" data-open-related="${r.id}">
                   <div class="small muted">${r.targetSymbol} · ${r.outlet} · ${new Date(r.publishedAt).toLocaleDateString()}</div>
                   <div><strong>${escapeHtml(r.headline)}</strong></div>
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
  const es = new EventSource('/api/stream');
  es.addEventListener('story', async () => {
    await loadAll();
  });
  es.addEventListener('edition', async () => {
    await loadAll();
  });
}

function bindEvents() {
  document.querySelectorAll('.nav-tab[data-view]').forEach((t) => {
    t.addEventListener('click', () => switchView(t.dataset.view));
  });

  ['filter-search', 'filter-symbol', 'filter-sector', 'filter-direction', 'filter-type', 'filter-outlet'].forEach(
    (id) => $(id).addEventListener(id === 'filter-search' ? 'input' : 'change', renderFrontPage)
  );

  $('btn-clear-tag').addEventListener('click', () => {
    state.activeTag = null;
    renderFrontPage();
  });

  $('article-modal').addEventListener('click', (e) => {
    if (e.target === $('article-modal')) $('article-modal').classList.add('hidden');
  });

  $('btn-quick-breaking').addEventListener('click', async () => {
    const res = await api('/api/news/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    showToast(`Published: ${res.story.headline}`);
    await loadAll();
  });

  const runEdition = async () => {
    const res = await api('/api/news/daily-edition', { method: 'POST', body: '{}' });
    showToast(`Published ${res.count}-story Daily Edition & updated 0xExchange prices!`);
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
    showToast(`Published & moved ${res.story.targetSymbol}!`);
    $('ed-headline').value = '';
    $('ed-context').value = '';
    await loadAll();
    switchView('frontpage');
  });

  $('btn-publish-earnings').addEventListener('click', async () => {
    const sym = $('earnings-symbol').value;
    const res = await api('/api/news/earnings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: sym })
    });
    showToast(`Published Quarterly Earnings Report for ${sym}!`);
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
  showToast(`0xNews error: ${err.message}`);
});
