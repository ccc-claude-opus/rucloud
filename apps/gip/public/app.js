(() => {
  'use strict';
  const app = document.getElementById('app'), input = document.getElementById('search-input');
  const form = document.getElementById('search-form'), tabs = document.getElementById('ecosystem-tabs');
  const ECO = {
    lean: { label: 'Lean', manifest: 'lakefile.toml' }, cpp: { label: 'C/C++', manifest: 'conanfile.txt' },
    rust: { label: 'Rust', manifest: 'Cargo.toml' }, npm: { label: 'npm', manifest: 'package.json' },
    pip: { label: 'Python (pip)', manifest: 'requirements.txt' },
  };
  const INSTALL_CODE = `cargo install --git https://github.com/ccc-claude-opus/rucloud gip
gip search json
gip install lean:mathlib
gip install cpp:fmt`;
  let debounceTimer = 0, renderToken = 0, currentEco = 'all', lastReturnHash = '#eco=all';
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
  const isEco = (eco) => Object.prototype.hasOwnProperty.call(ECO, eco);
  const numeric = (value) => value !== null && value !== '' && Number.isFinite(Number(value));
  const compact = (value) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return String(value ?? '');
    for (const [size, suffix] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']]) {
      if (Math.abs(number) >= size) return `${parseFloat((number / size).toFixed(1))}${suffix}`;
    }
    return String(Math.round(number));
  };
  const exact = (value) => numeric(value) ? Number(value).toLocaleString('zh-TW') : '—';
  const safeUrl = (value) => {
    try {
      const url = new URL(String(value));
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  };
  const pkgHref = (eco, name) => `#pkg=${encodeURIComponent(eco)}/${encodeURIComponent(name)}`;
  async function api(path) {
    const response = await fetch(path, { headers: { Accept: 'application/json' } });
    let data = {};
    try { data = await response.json(); } catch { /* 回應不是 JSON */ }
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }
  async function refreshEcosystems() {
    try {
      const ecosystems = await api('/api/ecosystems');
      for (const item of ecosystems) {
        if (isEco(item.id) && item.manifest) ECO[item.id].manifest = String(item.manifest);
      }
    } catch { /* 靜態備用資料仍可使用 */ }
  }
  function copyButton(command) {
    return `<button type="button" class="copy-button" data-copy="${esc(command)}">複製</button>`;
  }
  function hotItem(pkg, eco) {
    const stars = numeric(pkg.stars) ? `<span class="hot-stars">★ ${compact(pkg.stars)}</span>` : '';
    return `<li class="hot-item">
      <div class="hot-item-header"><a class="hot-name" href="${pkgHref(eco, pkg.name)}">${esc(pkg.name)}</a>${stars}</div>
      <p class="hot-description">${esc(pkg.description || '暫無描述')}</p>
    </li>`;
  }
  function hotList(packages, eco, full = false) {
    const items = packages.length ? packages.map((pkg) => hotItem(pkg, eco)).join('') : '<li class="empty-inline">暫無套件</li>';
    return `<ul class="hot-list${full ? ' hot-list-full' : ''}">${items}</ul>`;
  }
  function resultCard(pkg, fallbackEco) {
    const eco = isEco(pkg.eco) ? pkg.eco : fallbackEco;
    const label = ECO[eco]?.label || eco;
    const version = pkg.version ? `<span class="result-version">${esc(pkg.version)}</span>` : '';
    const metric = numeric(pkg.stars)
      ? `<span class="result-stat">★ ${compact(pkg.stars)}</span>`
      : numeric(pkg.downloads)
        ? `<span class="result-stat">↓ ${compact(pkg.downloads)} 下載</span>` : '';
    const command = pkg.gip || `gip install ${eco}:${pkg.name}`;
    return `<li class="result-card">
      <div class="result-main">
        <div class="result-title-row"><a class="result-name" href="${pkgHref(eco, pkg.name)}">${esc(pkg.name)}</a><span class="tag tag-${eco}">${esc(label)}</span>${version}</div>
        <p class="result-description">${esc(pkg.description || '暫無描述')}</p>
      </div>
      <div class="result-side">${metric}${copyButton(command)}</div>
    </li>`;
  }
  function resultGroup(group) {
    if (!isEco(group.eco)) return '';
    const results = Array.isArray(group.results) ? group.results : [];
    const error = group.error ? `<p class="group-error" role="alert">${esc(group.error)}</p>` : '';
    return `<section class="result-group">
      <div class="result-group-header"><h2>${esc(ECO[group.eco].label)}（${results.length}）</h2></div>
      ${error}<ul class="result-list">${results.map((pkg) => resultCard(pkg, group.eco)).join('')}</ul>
    </section>`;
  }
  function errorHtml(title, message, backHash = '') {
    const back = backHash ? `<a class="back-link" href="${esc(backHash)}">← 回到搜尋</a>` : '';
    return `<div class="error-box" role="alert"><strong>${esc(title)}</strong><p>${esc(message)}</p>${back}</div>`;
  }
  function githubUrl(pkg) {
    const repo = String(pkg.repo || '');
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return `https://github.com/${repo}`;
    try {
      const url = new URL(String(pkg.repository || ''));
      const [owner, name] = url.pathname.split('/').filter(Boolean);
      if (url.hostname === 'github.com' && owner && name) {
        return `https://github.com/${owner}/${name.replace(/\.git$/, '')}`;
      }
    } catch { /* 不是可解析的網址 */ }
    return '';
  }
  function externalLink(value, text) {
    const url = safeUrl(value);
    return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text || value)}</a>` : '—';
  }
  async function renderHome(token) {
    app.innerHTML = '<div class="loading" role="status">搜尋中…</div>';
    const tops = await Promise.all(['lean', 'cpp'].map(async (eco) => {
      try { return { eco, data: await api(`/api/top?eco=${eco}`) }; }
      catch (error) { return { eco, error: error.message }; }
    }));
    if (token !== renderToken) return;
    const columns = tops.map(({ eco, data, error }) => {
      const packages = Array.isArray(data?.results) ? data.results.slice(0, 20) : [];
      return `<div class="hot-column">
        <h2>${esc(ECO[eco].label)} 熱門套件</h2>
        ${error ? `<p class="group-error" role="alert">${esc(error)}</p>` : hotList(packages, eco)}
        <a class="see-all" href="#eco=${eco}">看全部 100 個 →</a>
      </div>`;
    }).join('');
    app.innerHTML = `<section class="hero"><h1>gip 多語言套件搜尋</h1><p>gip 替 Lean（lake）與 C/C++（conan / CMake）整理 GitHub 上最重要的前 100 個套件；Rust、npm、pip 直接轉接官方 registry。</p></section>
      <section class="section"><h2 class="section-title">安裝 gip CLI</h2><div class="install-panel">
        <p>安裝後即可跨語言搜尋與安裝套件：</p>
        <div class="code-block"><div class="code-heading"><span>Terminal</span>${copyButton(INSTALL_CODE)}</div><pre>${esc(INSTALL_CODE)}</pre></div>
      </div></section>
      <section class="section hot-grid">${columns}</section>`;
  }
  async function renderHot(eco, token) {
    app.innerHTML = '<div class="loading" role="status">搜尋中…</div>';
    try {
      const data = await api(`/api/top?eco=${eco}`);
      if (token !== renderToken) return;
      const packages = Array.isArray(data.results) ? data.results.slice(0, 100) : [];
      app.innerHTML = `<section class="section hot-page"><div class="hot-page-header"><h1 class="section-title">${esc(ECO[eco].label)} 熱門套件</h1><span class="result-count">共 ${packages.length} 個</span></div>${hotList(packages, eco, true)}</section>`;
    } catch (error) {
      if (token === renderToken) app.innerHTML = errorHtml('無法載入熱門套件', error.message, '#eco=all');
    }
  }
  async function renderSearch(query, eco, token) {
    app.innerHTML = '<div class="loading" role="status">搜尋中…</div>';
    try {
      const data = await api(`/api/search?q=${encodeURIComponent(query)}&eco=${eco}&limit=20`);
      if (token !== renderToken) return;
      const all = Array.isArray(data.results) ? data.results : [];
      // 全部語言一起搜時，只顯示有結果（或出錯）的語言
      const groups = all.length > 1 ? all.filter((g) => g.error || (g.results || []).length) : all;
      const total = groups.reduce((sum, group) => sum + (Array.isArray(group.results) ? group.results.length : 0), 0);
      const empty = total ? '' : '<div class="empty-state"><h2>找不到符合的套件</h2><p>請試著使用其他關鍵字或切換語言。</p></div>';
      app.innerHTML = `<section class="search-page"><div class="results-heading"><h1>搜尋結果</h1><span>「${esc(query)}」</span></div>${groups.map(resultGroup).join('')}${empty}</section>`;
    } catch (error) {
      if (token === renderToken) app.innerHTML = errorHtml('搜尋失敗', error.message, `#q=${encodeURIComponent(query)}&eco=${eco}`);
    }
  }
  async function renderDetail(eco, name, token) {
    app.innerHTML = '<div class="loading" role="status">搜尋中…</div>';
    try {
      const pkg = await api(`/api/pkg/${encodeURIComponent(eco)}/${encodeURIComponent(name)}`);
      if (token !== renderToken) return;
      const label = ECO[eco].label;
      const topics = Array.isArray(pkg.topics) ? pkg.topics : [];
      const topicHtml = topics.length ? `<span class="topic-list">${topics.map((topic) => `<span class="topic-chip">${esc(topic)}</span>`).join('')}</span>` : '—';
      const github = githubUrl(pkg);
      const manifest = pkg.manifest || ECO[eco].manifest;
      const command = pkg.gip || `gip install ${eco}:${pkg.name}`;
      const snippet = pkg.snippet || '（沒有提供手動安裝內容）';
      let notice = '';
      if (eco === 'lean' && pkg.reservoir === false) notice = '<p class="detail-notice">這個套件 Reservoir 沒有收錄，gip 直接用 GitHub 的 git 位址</p>';
      if (eco === 'cpp' && pkg.conan === false) notice = '<p class="detail-notice">ConanCenter 沒有這個套件，gip 用 CMake FetchContent 取得</p>';
      app.innerHTML = `<article class="detail-page">
        <header class="detail-header"><div class="detail-title-row"><h1>${esc(pkg.name)}</h1><span class="tag tag-${eco}">${esc(label)}</span></div><p class="detail-description">${esc(pkg.description || '暫無描述')}</p></header>
        <div class="detail-grid"><section class="detail-panel"><h2>套件資訊</h2><table class="info-table"><tbody>
          <tr><th scope="row">版本</th><td>${esc(pkg.version || '—')}</td></tr>
          <tr><th scope="row">星數</th><td>${numeric(pkg.stars) ? `★ ${exact(pkg.stars)}` : '—'}</td></tr>
          <tr><th scope="row">下載數</th><td>${numeric(pkg.downloads) ? exact(pkg.downloads) : '—'}</td></tr>
          <tr><th scope="row">授權</th><td>${esc(pkg.license || '—')}</td></tr>
          <tr><th scope="row">最後更新</th><td>${esc(pkg.updated || '—')}</td></tr>
          <tr><th scope="row">GitHub</th><td>${github ? externalLink(github, pkg.repo || github) : '—'}</td></tr>
          <tr><th scope="row">首頁</th><td>${externalLink(pkg.homepage, pkg.homepage)}</td></tr>
          <tr><th scope="row">Registry</th><td>${externalLink(pkg.url, pkg.url)}</td></tr>
          <tr><th scope="row">Topics</th><td>${topicHtml}</td></tr>
        </tbody></table></section>
        <section class="detail-panel"><h2>安裝</h2>
          <div class="code-block"><div class="code-heading"><span>gip 安裝指令</span>${copyButton(command)}</div><pre>${esc(command)}</pre></div>
          <div class="code-block manual-code"><div class="code-heading"><span>或手動加到 ${esc(manifest)}</span>${copyButton(snippet)}</div><pre>${esc(snippet)}</pre></div>
        </section></div>${notice}<a class="back-link" href="${esc(lastReturnHash)}">← 回到搜尋</a>
      </article>`;
    } catch (error) {
      if (token === renderToken) app.innerHTML = errorHtml('無法載入套件', error.message, lastReturnHash);
    }
  }
  function parseRoute() {
    const raw = location.hash.slice(1);
    if (raw.startsWith('pkg=')) {
      try {
        const value = decodeURIComponent(raw.slice(4));
        const slash = value.indexOf('/');
        if (slash > 0) {
          const eco = value.slice(0, slash);
          const name = value.slice(slash + 1);
          if (isEco(eco) && name) return { type: 'pkg', eco, name };
        }
      } catch { /* 無效的 hash */ }
      return { type: 'home', eco: 'all', q: '' };
    }
    const params = new URLSearchParams(raw);
    const q = (params.get('q') || '').trim();
    const requestedEco = params.get('eco') || 'all';
    const eco = isEco(requestedEco) ? requestedEco : 'all';
    return { type: q ? 'search' : 'list', q, eco };
  }
  function updateTabs() {
    for (const button of tabs.querySelectorAll('[data-eco]')) {
      button.setAttribute('aria-pressed', String(button.dataset.eco === currentEco));
    }
  }
  function route() {
    const token = ++renderToken;
    const state = parseRoute();
    if (state.type === 'pkg') {
      currentEco = state.eco;
      updateTabs();
      renderDetail(state.eco, state.name, token);
      return;
    }
    currentEco = state.eco;
    lastReturnHash = location.hash || `#eco=${state.eco}`;
    updateTabs();
    if (state.type === 'search') {
      input.value = state.q;
      renderSearch(state.q, state.eco, token);
    } else if (state.eco === 'lean' || state.eco === 'cpp') {
      input.value = '';
      renderHot(state.eco, token);
    } else {
      input.value = '';
      renderHome(token);
    }
  }
  function go(hash) {
    const target = hash.startsWith('#') ? hash : `#${hash}`;
    if (location.hash === target) route();
    else location.hash = target;
  }
  function searchHash(query, eco) {
    return query ? `#q=${encodeURIComponent(query)}&eco=${eco}` : `#eco=${eco}`;
  }
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      const copied = document.execCommand('copy');
      area.remove();
      return copied;
    }
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    clearTimeout(debounceTimer);
    go(searchHash(input.value.trim(), currentEco));
  });
  input.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => go(searchHash(input.value.trim(), currentEco)), 300);
  });
  tabs.addEventListener('click', (event) => {
    const button = event.target.closest('[data-eco]');
    if (!button) return;
    clearTimeout(debounceTimer);
    currentEco = button.dataset.eco;
    updateTabs();
    go(searchHash(input.value.trim(), currentEco));
  });
  app.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy]');
    if (!button) return;
    const copied = await copyText(button.dataset.copy || '');
    button.textContent = copied ? '已複製' : '複製失敗';
    button.classList.toggle('copied', copied);
    clearTimeout(button.copyTimer);
    button.copyTimer = window.setTimeout(() => {
      button.textContent = '複製';
      button.classList.remove('copied');
    }, 1500);
  });
  window.addEventListener('hashchange', route);
  refreshEcosystems();
  route();
})();
